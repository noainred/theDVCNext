// 클러스터 네트워크 일관성(엣지 0.18.0) — 표준 포트그룹 파싱·정제, 같은 클러스터 호스트끼리 포트그룹·VLAN·분산 스위치 연결 비교, 볼 것·호스트 칸·물리 서버·네트워크 칸 VLAN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseHostNet } from '../../edge/vcenter.js';
import { sanitizeHostNics } from '../src/hostnet/nics.js';
import { pgDriftOf, pgDriftChecks, MAX_DRIFT_LINES } from '../src/hostnet/portgroups.js';

const MIN = 60000;

test('엣지 파싱 — HostPortGroup.spec 의 이름·VLAN·스위치(policy 안 이름·VLAN 은 읽지 않음), 속성이 없으면 portgroups 없음', () => {
  const pg = (name, vlan, sw) => `<HostPortGroup><key>key-vim.host.PortGroup-${name}</key><port><key>key-vim.host.PortGroup.Port-1</key><mac>00:50:56:aa</mac><type>virtualMachine</type></port>`
    + `<vswitch>key-vim.host.VirtualSwitch-${sw}</vswitch><computedPolicy><nicTeaming><policy>loadbalance_srcid</policy><nicOrder><activeNic>vmnic0</activeNic></nicOrder></nicTeaming></computedPolicy>`
    + `<spec><name>${name}</name><vlanId>${vlan}</vlanId><vswitchName>${sw}</vswitchName><policy><security><allowPromiscuous>false</allowPromiscuous></security></policy></spec></HostPortGroup>`;
  const pnic = '<propSet><name>config.network.pnic</name><val xsi:type="ArrayOfPhysicalNic"><PhysicalNic><key>key-vim.host.PhysicalNic-vmnic0</key><device>vmnic0</device><linkSpeed><speedMb>10000</speedMb><duplex>true</duplex></linkSpeed></PhysicalNic></val></propSet>';
  const xml = `<objects><obj type="HostSystem">host-1</obj>${pnic}<propSet><name>config.network.portgroup</name><val xsi:type="ArrayOfHostPortGroup">`
    + `${pg('VM Network', 0, 'vSwitch0')}${pg('App &amp; Web', 110, 'vSwitch1')}${pg('Trunk', 4095, 'vSwitch1')}</val></propSet></objects>`
    + `<objects><obj type="HostSystem">host-2</obj>${pnic}</objects>`;
  const r = parseHostNet(`<x>${xml}</x>`);
  assert.deepEqual(r['host-1'].portgroups, [{ name: 'VM Network', vlan: 0, vswitch: 'vSwitch0' }, { name: 'App & Web', vlan: 110, vswitch: 'vSwitch1' }, { name: 'Trunk', vlan: 4095, vswitch: 'vSwitch1' }]);
  assert.equal('portgroups' in r['host-2'], false);
});

test('중앙 정제 — 보내지 않으면 null, 이름 중복·제어 문자·범위 밖 VLAN', () => {
  const now = Date.now();
  const base = { nics: [], switches: [] };
  assert.equal(sanitizeHostNics(base, now).portgroups, null);
  const r = sanitizeHostNics({ ...base, portgroups: [{ name: ' A ', vlan: 10, vswitch: 'vSwitch0' }, { name: 'A', vlan: 20 }, { name: 'B\u0001', vlan: 1 }, { name: 'C', vlan: 5000 }, { name: 'D', vlan: '7' }, 'x', { name: '' }] }, now);
  assert.deepEqual(r.portgroups, [{ name: 'A', vlan: 10, vswitch: 'vSwitch0' }, { name: 'C', vlan: null, vswitch: null }, { name: 'D', vlan: 7, vswitch: null }]);
});

const row = (pgs, dvs = [], ago = 0, at = Date.now()) => ({ data: { nics: [], switches: dvs.map((n) => ({ name: n, kind: 'vds', uplinks: [] })), ...(pgs ? { portgroups: pgs } : {}) }, observedAt: at - ago });
const g = (name, vlan) => ({ name, vlan, vswitch: 'vSwitch0' });

test('판정 — 빠진 포트그룹(쓰면 주의·안 쓰면 참고)·VLAN 다름·분산 스위치 빠짐, 오래됨·모름은 빼고 비교', () => {
  const at = Date.now();
  assert.equal(pgDriftOf([{ name: 'a', row: row([g('X', 1)]) }, { name: 'b', row: null }], new Map(), at), null); // 비교할 호스트 1대
  const hosts = [
    { name: 'a', row: row([g('VM Network', 0), g('App', 110), g('Db', 130), g('Spare', 5)], ['dvs-1'], 0, at) },
    { name: 'b', row: row([g('VM Network', 0), g('App', 110), g('Db', 130)], ['dvs-1'], 0, at) },
    { name: 'c', row: row([g('VM Network', 0), g('Db', 131)], [], 0, at) },
    { name: 'd', row: row(null, ['dvs-1'], 0, at) }, // 옛 엣지 — 포트그룹 비교에서만 빠짐
    { name: 'e', row: row([], [], 90 * MIN, at) }, // 오래됨 — 비교에서 빠짐
  ];
  const d = pgDriftOf(hosts, new Map([['App', 3], ['Db', 2]]), at);
  assert.deepEqual([d.compared, d.pgCompared], [4, 3]);
  const by = Object.fromEntries(d.items.map((x) => [`${x.type}:${x.name}`, x]));
  assert.deepEqual(Object.keys(by).sort(), ['dvs:dvs-1', 'missing:App', 'missing:Spare', 'vlan:Db']);
  assert.deepEqual([by['dvs:dvs-1'].level, by['dvs:dvs-1'].lack, by['dvs:dvs-1'].odd], ['warn', ['c'], ['c']]);
  assert.deepEqual([by['missing:App'].level, by['missing:App'].lack, by['missing:App'].vms, by['missing:App'].odd], ['warn', ['c'], 3, ['c']]);
  assert.deepEqual([by['missing:Spare'].level, by['missing:Spare'].have], ['info', ['a']]);
  assert.deepEqual([by['vlan:Db'].level, by['vlan:Db'].groups, by['vlan:Db'].odd], ['warn', [{ vlan: 130, hosts: ['a', 'b'] }, { vlan: 131, hosts: ['c'] }], ['c']]);
  assert.deepEqual(d.odd.get('c'), ['분산 스위치 빠짐', '포트그룹 빠짐', 'VLAN 다름']);
  assert.equal(d.odd.has('a'), false); // 참고(안 쓰는 Spare)는 배지 없음
  assert.equal(d.items[0].level, 'warn'); // 주의 먼저

  const lines = pgDriftChecks({ key: 'c1', name: 'prod' }, d, hosts.map((h) => ({ name: h.name, deviceId: h.name.charCodeAt(0) })));
  assert.deepEqual(lines.map((x) => [x.level, x.kind, x.host ?? null]), [['warn', 'pgdrift', 'c'], ['warn', 'pgdrift', 'c'], ['warn', 'pgdrift', 'c'], ['info', 'pgdrift', null]]);
  assert.match(lines.find((x) => x.text.includes("'App'")).text, /prod: 표준 포트그룹 'App' — 비교한 호스트 3대 중 2대에만 있음\(없음: c\) · 쓰는 켜진 VM 3대를/);
  assert.match(lines.find((x) => x.text.includes("'Db'")).text, /VLAN 이 호스트마다 다름\(130: a, b · 131: c\)/);
  assert.match(lines.at(-1).text, /켜진 VM 이 쓰지 않는 표준 포트그룹 1개가 호스트마다 다릅니다\('Spare'\)/);
  // 같은 수 VLAN(1:1)은 어느 쪽이 틀렸는지 단정하지 않는다
  const tie = pgDriftOf([{ name: 'a', row: row([g('X', 1)]) }, { name: 'b', row: row([g('X', 2)]) }], new Map([['X', 1]]), at);
  assert.deepEqual([tie.items[0].type, tie.items[0].odd, tie.odd.size], ['vlan', [], 0]);
  // 주의가 많으면 MAX_DRIFT_LINES 줄 + 요약 한 줄
  const many = Array.from({ length: MAX_DRIFT_LINES + 3 }, (_, i) => g(`P${i}`, i));
  const big = pgDriftOf([{ name: 'a', row: row(many) }, { name: 'b', row: row([]) }], new Map(many.map((x) => [x.name, 1])), at);
  const bl = pgDriftChecks({ key: 'c1', name: 'prod' }, big, []);
  assert.equal(bl.length, MAX_DRIFT_LINES + 1);
  assert.match(bl.at(-1).text, /다른 네트워크 구성 3건 더/);
});

test('가상화 화면·물리 서버·전체 볼 것 — 보고한 포트그룹으로 비교, 네트워크 칸 VLAN', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const ids = {};
    for (const n of ['esx-a', 'esx-b', 'esx-c']) ids[n] = await mk('esxi_host', n);
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const nics = (pgs) => ({ nics: [], switches: [], portgroups: pgs, readAt: Date.now() });
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b', 'esx-c'].map(host) }] },
      { name: 'esx-a', state: 'up', nics: nics([g('VM Network', 0), g('App', 110)]) },
      { name: 'esx-b', state: 'up', nics: nics([g('VM Network', 0), g('App', 110)]) },
      { name: 'esx-c', state: 'up', nics: nics([g('VM Network', 0)]) },
    ] }), 200);
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'u-1', name: 'app-01', power: 'on', host: 'esx-a', networks: ['App'] },
      { key: 'u-2', name: 'app-02', power: 'on', host: 'esx-b', networks: ['App'] },
      { key: 'u-3', name: 'db-01', power: 'on', host: 'esx-c', networks: ['Db'] },
    ] }), 200);
    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    const c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual([c.netDrift.compared, c.netDrift.pgCompared, c.netDrift.items.map((x) => [x.type, x.name, x.level, x.vms])], [3, 3, [['missing', 'App', 'warn', 2]]]);
    assert.deepEqual(c.hosts.map((h) => [h.name, h.netOdd]), [['esx-a', null], ['esx-b', null], ['esx-c', ['포트그룹 빠짐']]]);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'pgdrift').map((k) => [k.level, k.host, k.deviceId]), [['warn', 'esx-c', ids['esx-c']]]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'pgdrift'));
    // 네트워크 칸 — 표준 포트그룹이면 VLAN
    assert.deepEqual(v.networks.list.map((x) => [x.name, x.vlans]), [['App', [110]], ['Db', null]]); // Db 는 호스트 포트그룹에 없음(분산 포트그룹 등) — VLAN 모름
    // 물리 서버 — 이 호스트가 걸린 항목·살펴볼 것, 포트그룹 목록
    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-c']}`)).body;
    assert.deepEqual(d.host.netDrift.map((x) => [x.type, x.name, x.level]), [['missing', 'App', 'warn']]);
    assert.ok(d.checks.some((k) => k.level === 'warn' && /네트워크 구성\(같은 클러스터 호스트와 비교\): 표준 포트그룹 'App'/.test(k.text)));
    assert.deepEqual(d.host.nics.portgroups.map((x) => x.name), ['VM Network']);
    assert.deepEqual((await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-a']}`)).body.host.netDrift, []);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers/${ids['esx-c']}`)).status, 404);

    // 요약 수 — 컴퓨팅 요약·아침 요약·주간 리포트(주의 항목이 있는 클러스터)
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.netDrift, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/summary')).body.netDrift, 0);
    const { driftCounts } = await import('../src/hostnet/portgroups.js');
    assert.deepEqual(driftCounts(t.db, [kr.id]), { known: 1, warn: 1 });
    const { dailyBriefing, buildDailyPayload } = await import('../src/notify/daily.js');
    const krCorp = t.db.prepare('SELECT * FROM corporations WHERE id = ?').get(kr.id);
    const b = dailyBriefing(t.db, [krCorp]);
    assert.equal(b.compute.netDrift, 1);
    assert.match(buildDailyPayload('text', b, '2026-12-19').text, /네트워크 구성 다른 클러스터 1\(포트그룹·VLAN\)/);
    const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
    const w = buildWeekly(t.db, [krCorp], weekStart(Date.now()));
    const lc = w.corporations[0].compute.lifecycle;
    assert.deepEqual([lc.driftKnown, lc.netDrift, w.totals.clustersNetDrift], [1, 1, 1]);
    assert.ok(w.corporations[0].highlights.some((h) => /포트그룹·VLAN·분산 스위치 연결이 다른 클러스터 1곳/.test(h.text)));
    // 질문 — '네트워크 구성 다른 클러스터'·'포트그룹 빠진 호스트'·'VLAN 다른 호스트'·범위
    const ask = async (tk, qq) => (await t.call(tk, 'POST', '/api/ask', { q: qq })).body;
    let a = await ask(tok.krview, '네트워크 구성 다른 클러스터');
    assert.deepEqual([a.topic, a.total, a.driftType, a.driftClusters, a.driftCounts, a.unknown], ['netdrift', 1, null, 1, { warn: 1, info: 0 }, []]);
    assert.deepEqual([a.rows[0].cluster, a.rows[0].type, a.rows[0].name, a.rows[0].hosts, a.rows[0].vms, a.rows[0].corpCode], ['prod', 'missing', 'App', ['esx-c'], 2, 'KR']);
    a = await ask(tok.krview, '포트그룹 빠진 호스트');
    assert.deepEqual([a.topic, a.driftType, a.total], ['netdrift', 'missing', 1]);
    assert.deepEqual([(await ask(tok.krview, 'VLAN 다른 호스트')).total, (await ask(tok.krview, '분산 스위치 빠진 호스트')).total], [0, 0]);
    assert.equal((await ask(tok.krview, '포트그룹 빠진 호스트 esx-a')).total, 0); // 이름 조각 — 어긋난 호스트·클러스터·포트그룹
    assert.equal((await ask(tok.krview, '포트그룹 빠진 호스트 esx-c')).total, 1);
    assert.equal((await ask(tok.usadmin, '네트워크 구성 다른 클러스터')).total, 0);
    // VM 네트워크 — 포트그룹 이름 조각(VM 이름이 아니라), 네트워크 없는 VM
    a = await ask(tok.krview, '포트그룹 app VM');
    assert.deepEqual([a.topic, a.vmNet, a.rows.map((r) => r.name).sort(), a.unknown], ['vms', true, ['app-01', 'app-02'], []]);
    assert.equal((await ask(tok.krview, '포트그룹 app-01')).total, 0); // VM 이름은 네트워크 이름이 아님
    await post('vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'u-1', name: 'app-01', power: 'on', host: 'esx-a', networks: ['App'] },
      { key: 'u-2', name: 'app-02', power: 'on', host: 'esx-b', networks: [] },
    ] });
    a = await ask(tok.krview, '네트워크 없는 VM');
    assert.deepEqual([a.topic, a.vmNoNet, a.rows.map((r) => r.name)], ['vms', true, ['app-02']]);
    a = await ask(tok.krview, '네트워크 바뀐 VM');
    assert.deepEqual([a.topic, a.rows.map((r) => [r.name, r.kind])], ['vmchanges', [['app-02', 'network']]]);
  } finally { await t.close(); }
});
