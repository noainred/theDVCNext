// VM 네트워크(포트그룹, 엣지 0.17.0) — 엣지 파싱(참조 → 이름)·정제·저장·필터·가상화 화면 묶음·VM 화면·변경 기록.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize } from '../../edge/vcenter.js';
import { sanitizeVms, MAX_VM_NETWORKS } from '../src/vms/vms.js';
import { networkSummary } from '../src/vms/networks.js';

const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;
const refs = (list) => '<propSet><name>network</name><val xsi:type="ArrayOfManagedObjectReference">'
  + list.map(([t, r]) => `<ManagedObjectReference type="${t}" xsi:type="ManagedObjectReference">${r}</ManagedObjectReference>`).join('') + '</val></propSet>';

test('엣지 파싱 — 네트워크 참조를 같은 응답의 Network·분산 포트그룹 이름으로, 모르는 참조는 참조 그대로', () => {
  const xml = `<objects><obj type="Network">network-11</obj>${prop('name', 'VM Network')}</objects>`
    + `<objects><obj type="DistributedVirtualPortgroup">dvportgroup-21</obj>${prop('name', 'dvpg-app-v120')}</objects>`
    + `<objects><obj type="DistributedVirtualPortgroup">dvportgroup-22</obj>${prop('name', 'VM Network')}</objects>`
    + `<objects><obj type="VirtualMachine">vm-1</obj>${prop('name', 'app-01')}${prop('runtime.powerState', 'poweredOn')}${prop('summary.config.template', 'false')}`
    + `${refs([['DistributedVirtualPortgroup', 'dvportgroup-21'], ['Network', 'network-11'], ['DistributedVirtualPortgroup', 'dvportgroup-22'], ['Network', 'network-99']])}</objects>`
    + `<objects><obj type="VirtualMachine">vm-2</obj>${prop('name', 'iso-01')}${prop('runtime.powerState', 'poweredOn')}${prop('summary.config.template', 'false')}`
    + '<propSet><name>network</name><val xsi:type="ArrayOfManagedObjectReference"></val></propSet></objects>'
    + `<objects><obj type="VirtualMachine">vm-3</obj>${prop('name', 'old-01')}${prop('runtime.powerState', 'poweredOff')}${prop('summary.config.template', 'false')}</objects>`;
  const s = summarize(parseObjects(`<x>${xml}</x>`));
  const by = Object.fromEntries(s.vmList.map((v) => [v.name, v]));
  // 같은 이름(표준·분산에 같은 이름)은 한 번만, 정렬, 이름을 모르는 참조는 참조 값
  assert.deepEqual(by['app-01'].networks, ['VM Network', 'dvpg-app-v120', 'network-99']);
  assert.deepEqual(by['iso-01'].networks, []); // 붙은 네트워크 없음
  assert.equal('networks' in by['old-01'], false); // 속성이 없으면 싣지 않음(중앙은 '모름')
  // 스냅숏 이름이 'network'·'datastore' 여도 스냅숏 트리 안의 <name> 을 속성으로 잡지 않는다(속성 순서가 스냅숏 먼저여도)
  const snap = '<propSet><name>snapshot</name><val xsi:type="VirtualMachineSnapshotInfo"><rootSnapshotList><name>network</name><createTime>2026-12-01T00:00:00Z</createTime>'
    + '<childSnapshotList><name>datastore</name><createTime>2026-12-02T00:00:00Z</createTime></childSnapshotList></rootSnapshotList></val></propSet>';
  const tricky = summarize(parseObjects(`<x><objects><obj type="Network">network-11</obj>${prop('name', 'VM Network')}</objects><objects><obj type="VirtualMachine">vm-9</obj>${prop('name', 'snap-01')}${prop('runtime.powerState', 'poweredOn')}${prop('summary.config.template', 'false')}`
    + `${snap}${refs([['Network', 'network-11']])}<propSet><name>datastore</name><val xsi:type="ArrayOfManagedObjectReference"><ManagedObjectReference type="Datastore" xsi:type="ManagedObjectReference">datastore-5</ManagedObjectReference></val></propSet></objects></x>`)).vmList[0];
  assert.deepEqual([tricky.networks, tricky.datastores, tricky.snapshots], [['VM Network'], ['datastore-5'], 2]);
  // 네트워크 개체는 VM·호스트 수에 섞이지 않는다
  assert.deepEqual([s.vms, s.vmsOn, s.hostCount], [3, 2, 0]);
});

test('정제 — 보내지 않으면 null, 빈 배열은 없음, 제어 문자·빈 이름·중복은 버리고 정렬·상한', () => {
  const at = Date.now();
  const one = (networks) => sanitizeVms([{ key: 'v', name: 'v', ...(networks === undefined ? {} : { networks }) }], at).items[0].nets;
  assert.equal(one(undefined), null);
  assert.equal(one('dvpg'), null);
  assert.equal(one([]), '[]');
  assert.equal(one([' b ', 'a', 'b', '', '   ', 'x\u0007y', 7, null, 'z'.repeat(81)]), JSON.stringify(['a', 'b']));
  const many = Array.from({ length: 15 }, (_, i) => `pg-${String(i).padStart(2, '0')}`);
  assert.equal(JSON.parse(one(many)).length, MAX_VM_NETWORKS);
});

test('묶음 — 모름은 빼고 세며 켜졌는데 네트워크 없는 VM 은 따로', () => {
  assert.equal(networkSummary([{ nets: null, power: 'on' }]), null);
  const s = networkSummary([
    { nets: '["a","b"]', power: 'on', host_name: 'h1' }, { nets: '["a"]', power: 'off', host_name: 'h2' }, { nets: '["a"]', power: 'on', host_name: 'h1' },
    { nets: '[]', power: 'on' }, { nets: '[]', power: 'off' }, { nets: null, power: 'on' },
  ]);
  assert.deepEqual([s.known, s.total, s.noneOn, s.count], [5, 6, 1, 2]);
  assert.deepEqual(s.list, [{ name: 'a', vms: 3, vmsOn: 2, hosts: 2, vlans: null, dvpg: null }, { name: 'b', vms: 1, vmsOn: 1, hosts: 1, vlans: null, dvpg: null }]);
});

test('중앙 — 저장·정확히 같은 이름 필터·찾기·가상화 화면·VM 화면·변경 기록', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    for (const [type, name] of [['vcenter', 'kr-vc-01'], ['esxi_host', 'kr-esx-01']]) {
      await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
    }
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const push = (vms) => fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms }) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const vms = [
      { key: 'u-1', name: 'web-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-web-v110'] },
      { key: 'u-2', name: 'db-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-db-v130', 'dvpg-backup-v900'] },
      { key: 'u-3', name: 'iso-01', power: 'on', host: 'kr-esx-01', networks: [] },
      { key: 'u-4', name: 'old-01', power: 'on', host: 'kr-esx-01' }, // 옛 엣지 — 모름
      { key: 'u-5', name: 'web-02', power: 'off', host: 'kr-esx-01', networks: ['dvpg-web-v110'] },
    ];
    assert.equal((await push(vms)).status, 200);
    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    let d = (await t.call(tok.krview, 'GET', '/api/vms')).body;
    const by = Object.fromEntries(d.rows.map((v) => [v.name, v]));
    assert.deepEqual(by['db-01'].networks, ['dvpg-backup-v900', 'dvpg-db-v130']);
    assert.deepEqual([by['iso-01'].networks, by['old-01'].networks], [[], null]);
    // 정확히 같은 이름만(조각은 안 맞음) · 찾기 칸은 네트워크 이름 조각도
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?net=dvpg-web-v110')).body.rows.map((v) => v.name), ['web-01', 'web-02']);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?net=dvpg-web')).body.rows, []);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?q=v900')).body.rows.map((v) => v.name), ['db-01']);
    // 다른 법인은 못 본다
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/vms?net=dvpg-web-v110')).body.total, 0);

    // 가상화 화면 — 네트워크 칸(VM 많은 순), 모름은 빼고 셈, 켜졌는데 없음 1
    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body;
    assert.deepEqual([v.networks.known, v.networks.total, v.networks.noneOn, v.networks.count], [4, 5, 1, 3]);
    assert.deepEqual(v.networks.list[0], { name: 'dvpg-web-v110', vms: 2, vmsOn: 1, hosts: 1, vlans: null, dvpg: null });
    const cell = v.clusters.flatMap((c) => c.hosts).flatMap((h) => h.vms).find((x) => x.name === 'db-01');
    assert.deepEqual(cell.nets, ['dvpg-backup-v900', 'dvpg-db-v130']);

    // VM 화면 — 같은 네트워크 VM 수, 켜졌는데 없음은 참고 줄
    const w = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/u-1`)).body;
    assert.deepEqual(w.networks, [{ name: 'dvpg-web-v110', vms: 2, vmsOn: 1, dvpg: null, std: null }]);
    const iso = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/u-3`)).body;
    assert.deepEqual(iso.networks, []);
    assert.ok(iso.checks.some((c) => c.level === 'info' && c.text.includes('네트워크가 없습니다')));
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/u-4`)).body.networks, null);

    // 변경 기록 — 둘 다 알 때만. 모름 → 앎(u-4)은 바뀐 것으로 치지 않는다.
    await push([{ ...vms[0], networks: ['dvpg-web-v111'] }, vms[1], vms[2], { ...vms[3], networks: ['dvpg-app-v120'] }, vms[4]]);
    const ch = (await t.call(tok.krview, 'GET', '/api/vms/changes?kind=network')).body;
    const rows = ch.rows || ch.items;
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].name, rows[0].before, rows[0].after], ['web-01', ['dvpg-web-v110'], ['dvpg-web-v111']]);
  } finally { await t.close(); }
});
