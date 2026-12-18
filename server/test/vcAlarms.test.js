// vCenter 경보 — 정제(상태·키·시각 상한), 이벤트(확인 안 된 빨강만·값 최신·닫힘·목록 없으면 판단 안 함), 처음 본 시각 유지, vCenter 장비만, ESXi 상세.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { sanitizeAlarms, alarmCondition, alarmDetail } from '../src/vcalarm/alarms.js';

test('정제·조건', () => {
  assert.equal(sanitizeAlarms(undefined), null);
  const now = Date.parse('2026-12-18T00:00:00Z');
  const items = sanitizeAlarms([
    { key: 'alarm-1.host-1', entityType: 'HostSystem', entity: 'esx-a', alarm: 'Host connection', status: 'red', time: '2026-12-17T00:00:00Z', acknowledged: false, x: 1 },
    { key: 'alarm-1.host-1', status: 'red' }, { key: 'bad key', status: 'red' }, { key: 'alarm-2.x', status: 'gray' }, null,
    { key: 'alarm-3.ds-1', entityType: 'Weird', entity: 'ds', alarm: '', status: 'yellow', time: '2099-01-01T00:00:00Z' },
    { key: 'alarm-4.host-2', entityType: 'HostSystem', entity: 'esx-b', alarm: 'HA', status: 'red', acknowledged: true },
  ], now);
  assert.deepEqual(items.map((a) => a.key), ['alarm-1.host-1', 'alarm-3.ds-1', 'alarm-4.host-2']);
  assert.deepEqual([items[0].since, items[0].x, items[1].entityType, items[1].alarm, items[1].since], [now - 86400000, undefined, null, '이름 모름', now]); // 미래 시각은 받은 시각으로
  const red = alarmCondition(items);
  assert.deepEqual(red.map((a) => a.key), ['alarm-1.host-1']); // 노랑·확인된 빨강은 빼고
  assert.equal(alarmDetail(red), 'Host connection @ esx-a');
});

test('보고 → 이벤트·장비 상세(vCenter·ESXi)·처음 본 시각', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    const esx = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: 'esx-a' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) }).then((r) => r.json());
    const A = (key, entity, status, ack = false, time = null) => ({ key, entityType: 'HostSystem', entity, alarm: `alarm ${key}`, status, acknowledged: ack, time });
    const open = () => t.db.prepare("SELECT * FROM events WHERE kind = 'vcalarm' AND ended_at IS NULL").all();

    await report([{ name: 'kr-vc-01', state: 'up', alarms: [A('a-1', 'esx-a', 'red'), A('a-2', 'esx-b', 'yellow'), A('a-3', 'esx-b', 'red', true)] }, { name: 'esx-a', state: 'up', alarms: [A('a-9', 'esx-a', 'red')] }]);
    let ev = open();
    assert.equal(ev.length, 1); assert.equal(ev[0].device_id, vc); // ESXi 장비에 실려 온 목록은 버린다
    assert.deepEqual([ev[0].value, ev[0].detail], [1, 'alarm a-1 @ esx-a']);
    assert.ok(ev[0].incident_id); // 장애성이라 사건에 묶는다
    const first = t.db.prepare("SELECT first_seen FROM vc_alarms WHERE a_key = 'a-1'").get().first_seen;

    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${vc}`)).body;
    assert.deepEqual(d.vcAlarms.map((a) => [a.key, a.status, a.acknowledged]), [['a-1', 'red', false], ['a-3', 'red', true], ['a-2', 'yellow', false]]);
    const h = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esx}`)).body;
    assert.deepEqual(h.vcAlarms.map((a) => [a.key, a.vcenterName]), [['a-1', 'kr-vc-01']]);

    // 빨강 하나 더 → 값 갱신, 처음 본 시각은 그대로
    await new Promise((r) => setTimeout(r, 5));
    await report([{ name: 'kr-vc-01', state: 'up', alarms: [A('a-1', 'esx-a', 'red'), A('a-4', 'esx-c', 'red')] }]);
    assert.equal(open()[0].value, 2);
    assert.equal(t.db.prepare("SELECT first_seen FROM vc_alarms WHERE a_key = 'a-1'").get().first_seen, first);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM vc_alarms').get().n, 2); // 없어진 경보는 지움
    // 목록이 없는 보고는 판단하지 않음 → vCenter 에서 확인하면 닫힘
    await report([{ name: 'kr-vc-01', state: 'up' }]);
    assert.equal(open().length, 1);
    await report([{ name: 'kr-vc-01', state: 'up', alarms: [A('a-1', 'esx-a', 'red', true), A('a-4', 'esx-c', 'yellow')] }]);
    assert.equal(open().length, 0);
    const evId = t.db.prepare("SELECT id FROM events WHERE kind = 'vcalarm' ORDER BY id LIMIT 1").get().id;
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${evId}/guide`)).body;
    assert.match(g.builtin[0].title, /vCenter 경보/);
  } finally { await t.close(); }
});
