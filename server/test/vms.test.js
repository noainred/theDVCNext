// VM 목록 — 엣지 파싱(스냅숏 만든 시각)·정제·통째 바꾸기(없어진 VM 지움·전원 바뀐 시각)·점검 항목·조회 범위(404)·필터·엣지 재전송 판단.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize } from '../../edge/vcenter.js';
import { pushVms, vmHash, _resetVmSent } from '../../edge/agent.js';
import { sanitizeVms, flagsOf, SNAPSHOT_DAYS, OFF_DAYS } from '../src/vms/vms.js';

const DAY = 86400000;
const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;

test('엣지 파싱 — VM 속성·호스트 이름·스냅숏 트리의 만든 시각', () => {
  const snap = '<propSet><name>snapshot</name><val xsi:type="VirtualMachineSnapshotInfo"><currentSnapshot type="VirtualMachineSnapshot">snapshot-9</currentSnapshot>'
    + '<rootSnapshotList><snapshot type="VirtualMachineSnapshot">snapshot-1</snapshot><name>패치 전</name><createTime>2026-12-01T00:00:00.000Z</createTime>'
    + '<childSnapshotList><name>x</name><createTime>2026-12-10T00:00:00Z</createTime></childSnapshotList></rootSnapshotList></val></propSet>';
  const xml = `<objects><obj type="HostSystem">host-7</obj>${prop('name', 'kr-esx-07')}${prop('runtime.connectionState', 'connected')}</objects>`
    + `<objects><obj type="VirtualMachine">vm-1</obj>${prop('name', 'web&amp;01')}${prop('runtime.powerState', 'poweredOn')}${prop('runtime.host', 'host-7')}`
    + `${prop('summary.config.template', 'false')}${prop('summary.config.numCpu', '4')}${prop('summary.config.memorySizeMB', '8192')}`
    + `${prop('summary.config.instanceUuid', '5012-abcd')}${prop('summary.guest.ipAddress', '10.0.0.5')}${prop('summary.guest.toolsRunningStatus', 'guestToolsRunning')}`
    + `${prop('summary.storage.committed', String(50 * 1073741824))}${prop('summary.overallStatus', 'green')}${snap}`
    + '<propSet><name>datastore</name><val xsi:type="ArrayOfManagedObjectReference"><ManagedObjectReference type="Datastore" xsi:type="ManagedObjectReference">datastore-11</ManagedObjectReference>'
    + '<ManagedObjectReference type="Datastore" xsi:type="ManagedObjectReference">datastore-12</ManagedObjectReference></val></propSet></objects>'
    + `<objects><obj type="VirtualMachine">vm-2</obj>${prop('name', 'db-01')}${prop('runtime.powerState', 'poweredOff')}${prop('summary.config.template', 'false')}</objects>`
    + `<objects><obj type="VirtualMachine">vm-t</obj>${prop('name', 'tpl')}${prop('summary.config.template', 'true')}</objects>`;
  const s = summarize(parseObjects(`<x>${xml}</x>`));
  assert.deepEqual([s.vms, s.vmsOn], [2, 1]);
  assert.equal(s.vmList.length, 2); // 템플릿 제외
  const w = s.vmList.find((v) => v.key === '5012-abcd');
  assert.equal(w.name, 'web&01'); assert.equal(w.host, 'kr-esx-07'); assert.equal(w.power, 'on');
  assert.deepEqual([w.cpu, w.memMb, w.committedGb, w.snapshots], [4, 8192, 50, 2]);
  assert.equal(w.oldestSnapshotAt, Date.parse('2026-12-01T00:00:00Z'));
  const d = s.vmList.find((v) => v.key === 'vm-2'); // instanceUuid 가 없으면 moref
  assert.deepEqual([d.power, d.host, d.cpu, d.snapshots, d.oldestSnapshotAt], ['off', null, null, 0, null]);
  // VM 이 쓰는 데이터스토어 참조(엣지 0.9.0) — 속성이 없으면 필드 자체를 싣지 않는다(중앙은 '모름')
  assert.deepEqual(w.datastores, ['datastore-11', 'datastore-12']);
  assert.equal('datastores' in d, false);
  // VM 속성을 읽지 않은 수집(vms:false)은 목록 없음
  assert.equal(summarize(parseObjects(`<objects><obj type="VirtualMachine">vm-1</obj>${prop('runtime.powerState', 'poweredOn')}</objects>`)).vmList, null);
});

test('정제 — 키 형식·중복·이름 없음은 버리고, 미래 스냅숏 시각·모르는 값은 null', () => {
  const at = Date.now();
  const { items, invalid } = sanitizeVms([
    { key: 'vm-1', name: ' a ', power: 'on', cpu: '2', ip: '10.0.0.1', tools: 'guestToolsRunning', snapshots: 1, oldestSnapshotAt: at + DAY, evil: 1 },
    { key: 'vm-1', name: 'dup' }, { key: 'bad key', name: 'x' }, { key: 'vm-3' }, null, [],
    { key: 'vm-4', name: 'b', power: 'weird', ip: '<script>', tools: 'x', status: 'purple', cpu: -1 },
  ], at);
  assert.equal(invalid, 5);
  assert.deepEqual(items.map((v) => v.name), ['a', 'b']);
  assert.equal(items[0].cpu, 2); assert.equal(items[0].oldestSnapshotAt, null); assert.equal(items[0].evil, undefined);
  assert.deepEqual([items[1].power, items[1].ip, items[1].tools, items[1].status, items[1].cpu], [null, null, null, null, null]);
  // 데이터스토어 참조 — 보내지 않으면 null(모름), 형식이 틀린 참조는 버리고 공백으로 이어 저장
  assert.equal(items[0].dsKeys, null);
  assert.equal(sanitizeVms([{ key: 'v', name: 'v', datastores: ['datastore-1', 'bad key', 'datastore-1', 7] }], at).items[0].dsKeys, 'datastore-1');
  assert.equal(sanitizeVms([{ key: 'v', name: 'v', datastores: [] }], at).items[0].dsKeys, '');
});

test('점검 항목 판정', () => {
  const at = Date.now();
  const base = { snapshots: 0, oldest_snapshot_at: null, power: 'on', tools: 'guestToolsRunning', tools_version: 'guestToolsCurrent', status: 'green', power_since: null, first_seen_at: at };
  assert.deepEqual(flagsOf(base, at), []);
  assert.deepEqual(flagsOf({ ...base, snapshots: 1, oldest_snapshot_at: at - (SNAPSHOT_DAYS + 1) * DAY }, at), ['snapshot']);
  assert.deepEqual(flagsOf({ ...base, snapshots: 1, oldest_snapshot_at: at - DAY }, at), []);
  assert.deepEqual(flagsOf({ ...base, tools: 'guestToolsNotRunning' }, at), ['tools']);
  assert.deepEqual(flagsOf({ ...base, power: 'off', tools: 'guestToolsNotRunning' }, at), []); // 꺼진 VM 의 Tools 는 문제 아님
  assert.deepEqual(flagsOf({ ...base, tools_version: 'guestToolsNeedUpgrade', status: 'red' }, at), ['toolsOld', 'alarm']);
  assert.deepEqual(flagsOf({ ...base, power: 'off', first_seen_at: at - (OFF_DAYS + 1) * DAY }, at), ['offLong']);
  assert.deepEqual(flagsOf({ ...base, power: 'off', first_seen_at: at - 90 * DAY, power_since: at - DAY }, at), []);
  assert.deepEqual(flagsOf({ ...base, tools: null, tools_version: null, status: null, power: null }, at), []); // 못 읽은 값은 어디에도
});

test('엣지 재전송 판단 — 같은 목록은 건너뛰고, 디스크 사용량만 바뀌면 보내지 않으며, 전원이 바뀌면 보낸다', async () => {
  _resetVmSent();
  const sent = [];
  const send = async (_b, _t, _m, _p, body) => { sent.push(body); return { accepted: body.vms.length, invalid: 0 }; };
  const log = console.log; console.log = () => {};
  try {
    const list = [{ key: 'vm-1', name: 'a', power: 'on', committedGb: 10 }];
    await pushVms('x', 't', new Map([['vc', list]]), { send });
    await pushVms('x', 't', new Map([['vc', [{ ...list[0], committedGb: 11 }]]]), { send });
    assert.equal(sent.length, 1);
    await pushVms('x', 't', new Map([['vc', [{ ...list[0], power: 'off' }]]]), { send });
    assert.equal(sent.length, 2);
    await pushVms('x', 't', new Map([['vc', [{ ...list[0], power: 'off' }]]]), { send, refreshMs: 0 }); // 새로 고칠 때가 지났으면 다시
    assert.equal(sent.length, 3);
    assert.notEqual(vmHash(list), vmHash([{ ...list[0], name: 'b' }]));
  } finally { console.log = log; }
});

test('중앙 — 받기·통째 바꾸기·전원 바뀐 시각·범위·필터·요약', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    for (const [type, name] of [['vcenter', 'kr-vc-01'], ['esxi_host', 'kr-esx-01'], ['vcenter', 'kr-vc-02']]) {
      await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
    }
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const push = (vcenter, vms) => fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter, vms }) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const now = Date.now();
    const vms = [
      { key: 'u-1', name: 'web-01', power: 'on', host: 'kr-esx-01', cpu: 2, memMb: 4096, ip: '10.1.0.11', guestOs: 'Ubuntu Linux (64-bit)', tools: 'guestToolsRunning', toolsVersion: 'guestToolsCurrent', status: 'green', snapshots: 1, oldestSnapshotAt: now - 10 * DAY, cpuPct: 42.5, memPct: 61 },
      { key: 'u-2', name: 'web-02', power: 'on', host: 'kr-esx-01', tools: 'guestToolsNotRunning', toolsVersion: 'guestToolsNeedUpgrade', status: 'yellow' },
      { key: 'u-3', name: 'old-db', power: 'off', host: 'unknown-host', guestOs: 'CentOS 7 (64-bit)' },
    ];
    assert.equal((await push('kr-esx-01', vms)).status, 400); // vCenter 장비가 아님
    assert.equal((await push('us-vc', vms)).status, 400);
    let r = await push('kr-vc-01', vms);
    assert.equal(r.status, 200); assert.deepEqual([r.body.accepted, r.body.added, r.body.removed], [3, 3, 0]);

    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const hostId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-esx-01'").get().id;
    let d = (await t.call(tok.krview, 'GET', '/api/vms')).body;
    assert.equal(d.total, 3);
    const by = Object.fromEntries(d.rows.map((v) => [v.name, v]));
    assert.equal(by['web-01'].hostId, hostId); assert.equal(by['old-db'].hostId, null); assert.equal(by['old-db'].host, 'unknown-host');
    assert.deepEqual(by['web-01'].flags, ['snapshot']);
    assert.deepEqual(by['web-02'].flags, ['tools', 'toolsOld', 'alarm']);
    assert.deepEqual([d.summary.total, d.summary.on, d.summary.off, d.summary.snapshot, d.summary.tools, d.summary.offLong], [3, 2, 1, 1, 1, 0]);
    // 게스트 OS 지원 종료(vms/guestOs.js) — CentOS 7 은 2024-06-30 에 끝남, 'Ubuntu Linux' 는 판을 적지 않아 판정하지 않음
    assert.deepEqual(by['old-db'].flags, ['osEol']);
    assert.deepEqual([by['old-db'].osLife.product, by['old-db'].osLife.state, by['web-01'].osLife], ['CentOS 7', 'ended', null]);
    assert.deepEqual([d.summary.osEol, d.summary.osEolSoon], [1, 0]);
    assert.ok(d.osLifeAsOf && d.osSoonDays > 0);
    assert.equal(d.sync[0].count, 3); assert.equal(d.sync[0].stale, false);
    // 사용률 — 켜진 VM 의 마지막 표본만, 못 읽으면 null(0 아님)
    assert.deepEqual([by['web-01'].cpuPct, by['web-01'].memPct, by['web-02'].cpuPct, by['old-db'].cpuPct], [42.5, 61, null, null]);
    // 서비스 — 소속 규칙으로 나눈 서비스(없으면 null)
    assert.equal(by['web-01'].service, null);
    const svcId = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'WEB', vmPatterns: ['web-*'] })).body.id;
    d = (await t.call(tok.krview, 'GET', '/api/vms')).body;
    const by2 = Object.fromEntries(d.rows.map((v) => [v.name, v]));
    assert.deepEqual([by2['web-01'].service, by2['web-02'].service, by2['old-db'].service], [{ id: svcId, name: 'WEB' }, { id: svcId, name: 'WEB' }, null]);

    // 범위 — 다른 법인 사용자는 이 법인 VM 을 못 본다(법인 지정 시 404), 중앙은 본다.
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/vms')).body.total, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/vms?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.cview, 'GET', `/api/vms?corpId=${kr.id}`)).body.total, 3);
    // 필터
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?q=web')).body.rows.map((v) => v.name), ['web-01', 'web-02']);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?q=10.1.0.11')).body.rows.map((v) => v.name), ['web-01']);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?q=%25')).body.rows, []); // LIKE 특수 문자는 글자 그대로
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?flag=tools')).body.rows.map((v) => v.name), ['web-02']);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?flag=osEol')).body.rows.map((v) => v.name), ['old-db']);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?flag=osEolSoon')).body.rows, []);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?power=off')).body.rows.map((v) => v.name), ['old-db']);
    assert.equal((await t.call(tok.krview, 'GET', `/api/vms?hostId=${hostId}`)).body.total, 2);
    assert.equal((await t.call(tok.krview, 'GET', `/api/vms?vcenterId=${vcId}&flag=tools`)).body.summary.total, 3); // 요약은 필터와 상관없이 범위 전체
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms?flag=bogus')).status, 400);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms?power=x')).status, 400);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms?hostId=abc')).status, 400);

    // 다시 보냄 — u-3 이 없어지고 u-1 전원이 바뀜. 오래 꺼진 판정은 꺼진 것을 본 때부터.
    t.db.prepare("UPDATE vms SET first_seen_at = ? WHERE vm_key = 'u-1'").run(now - 60 * DAY);
    r = await push('kr-vc-01', [{ ...vms[0], power: 'off' }, vms[1]]);
    assert.deepEqual([r.body.added, r.body.removed], [0, 1]);
    const u1 = t.db.prepare("SELECT power, power_since, first_seen_at FROM vms WHERE vm_key = 'u-1'").get();
    assert.equal(u1.power, 'off'); assert.ok(u1.power_since >= now); assert.equal(u1.first_seen_at, now - 60 * DAY);
    d = (await t.call(tok.krview, 'GET', '/api/vms')).body;
    assert.equal(d.total, 2); assert.equal(d.summary.offLong, 0); // 방금 꺼짐
    t.db.prepare("UPDATE vms SET power_since = ? WHERE vm_key = 'u-1'").run(now - (OFF_DAYS + 1) * DAY);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?flag=offLong')).body.rows.map((v) => v.name), ['web-01']);
    // 다른 vCenter 목록은 따로 — 빈 목록이면 그 vCenter VM 만 지운다.
    await push('kr-vc-02', [{ key: 'u-9', name: 'x-01', power: 'on' }]);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms')).body.total, 3);
    await push('kr-vc-02', []);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms')).body.total, 2);
    // vCenter 장비를 지우면 VM 도 지운다.
    await t.call(tok.kradmin, 'DELETE', `/api/corps/${kr.id}/devices/${vcId}`);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM vms WHERE vcenter_id = ?').get(vcId).n, 0);
  } finally { await t.close(); }
});
