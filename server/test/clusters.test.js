// 클러스터 N+1 — 엣지 파싱(호스트 parent·클러스터 설정)·계산(가장 큰 호스트가 빠짐·부분 합 판단 안 함)·이벤트(메모리만·사건 제외·끔)·범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize, clustersOf } from '../../edge/vcenter.js';
import { clusterCapacity, sanitizeClusters, clusterCondition, clusterDetail } from '../src/cluster/clusters.js';

const GIB = 1073741824;
const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;
const host = (ref, name, parent, memUsedMb, extra = '') => `<objects><obj type="HostSystem">${ref}</obj>${prop('name', name)}`
  + `<propSet><name>parent</name><val type="ClusterComputeResource" xsi:type="ManagedObjectReference">${parent}</val></propSet>`
  + `${prop('runtime.connectionState', 'connected')}${prop('runtime.inMaintenanceMode', 'false')}${prop('summary.hardware.cpuMhz', 2000)}${prop('summary.hardware.numCpuCores', 10)}`
  + `${prop('summary.hardware.memorySize', 100 * GIB)}${prop('summary.quickStats.overallCpuUsage', 5000)}${prop('summary.quickStats.overallMemoryUsage', memUsedMb)}${extra}</objects>`;

test('엣지 파싱 — 호스트 parent 로 클러스터에 묶고, 클러스터가 아닌 개체는 버린다', () => {
  const sum = summarize(parseObjects(`<x>${host('host-1', 'esx1', 'domain-c7', 60000)}${host('host-2', 'esx2', 'domain-c7', 50000)}${host('host-3', 'esx3', 'domain-s9', 1000)}</x>`));
  assert.equal(sum.hosts[0].parent, 'domain-c7');
  const cl = parseObjects(`<x><objects><obj type="ClusterComputeResource">domain-c7</obj>${prop('name', 'prod')}${prop('configuration.dasConfig.enabled', 'true')}`
    + `${prop('configuration.dasConfig.admissionControlEnabled', 'false')}${prop('configuration.drsConfig.enabled', 'true')}${prop('configuration.drsConfig.defaultVmBehavior', 'manual')}</objects>`
    + `<objects><obj type="HostSystem">host-1</obj>${prop('name', 'esx1')}</objects></x>`);
  const list = clustersOf(cl, sum.hosts);
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].key, list[0].name, list[0].ha, list[0].admission, list[0].drs, list[0].drsMode], ['domain-c7', 'prod', true, false, true, 'manual']);
  assert.deepEqual(list[0].hosts.map((h) => [h.name, h.cpuTotal, h.cpuUsed, h.memTotalMb, h.memUsedMb]), [['esx1', 20000, 5000, 102400, 60000], ['esx2', 20000, 5000, 102400, 50000]]);
});

test('계산 — 가장 큰 호스트가 빠지는 경우, 유지보수·끊김은 빼고, 못 읽은 값은 판단하지 않는다', () => {
  const h = (name, memTotal, memUsed, o = {}) => ({ name, connection: 'connected', maintenance: false, cpuTotal: 10000, cpuUsed: 2000, memTotalMb: memTotal, memUsedMb: memUsed, ...o });
  // 메모리 100+100+200 중 가장 큰 200 이 빠짐 → 사용 210 / 남은 200 = 105%
  let c = clusterCapacity([h('a', 100, 70), h('b', 100, 70), h('c', 200, 70)]);
  assert.deepEqual([c.memPct, c.memN1, c.cpuPct, c.cpuN1, c.status], [52.5, 105, 20, 30, 'over']);
  c = clusterCapacity([h('a', 100, 46), h('b', 100, 46)]);
  assert.deepEqual([c.memN1, c.status], [92, 'tight']);
  c = clusterCapacity([h('a', 100, 30), h('b', 100, 30), h('m', 100, 0, { maintenance: true }), h('x', 100, null, { connection: 'notResponding' })]);
  assert.deepEqual([c.hostCount, c.activeCount, c.memN1, c.status], [4, 2, 60, 'ok']);
  c = clusterCapacity([h('a', 100, 30), h('m', 100, 0, { maintenance: true })]);
  assert.deepEqual([c.activeCount, c.memPct, c.memN1, c.status], [1, 30, null, 'single']);
  // 일하는 호스트 하나라도 메모리 사용량을 못 읽으면 메모리는 판단하지 않는다(부분 합 금지) — CPU 는 판단
  c = clusterCapacity([h('a', 100, 30), h('b', 100, null)]);
  assert.deepEqual([c.memPct, c.memN1, c.cpuN1, c.status], [null, null, 40, 'ok']);
  c = clusterCapacity([h('a', 100, null, { cpuUsed: null }), h('b', 100, null, { cpuUsed: null })]);
  assert.equal(c.status, 'unknown');
  assert.equal(clusterCapacity([]).status, 'empty');
  assert.equal(clusterCapacity([h('x', 100, 1, { connection: 'disconnected' })]).status, 'unknown');
});

test('정제·조건', () => {
  assert.equal(sanitizeClusters(undefined), null);
  const items = sanitizeClusters([
    { key: 'domain-c1', name: 'prod', ha: true, admission: 'yes', extra: 1, hosts: [{ name: 'a', connection: 'connected', cpuTotal: 100, cpuUsed: '50', memTotalMb: 100, memUsedMb: 60, x: 1 }, { name: 'b', connection: 'connected', cpuTotal: 100, cpuUsed: 50, memTotalMb: 100, memUsedMb: 60 }, null, { name: '' }] },
    { key: 'domain-c1', name: 'dup' }, { key: 'bad key' }, 'x',
    { key: 'domain-c2', hosts: 'nope' },
  ]);
  assert.deepEqual(items.map((c) => c.key), ['domain-c1', 'domain-c2']);
  assert.deepEqual([items[0].admission, items[0].extra, items[0].hosts.length, items[0].hosts[0].x, items[0].hosts[0].cpuUsed], [null, undefined, 2, undefined, 50]);
  assert.deepEqual([items[0].memN1, items[0].status, items[1].name, items[1].status], [120, 'over', 'domain-c2', 'empty']);
  const c = clusterCondition(items, 100);
  assert.deepEqual([c.over.map((x) => x.key), c.max], [['domain-c1'], 120]);
  assert.equal(clusterDetail(c), '호스트 1대 장애 시 메모리 prod 120%');
  assert.deepEqual(clusterCondition(items, 0).over, []);
});

test('보고 → 이벤트·장비 상세·현황 목록·범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'kr-srv-01' });
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'esx-b' }); // ESXi 가 아니면 링크하지 않는다
    const esxA = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: 'esx-a' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) }).then((r) => r.json());
    const hosts = (memUsed) => ['a', 'b', 'c'].map((n) => ({ name: `esx-${n}`, connection: 'connected', maintenance: false, cpuTotal: 50000, cpuUsed: 10000, memTotalMb: 100000, memUsedMb: memUsed }));
    const clList = (memUsed) => [
      { key: 'domain-c1', name: 'prod', ha: true, admission: false, drs: true, drsMode: 'fullyAutomated', hosts: hosts(memUsed) },
      { key: 'domain-c2', name: 'mgmt', ha: false, admission: null, drs: false, hosts: hosts(10000).slice(0, 2) },
    ];
    const open = () => t.db.prepare("SELECT * FROM events WHERE kind = 'cluster' AND ended_at IS NULL").all();

    // 3대 × 70% → 1대 장애 시 105%
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(70000) }, { name: 'kr-srv-01', state: 'up', clusters: clList(90000) }]);
    let ev = open();
    assert.equal(ev.length, 1); assert.equal(ev[0].device_id, vc); // 서버에 실려 온 목록은 버린다
    assert.deepEqual([ev[0].value, ev[0].threshold, ev[0].detail, ev[0].incident_id], [105, 100, '호스트 1대 장애 시 메모리 prod 105%', null]); // 예고성이라 사건에 넣지 않는다

    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${vc}`)).body;
    assert.deepEqual(d.clusters.map((c) => [c.name, c.status, c.memN1, c.ha, c.hosts.length]), [['prod', 'over', 105, true, 3], ['mgmt', 'ok', 20, false, 2]]);
    assert.deepEqual(d.clusters[0].hosts.map((h) => [h.name, h.deviceId]), [['esx-a', esxA], ['esx-b', null], ['esx-c', null]]); // 같은 이름 ESXi 장비만 링크
    let list = (await t.call(tok.krview, 'GET', '/api/clusters?status=over,tight')).body;
    assert.deepEqual([list.summary.total, list.summary.over, list.summary.haOff, list.rows.length, list.rows[0].corpCode, list.rows[0].hosts], [2, 1, 1, 1, 'KR', undefined]);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/clusters')).body.summary.total, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/clusters?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', '/api/clusters?status=bad')).status, 400);

    // 값 갱신(최신값) → 여유가 생기면 닫힘 → 목록이 없는 보고는 판단하지 않음
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(68000) }]);
    assert.equal(open()[0].value, 102);
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(50000) }]);
    assert.equal(open().length, 0);
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(80000) }]);
    await report([{ name: 'kr-vc-01', state: 'up' }]);
    assert.equal(open().length, 1);
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(50000) }]);

    // 정책으로 기준 바꾸기(0 = 끔) — 범위 검사
    assert.equal((await t.call(tok.admin, 'POST', '/api/policies', { name: 'cl', type: 'monitoring', rules: { thresholds: { clusterN1: 201 } }, targetAll: true })).status, 400);
    assert.equal((await t.call(tok.admin, 'POST', '/api/policies', { name: 'cl', type: 'monitoring', rules: { thresholds: { clusterN1: 0 } }, targetAll: true })).status, 201);
    await report([{ name: 'kr-vc-01', state: 'up', clusters: clList(90000) }]);
    assert.equal(open().length, 0);
    // 대응 가이드 기본 점검 순서
    const evId = t.db.prepare("SELECT id FROM events WHERE kind = 'cluster' ORDER BY id LIMIT 1").get().id;
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${evId}/guide`)).body;
    assert.match(g.builtin[0].title, /N\+1/);
  } finally { await t.close(); }
});
