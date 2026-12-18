// 클러스터 점검표(#184) — 클러스터 한 줄 × 신호 칸. 칸 판정은 vcenterView 값 그대로(N+1·HA·쏠림·과할당·빌드·네트워크·호스트),
// 못 받은 칸은 null(정상으로 세지 않음), 나쁜 클러스터 먼저, 범위 밖 법인은 보이지 않음.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { clusterCells, CLUSTER_CELLS } from '../src/compute/clusterMatrix.js';

const MIN = 60000;
const host = (name, extra = {}) => ({ name, state: 'up', connection: 'connected', maintenance: false, hw: null, sec: null, boot: null, esxi: null, buildBehind: false, netOdd: null, nic: null, path: null, sensor: null, vmsOn: 0, vms: [], ...extra });
const base = { key: 'c1', name: 'prod', ha: true, admission: true, drs: true, drsMode: 'fullyAutomated', status: 'ok', cpuN1: 40, memN1: 70, hostCount: 2, activeCount: 2,
  overcommit: { known: false }, balance: { cpu: null, mem: null, imbalanced: false, metric: null }, forecast: null, build: { mixed: false, groups: [], unknown: 2 }, netDrift: null,
  hosts: [host('a'), host('b')] };

test('칸 판정 — 정상 클러스터, 못 받은 칸은 null', () => {
  const c = clusterCells(base);
  assert.deepEqual(Object.keys(c), CLUSTER_CELLS.map(([k]) => k));
  assert.deepEqual([c.hosts.tone, c.hosts.text], ['ok', '2대']);
  assert.deepEqual([c.n1.tone, c.n1.text], ['ok', '메모리 70%']);
  assert.deepEqual([c.ha.tone, c.ha.text], ['ok', '켜짐']);
  for (const k of ['balance', 'oc', 'build', 'net', 'checks']) assert.equal(c[k], null, k);
  // 값을 못 읽은 N+1·HA 모름
  assert.equal(clusterCells({ ...base, status: 'unknown' }).n1, null);
  assert.equal(clusterCells({ ...base, status: 'empty' }).n1, null);
  assert.equal(clusterCells({ ...base, ha: null }).ha, null);
  // 장비를 못 맞춘 호스트(state null)라도 vCenter 연결됨이면 셈, 연결 정보까지 없으면 칸 없음
  assert.equal(clusterCells({ ...base, hosts: [host('a', { state: null })] }).hosts.tone, 'ok');
  assert.equal(clusterCells({ ...base, hosts: [host('a', { state: null, connection: null })] }).hosts, null);
});

test('N+1 — over 문제·tight 주의·1대뿐 주의, 바닥나는 날 30일 안이면 주의로', () => {
  assert.deepEqual([clusterCells({ ...base, status: 'over', cpuN1: 120, memN1: 95 }).n1.tone, clusterCells({ ...base, status: 'over', cpuN1: 120, memN1: 95 }).n1.text], ['bad', 'CPU 120%']);
  assert.match(clusterCells({ ...base, status: 'over', memN1: 130, admission: false }).n1.title, /승인 제어 꺼짐/);
  assert.equal(clusterCells({ ...base, status: 'tight', memN1: 93 }).n1.tone, 'warn');
  assert.deepEqual([clusterCells({ ...base, status: 'single', activeCount: 1 }).n1.tone, clusterCells({ ...base, status: 'single', activeCount: 1 }).n1.text], ['warn', '1대뿐']);
  const soon = clusterCells({ ...base, forecast: { resource: 'mem', current: 70, slopePerDay: 1.6, daysToFull: 19 } }).n1;
  assert.deepEqual([soon.tone, soon.text], ['warn', '메모리 70% · 약 19일']);
  assert.match(soon.title, /지금 70%, 하루 \+1\.6%p · 추정/);
  const far = clusterCells({ ...base, forecast: { resource: 'mem', current: 70, slopePerDay: 0.2, daysToFull: 150 } }).n1;
  assert.deepEqual([far.tone, far.text], ['ok', '메모리 70%']);
  assert.match(far.title, /약 150일 뒤/);
});

test('HA·쏠림·과할당·빌드·네트워크 칸', () => {
  assert.deepEqual([clusterCells({ ...base, ha: false }).ha.tone, clusterCells({ ...base, ha: false }).ha.text], ['warn', '꺼짐']);
  assert.deepEqual([clusterCells({ ...base, admission: false }).ha.tone, clusterCells({ ...base, admission: false }).ha.text], ['info', '승인 제어 꺼짐']);
  const tilt = { cpu: { hot: 'a', max: 86, cool: 'b', min: 22, spread: 64, imbalanced: true, partial: false }, mem: { hot: 'a', max: 60, cool: 'b', min: 50, spread: 10, imbalanced: false, partial: false }, imbalanced: true, metric: 'cpu' };
  const bal = clusterCells({ ...base, balance: tilt, drs: false }).balance;
  assert.deepEqual([bal.tone, bal.text], ['warn', 'CPU 64%p']);
  assert.match(bal.title, /a 86% ↔ b 22%.*DRS 꺼짐/);
  const even = { ...tilt, cpu: { ...tilt.cpu, spread: 12, imbalanced: false }, imbalanced: false, metric: null };
  assert.deepEqual([clusterCells({ ...base, balance: even }).balance.tone, clusterCells({ ...base, balance: even }).balance.text], ['ok', '차이 12%p']);
  const oc = (o) => clusterCells({ ...base, overcommit: { known: true, ...o } }).oc;
  assert.deepEqual([oc({ vcpuRatio: 5.2, vramPct: 80, high: true }).tone, oc({ vcpuRatio: 5.2, vramPct: 80, high: true }).text], ['warn', 'vCPU 5.2:1']);
  assert.equal(oc({ vcpuRatio: 2, vramPct: 120, high: true }).text, '메모리 120%');
  assert.deepEqual([oc({ vcpuRatio: 2.1, vramPct: 60, high: false }).tone, oc({ vcpuRatio: 2.1, vramPct: 60, high: false }).text], ['ok', 'vCPU 2.1:1']);
  assert.equal(oc({ vcpuRatio: null, vramPct: null, high: false }), null);
  const one = { version: '8.0.3', build: '24022510', count: 2, names: ['a', 'b'] };
  assert.deepEqual([clusterCells({ ...base, build: { mixed: false, groups: [one], unknown: 0 } }).build.tone, clusterCells({ ...base, build: { mixed: false, groups: [one], unknown: 0 } }).build.text], ['ok', '8.0.3']);
  const mixed = { mixed: true, groups: [{ ...one, count: 1 }, { version: '8.0.2', build: '22380479', count: 1, names: ['b'] }], unknown: 0, level: 'warn', days: 40 };
  const b = clusterCells({ ...base, build: mixed }).build;
  assert.deepEqual([b.tone, b.text], ['warn', '2종']);
  assert.match(b.title, /8\.0\.2 \(22380479\) 1대[\s\S]*마지막 빌드 변경 40일 전/);
  assert.equal(clusterCells({ ...base, build: { ...mixed, level: 'info', days: 2 } }).build.tone, 'info');
  assert.deepEqual(clusterCells({ ...base, netDrift: { compared: 2, pgCompared: 2, items: [] } }).net, { tone: 'ok', text: '같음', title: '비교한 호스트 2대' });
  const drift = { compared: 2, pgCompared: 2, items: [{ type: 'vlan', name: 'VM Network', level: 'warn', groups: [{ vlan: 10, hosts: ['a'] }, { vlan: 21, hosts: ['b'] }], vms: 3, odd: ['b'] }, { type: 'missing', name: 'vMotion', level: 'info', have: ['a'], lack: ['b'], vms: 0, odd: ['b'] }] };
  const n = clusterCells({ ...base, netDrift: drift }).net;
  assert.deepEqual([n.tone, n.text], ['warn', '다름 1건 +1']);
  assert.match(n.title, /^표준 포트그룹 'VM Network' — VLAN 이 호스트마다 다름/);
  assert.doesNotMatch(n.title, /prod: /);
  assert.deepEqual([clusterCells({ ...base, netDrift: { ...drift, items: [drift.items[1]] } }).net.tone], ['info']);
});

test('호스트·호스트 점검 칸 — 장애는 문제, 유지보수는 참고, 호스트마다 가장 나쁜 칸으로 셈', () => {
  const down = clusterCells({ ...base, hosts: [host('a', { state: 'down' }), host('b', { maintenance: true })] }).hosts;
  assert.deepEqual([down.tone, down.text], ['bad', '문제 1대']);
  assert.match(down.title, /a: 장애/);
  assert.deepEqual([clusterCells({ ...base, hosts: [host('a'), host('b', { maintenance: true })] }).hosts.tone], ['info']);
  const hosts = [
    host('a', { hw: { tone: 'bad', issues: [{ label: '전원' }] }, boot: { rebootRequired: true } }),
    host('b', { boot: { rebootRequired: true } }),
    host('c', { boot: { rebootRequired: false, recent: true } }),
    host('d', { path: { tone: 'ok', stale: false, issues: [] } }),
    host('e', { path: { tone: 'stale', stale: true, issues: [] } }),
  ];
  const k = clusterCells({ ...base, hosts }).checks;
  assert.deepEqual([k.tone, k.text], ['bad', '문제 1대 · 주의 1']);
  assert.equal(k.title.split('\n')[0], 'a: BMC 하드웨어 위험 · 전원');
  assert.match(k.title, /b: 재부팅 필요\nc: 재부팅 최근 재부팅/);
  assert.deepEqual(clusterCells({ ...base, hosts: [hosts[3], hosts[4]] }).checks, { tone: 'ok', text: '1대 정상', title: '오래된 값 1대는 판정하지 않음' });
  assert.equal(clusterCells({ ...base, hosts: [hosts[4]] }).checks.tone, 'stale');
  assert.deepEqual([clusterCells({ ...base, hosts: [hosts[2]] }).checks.tone, clusterCells({ ...base, hosts: [hosts[2]] }).checks.text], ['info', '참고 1대']);
});

test('GET /api/compute/clusters — 나쁜 클러스터 먼저, 칸 수, 범위 밖 법인은 안 보이고 corpId 로 남의 법인은 404', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    for (const n of ['esx-a', 'esx-b', 'esx-c', 'esx-d']) await mk('esxi_host', n);
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const h = (name, used) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: used });
    const st = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now() - MIN, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [
          { key: 'c1', name: 'prod', ha: true, admission: true, drs: true, hosts: [h('esx-a', 400000), h('esx-b', 400000)] },
          { key: 'c2', name: 'dev', ha: false, drs: true, hosts: [h('esx-c', 100000), h('esx-d', 100000)] },
        ] },
        ...['esx-a', 'esx-b', 'esx-c', 'esx-d'].map((name) => ({ name, state: 'up' })),
      ] }) }).then((r) => r.status);
    assert.equal(st, 200);
    const d = (await t.call(tok.krview, 'GET', '/api/compute/clusters')).body;
    assert.deepEqual(d.columns.map((c) => c.key), CLUSTER_CELLS.map(([k]) => k));
    // prod: 메모리 N+1 = 800000 / 524288 = 152.6% → over(문제) · dev: HA 꺼짐(주의)
    assert.deepEqual(d.rows.map((r) => [r.name, r.key, r.vcenterId, r.worst, r.issues, r.hostCount, r.corpCode]),
      [['prod', 'c1', vc, 'bad', 1, 2, 'KR'], ['dev', 'c2', vc, 'warn', 1, 2, 'KR']]);
    assert.deepEqual([d.rows[0].cells.n1.tone, d.rows[0].cells.n1.text, d.rows[0].cells.hosts.text], ['bad', '메모리 152.6%', '2대']);
    assert.deepEqual([d.rows[1].cells.ha.tone, d.rows[1].cells.n1.tone], ['warn', 'ok']);
    assert.deepEqual(d.counts.byCell.n1, { bad: 1, warn: 0, known: 2 });
    assert.deepEqual(d.counts.byCell.ha, { bad: 0, warn: 1, known: 2 });
    assert.deepEqual([d.counts.clusters, d.counts.bad, d.counts.warn], [2, 1, 1]);
    // 범위 — 다른 법인 관리자는 0곳, corpId 로 남의 법인을 짚으면 404
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/clusters')).body.rows.length, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/clusters?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/clusters?corpId=${us.id}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', '/api/compute/clusters')).body.rows.length, 2);
  } finally { await t.close(); }
});
