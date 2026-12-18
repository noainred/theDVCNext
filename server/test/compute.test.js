// 컴퓨팅 — vCenter 목록·상세(클러스터 → 호스트 → VM, 클러스터 밖, 볼 것), 물리 서버(소속 클러스터·하드웨어 다섯 부분·보증), 요약, 범위(404).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { partsOf, vmCell } from '../src/compute/compute.js';

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

test('하드웨어 다섯 부분 · VM 칸 색', () => {
  assert.deepEqual(partsOf({ components: [{ kind: 'psu', health: 'ok' }, { kind: 'psu', health: 'critical' }, { kind: 'drive', health: 'warning' }, { kind: 'fan', health: 'ok' }, { kind: 'cpu', health: 'critical' }] }),
    { psu: 'bad', temp: null, fan: 'ok', disk: 'warn', memory: null });
  assert.deepEqual(partsOf(null), { psu: null, temp: null, fan: null, disk: null, memory: null });
  const at = Date.now();
  const base = { vm_key: 'k', name: 'a', power: 'on', status: 'green', snapshots: 0, tools: 'guestToolsRunning', tools_version: 'guestToolsCurrent', first_seen_at: at };
  assert.equal(vmCell(base, at).tone, 'ok');
  assert.equal(vmCell({ ...base, power: 'off' }, at).tone, 'off');
  assert.equal(vmCell({ ...base, status: 'red' }, at).tone, 'bad');
  assert.equal(vmCell({ ...base, snapshots: 1, oldest_snapshot_at: at - 10 * DAY }, at).tone, 'warn');
});

test('API — 요약 · vCenter 목록·상세 · 물리 서버 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const mk = async (type, name, extra = {}) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name, ...extra })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const esxA = await mk('esxi_host', 'esx-a', { warrantyUntil: ymd(Date.now() + 30 * DAY) });
    await mk('esxi_host', 'esx-b');
    const srv = await mk('server', 'db-01');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name, o = {}) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 65536, ...o });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: false, hosts: [host('esx-a'), host('esx-b', { maintenance: true })] }] },
      { name: 'esx-a', state: 'up', cpu: 25, memory: 50 },
      { name: 'esx-b', state: 'up', vcMaintenance: true },
      { name: 'db-01', state: 'up', cpu: 40, hardware: { health: 'critical', model: 'R760', components: [{ kind: 'psu', name: 'PSU1', health: 'critical' }, { kind: 'temp', name: 'Inlet', health: 'ok', reading: 24 }] } },
    ] }), 200);

    // VM 목록 전 — 칸은 비고 '볼 것' 에 안내
    let d = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(d.clusters.map((c) => [c.name, c.hosts.map((h) => [h.name, h.vms.length, h.maintenance, h.cpuPct, h.memPct])]), [['prod', [['esx-a', 0, false, 25, 50], ['esx-b', 0, true, 25, 50]]]]);
    assert.ok(d.checks.some((c) => c.level === 'info' && /VM 목록을 아직/.test(c.text)));
    assert.ok(d.checks.some((c) => c.level === 'warn' && /HA 가 꺼져/.test(c.text)));

    const vm = (i, h, power = 'on', o = {}) => ({ key: `vm-${i}`, name: `vm${i}`, power, host: h, cpu: 4, memMb: 8192, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm(1, 'esx-a'), vm(2, 'esx-a', 'off'), vm(3, 'esx-b'), vm(4, 'esx-z', 'on', { status: 'red' })] }), 200);
    d = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(d.clusters.map((c) => [c.key, c.name, c.hosts.map((h) => [h.name, h.vms.map((m) => `${m.name}:${m.tone}`), h.vmsOn, h.vcpuOn])]), [
      ['domain-c1', 'prod', [['esx-a', ['vm1:ok', 'vm2:off'], 1, 4], ['esx-b', ['vm3:ok'], 1, 4]]],
      [null, '클러스터 밖', [['esx-z', ['vm4:bad'], 1, 4]]],
    ]);
    assert.deepEqual(d.totals, { vms: 4, vmsOn: 3, hosts: 3 });
    assert.ok(d.checks.some((c) => /esx-b: 유지보수 모드인데 켜진 VM 1대/.test(c.text)));
    assert.ok(d.checks.some((c) => /VM 점검: 경보 1대/.test(c.text)));
    assert.equal(d.clusters[0].overcommit.vcpuRatio, 0.5); // 켜진 VM vCPU 8(유지보수 호스트 VM 포함) ÷ 일하는 호스트 코어 16

    // vCenter 목록
    const list = (await t.call(tok.krview, 'GET', '/api/compute/vcenters')).body.vcenters;
    assert.deepEqual(list.map((v) => [v.name, v.clusters, v.hosts, v.hostsActive, v.vms, v.vmsOn, v.state]), [['kr-vc-01', 1, 2, 1, 4, 3, 'up']]);

    // 물리 서버 — ESXi 소속 클러스터·유지보수, 서버 하드웨어 부분, 보증 곧
    const sv = (await t.call(tok.krview, 'GET', '/api/compute/servers')).body;
    const all = sv.datacenters.flatMap((x) => x.servers);
    const by = Object.fromEntries(all.map((x) => [x.name, x]));
    assert.deepEqual([by['esx-a'].role, by['esx-a'].soon, by['esx-a'].warrantyDays >= 29, by['esx-a'].cpu], [{ kind: 'esxi', cluster: 'prod', vcenterId: vc, vcenter: 'kr-vc-01' }, true, true, 25]);
    assert.equal(by['esx-b'].maint.days, 0);
    assert.deepEqual([by['db-01'].role, by['db-01'].hwIssue, by['db-01'].hw.parts.psu, by['db-01'].hw.parts.temp, by['db-01'].hw.parts.fan], [{ kind: 'server' }, true, 'bad', 'ok', null]);
    // 등록부 모델이 비어 있으면 BMC 가 알려 준 모델을 쓰고 출처를 밝힌다
    assert.deepEqual([by['db-01'].model, by['db-01'].modelFrom], ['R760', 'bmc']);
    assert.deepEqual(sv.counts, { all: 3, esxi: 2, server: 1, hw: 1, down: 0, soon: 1 });
    assert.equal(all.find((x) => x.id === srv).corpCode, 'KR');
    assert.ok(esxA);

    // 요약
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/compute/summary')).body,
      { vcenters: 1, clusters: 1, clusterIssues: 1, clusterImbalanced: 0, hosts: 2, maintHosts: 1, vms: 4, vmsOn: 3, servers: 3, esxi: 2, hwIssues: 1, services: 0, secureWarn: 0, rebootNeeded: 0, vmOsEol: 0, vmOsEolSoon: 0, vcApplianceIssues: 0, vcBackupIssues: 0, nicIssues: 0, pathIssues: 0, sensorIssues: 0, netDrift: 0, vmMemReclaim: 0, vmConnBad: 0, vmConsolidate: 0 });

    // 범위 — 다른 법인 사용자는 목록이 비고 상세·법인 지정은 404
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/compute/vcenters')).body.vcenters, []);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/vcenters/${vc}`)).status, 404);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/servers')).body.counts.all, 0);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/vcenters/${srv}`)).status, 404); // vCenter 가 아닌 장비
    // 중앙 조회자는 전 법인
    assert.equal((await t.call(tok.cview, 'GET', '/api/compute/summary')).body.vcenters, 1);

    // vCenter 전체에서 볼 것 — 문제·주의만(참고는 수만), vCenter 장애가 맨 앞, 화면이 데려갈 자리(kind·cluster·host·deviceId)
    const esxB = t.db.prepare("SELECT id FROM devices WHERE name = 'esx-b'").get().id;
    let f = (await t.call(tok.krview, 'GET', '/api/compute/checks')).body;
    assert.deepEqual(f.items.map((k) => [k.vcenterName, k.corpCode, k.level, k.kind]).sort(), [
      ['kr-vc-01', 'KR', 'warn', 'ha'], ['kr-vc-01', 'KR', 'warn', 'hostMaint'], ['kr-vc-01', 'KR', 'warn', 'single'],
    ]);
    assert.deepEqual([f.counts, f.total, f.truncated], [{ bad: 0, warn: 3, info: 1 }, 3, false]);
    assert.deepEqual(f.items.find((k) => k.kind === 'hostMaint'), { ...f.items.find((k) => k.kind === 'hostMaint'), host: 'esx-b', deviceId: esxB, vcenterId: vc });
    assert.equal(f.items.find((k) => k.kind === 'single').cluster, 'domain-c1');
    assert.deepEqual(f.vcenters.map((v) => [v.name, v.bad, v.warn]), [['kr-vc-01', 0, 3]]);
    await mk('vcenter', 'kr-vc-02');
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [{ name: 'kr-vc-02', state: 'down' }] }), 200);
    f = (await t.call(tok.krview, 'GET', '/api/compute/checks')).body;
    assert.deepEqual([f.items[0].vcenterName, f.items[0].level, f.items[0].kind], ['kr-vc-02', 'bad', 'vcenter']); // 나쁜 것 먼저
    assert.deepEqual(f.vcenters.map((v) => [v.name, v.bad, v.warn]), [['kr-vc-02', 1, 0], ['kr-vc-01', 0, 3]]);
    // 범위 — 다른 법인은 비고, 남의 법인 지정은 404, 중앙 조회자는 본다
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/compute/checks')).body, { items: [], vcenters: [], counts: { bad: 0, warn: 0, info: 0 }, total: 0, truncated: false });
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/checks?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.cview, 'GET', `/api/compute/checks?corpId=${kr.id}`)).body.total, 4);
  } finally { await t.close(); }
});

test('가상화 호스트 칸 — 장비 상태·Redfish 하드웨어(물리 서버와 같은 판정) · 데이터스토어', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const esxA = await mk('esxi_host', 'esx-a'); await mk('esxi_host', 'esx-b'); await mk('esxi_host', 'esx-c');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 65536 });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: true, hosts: [host('esx-a'), host('esx-b'), host('esx-c'), host('esx-x')] }],
        datastores: [{ key: 'ds-1', name: 'vsan-01', type: 'vsan', capacityGb: 1000, freeGb: 80, accessible: true }, { key: 'ds-2', name: 'nfs-01', type: 'NFS', capacityGb: 1000, freeGb: 600, accessible: true },
          { key: 'ds-3', name: 'old-01', type: 'VMFS', capacityGb: 100, freeGb: 50, accessible: false }] },
      { name: 'esx-a', state: 'up', hardware: { health: 'warning', components: [{ kind: 'fan', name: 'Fan2', health: 'warning' }, { kind: 'psu', name: 'PSU1', health: 'ok' }] } },
      { name: 'esx-b', state: 'down', detail: 'TCP 443 연결 거부' },
      { name: 'esx-c', state: 'up', hardware: { health: 'ok', components: [{ kind: 'fan', name: 'Fan1', health: 'ok' }] } },
    ] }), 200);
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [{ key: 'vm-1', name: 'vm1', power: 'on', host: 'esx-a', cpu: 2, memMb: 4096, datastores: ['ds-1', 'ds-2'] },
      { key: 'vm-2', name: 'vm2', power: 'off', host: 'esx-c', cpu: 2, memMb: 4096, datastores: ['ds-1'] }] }), 200);
    const d = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    const by = Object.fromEntries(d.clusters[0].hosts.map((h) => [h.name, h]));
    assert.deepEqual([by['esx-a'].deviceId, by['esx-a'].state, by['esx-a'].hw], [esxA, 'up', { tone: 'warn', issues: [{ part: 'fan', label: '팬', tone: 'warn' }] }]);
    assert.equal(by['esx-b'].state, 'down');
    assert.deepEqual(by['esx-c'].hw, { tone: 'ok', issues: [] });
    assert.deepEqual([by['esx-x'].state, by['esx-x'].hw], [null, null]); // 등록 안 된 호스트
    assert.ok(d.checks.some((c) => c.level === 'warn' && c.text === 'esx-a: 하드웨어 경고(팬) — 켜진 VM 1대, 미리 옮겨 둘지 확인하세요.'));
    assert.ok(d.checks.some((c) => c.level === 'bad' && c.text === 'esx-b: 장비 장애.'));
    assert.ok(!d.checks.some((c) => /esx-c/.test(c.text)));
    // 데이터스토어 — 사용률 높은 순 · 쓰는 VM 수 · VM 칸의 ds · 볼 것
    assert.deepEqual(d.datastores.map((x) => [x.key, x.usedPct, x.vms, x.vmsOn, x.accessible]), [['ds-1', 92, 2, 1, true], ['ds-3', 50, 0, 0, false], ['ds-2', 40, 1, 1, true]]);
    assert.deepEqual(by['esx-a'].vms[0].ds, ['ds-1', 'ds-2']);
    assert.ok(d.checks.some((c) => c.kind === 'ds' && c.ds === 'ds-1' && c.level === 'warn' && c.text === '데이터스토어 vsan-01: 92% 사용 — 켜진 VM 1대가 씀.'));
    assert.ok(d.checks.some((c) => c.kind === 'ds' && c.ds === 'ds-3' && c.level === 'bad' && /old-01: 접근 불가/.test(c.text)));
  } finally { await t.close(); }
});
