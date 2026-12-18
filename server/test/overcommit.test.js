// 클러스터 과할당(vCPU:pCPU · vRAM) — 켜진 VM 합 ÷ 일하는 호스트 용량, 1대 장애 시, 못 읽은 값은 판단하지 않음, VM 목록이 없으면 모름,
// 엣지가 코어 수를 싣는지(0.8.0), API(목록·vCenter 상세)에 붙는지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize, clustersOf } from '../../edge/vcenter.js';
import { overcommitOf, overcommitScore, sanitizeClusters } from '../src/cluster/clusters.js';
import { parseQuestion } from '../src/ask/parse.js';

const H = (name, cores, memTotalMb, o = {}) => ({ name, connection: 'connected', maintenance: false, cores, memTotalMb, ...o });
const L = (vcpu, vramMb, vms = 1, unknownCpu = 0, unknownMem = 0) => ({ vcpu, vramMb, vms, unknownCpu, unknownMem });

test('과할당 계산', () => {
  const hosts = [H('a', 32, 262144), H('b', 32, 262144), H('c', 64, 524288)];
  const load = new Map([['a', L(100, 300000, 20)], ['b', L(60, 200000, 10)], ['c', L(96, 548576, 18)]]);
  let o = overcommitOf(hosts, load, true);
  // vCPU 256 / 코어 128 = 2 · 1대 장애 시 256 / 64 = 4 · vRAM 1,048,576 / 1,048,576 = 100% · 1대 장애 시 / 524,288 = 200%
  assert.deepEqual([o.vcpu, o.pcores, o.vcpuRatio, o.vcpuRatioN1, o.vramPct, o.vramPctN1, o.vmsOn, o.vramGb, o.high], [256, 128, 2, 4, 100, 200, 48, 1024, false]);
  // 유지보수 호스트는 용량에서 빼고, 그 호스트에 켜져 있다고 본 VM 은 센다
  o = overcommitOf([H('a', 32, 262144), H('b', 32, 262144), H('c', 64, 524288, { maintenance: true })], load, true);
  assert.deepEqual([o.vcpuRatio, o.vramPct, o.high], [4, 200, true]);
  // 일하는 호스트의 코어를 못 읽으면 vCPU 비율만 모름(메모리는 판단)
  o = overcommitOf([H('a', null, 262144), H('b', 32, 262144)], load, true);
  assert.deepEqual([o.vcpuRatio, o.pcores, o.vramPct !== null], [null, null, true]);
  // 켜진 VM 중 vCPU 를 못 읽은 것이 있으면 vCPU 비율은 모름
  o = overcommitOf(hosts, new Map([['a', L(10, 1000, 2, 1, 0)]]), true);
  assert.deepEqual([o.vcpuRatio, o.unknownCpu, o.vramPct !== null], [null, 1, true]);
  // VM 목록을 받은 적이 없으면 판단하지 않는다(0:1 로 보이지 않게)
  assert.deepEqual(overcommitOf(hosts, new Map(), false), { known: false, reason: 'VM 목록 없음' });
  // 일하는 호스트 1대면 1대 장애 시는 없음
  o = overcommitOf([H('a', 32, 262144)], load, true);
  assert.deepEqual([o.vcpuRatioN1, o.vramPctN1], [null, null]);
  // 참고 기준 대비 배수 — vCPU 6:1(1.5배)·메모리 50%(0.5배) → 1.5 · 모름은 null
  assert.equal(overcommitScore({ known: true, vcpuRatio: 6, vramPct: 50 }), 1.5);
  assert.equal(overcommitScore({ known: true, vcpuRatio: null, vramPct: 120 }), 1.2);
  assert.equal(overcommitScore({ known: false }), null);
});

test('질문 해석 — 과할당', () => {
  for (const q of ['과할당 클러스터', '오버커밋된 곳', 'vCPU 비율 높은 클러스터', 'overcommitted clusters']) {
    const p = parseQuestion(q);
    assert.deepEqual([p.topic, p.infraMode, p.unknown], ['clusters', 'overcommit', []], q);
  }
  assert.equal(parseQuestion('kr 과할당 클러스터 몇 곳').count, true);
  assert.equal(parseQuestion('N+1 부족 클러스터').infraMode, null); // 기존 해석은 그대로
});

test('엣지가 클러스터 호스트에 코어 수를 싣고, 중앙은 정수만 받는다', () => {
  const GIB = 1073741824;
  const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;
  const host = (ref, name) => `<objects><obj type="HostSystem">${ref}</obj>${prop('name', name)}<propSet><name>parent</name><val type="ClusterComputeResource" xsi:type="ManagedObjectReference">domain-c7</val></propSet>`
    + `${prop('runtime.connectionState', 'connected')}${prop('summary.hardware.cpuMhz', 2000)}${prop('summary.hardware.numCpuCores', 24)}${prop('summary.hardware.memorySize', 64 * GIB)}</objects>`;
  const sum = summarize(parseObjects(`<x>${host('host-1', 'esx1')}</x>`));
  const list = clustersOf(parseObjects(`<x><objects><obj type="ClusterComputeResource">domain-c7</obj>${prop('name', 'prod')}</objects></x>`), sum.hosts);
  assert.equal(list[0].hosts[0].cores, 24);
  const cl = sanitizeClusters([{ key: 'c1', name: 'x', hosts: [{ name: 'a', cores: 16 }, { name: 'b', cores: '8' }, { name: 'c', cores: 2.5 }, { name: 'd', cores: 0 }, { name: 'e', cores: 99999 }] }]);
  assert.deepEqual(cl[0].hosts.map((h) => h.cores), [16, 8, null, null, null]);
});

test('API — 목록·vCenter 상세에 과할당, VM 목록 전에는 모름', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const hosts = ['a', 'b'].map((n) => ({ name: `esx-${n}`, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 60000 }));
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [{ name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: true, hosts }] }] }), 200);
    let row = (await t.call(tok.krview, 'GET', '/api/clusters')).body.rows[0];
    assert.equal(row.overcommit.known, false);

    const vm = (i, host, power, cpu, memMb) => ({ key: `vm-${i}`, name: `vm${i}`, power, host, cpu, memMb });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm(1, 'esx-a', 'on', 40, 131072), vm(2, 'esx-b', 'on', 32, 65536), vm(3, 'esx-b', 'off', 64, 262144), vm(4, 'esx-z', 'on', 8, 1024)] }), 200);
    row = (await t.call(tok.krview, 'GET', '/api/clusters')).body.rows[0];
    // 켜진 VM 만, 클러스터 호스트에 있는 것만 — vCPU 72 / 코어 32 = 2.25 · 1대 장애 시 4.5 · vRAM 196,608 / 262,144 = 75% · 150%
    assert.deepEqual([row.overcommit.vcpu, row.overcommit.vcpuRatio, row.overcommit.vcpuRatioN1, row.overcommit.vramPct, row.overcommit.vramPctN1, row.overcommit.vmsOn, row.overcommit.high], [72, 2.25, 4.5, 75, 150, 2, false]);
    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${vc}`)).body;
    assert.equal(d.clusters[0].overcommit.vcpuRatio, 2.25);
    // 아직 기준(4:1·100%) 아래 — 과할당 찾기는 비고, 용량 요약도 0
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/clusters?overcommit=1')).body.rows, []);
    assert.equal((await t.call(tok.krview, 'GET', '/api/capacity/summary')).body.totals.clusters.overcommit, 0);

    // 둘째 클러스터(코어 8 × 2) 에 VM 을 더 얹어 6:1 — 과할당 찾기·용량 요약·질문에 나온다, 큰 순
    const small = ['c', 'd'].map((n) => ({ name: `esx-${n}`, connection: 'connected', maintenance: false, cores: 8, cpuTotal: 20000, cpuUsed: 5000, memTotalMb: 65536, memUsedMb: 30000 }));
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [{ name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: true, hosts }, { key: 'domain-c2', name: 'dev', ha: true, hosts: small }] }] }), 200);
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm(1, 'esx-a', 'on', 40, 131072), vm(2, 'esx-b', 'on', 32, 65536), vm(5, 'esx-c', 'on', 48, 16384), vm(6, 'esx-d', 'on', 48, 16384)] }), 200);
    let list = (await t.call(tok.krview, 'GET', '/api/clusters?overcommit=1')).body;
    assert.deepEqual([list.matched, list.rows.map((c) => [c.name, c.overcommit.vcpuRatio, c.overcommit.high])], [1, [['dev', 6, true]]]);
    const cap = (await t.call(tok.krview, 'GET', '/api/capacity/summary')).body;
    assert.deepEqual([cap.totals.clusters.overcommit, cap.corps.find((c) => c.corpId === kr.id).clusters.overcommit], [1, 1]);
    const a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '과할당 클러스터' })).body;
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => r.name)], ['clusters', 1, ['dev']]);
    // 범위 밖 법인 사용자에게는 보이지 않는다
    list = (await t.call(tok.usadmin, 'GET', '/api/clusters?overcommit=1')).body;
    assert.deepEqual(list.rows, []);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/capacity/summary')).body.totals.clusters.overcommit, 0);
  } finally { await t.close(); }
});
