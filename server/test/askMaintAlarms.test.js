// 질문 주제 — 유지보수 모드 호스트(오래된 것만)·vCenter 경보(빨강·노랑·확인 안 됨·이름), 범위(다른 법인 안 보임).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseQuestion } from '../src/ask/parse.js';

test('해석 — 유지보수 모드·vCenter 경보', () => {
  let p = parseQuestion('유지보수 모드 호스트');
  assert.deepEqual([p.topic, p.maintLong, p.unknown], ['maint', false, []]);
  p = parseQuestion('오래된 유지보수 모드 ESXi 몇 대?');
  assert.deepEqual([p.topic, p.maintLong, p.count, p.unknown], ['maint', true, true, []]);
  p = parseQuestion('유지보수 중인 호스트');
  assert.deepEqual([p.topic, p.unknown], ['maint', []]);
  p = parseQuestion('hosts in maintenance mode');
  assert.equal(p.topic, 'maint');
  p = parseQuestion('vCenter 경보');
  assert.deepEqual([p.topic, p.alarmStatus, p.alarmUnacked, p.unknown], ['vcalarms', null, false, []]);
  p = parseQuestion('확인 안 된 빨간 vCenter 경보');
  assert.deepEqual([p.topic, p.alarmStatus, p.alarmUnacked, p.unknown], ['vcalarms', 'red', true, []]);
  p = parseQuestion('esx-a 에 걸린 vcenter 알람 노랑');
  assert.deepEqual([p.topic, p.alarmStatus, p.names], ['vcalarms', 'yellow', ['esx-a']]);
  // 'vCenter' 없는 '경보' 는 이벤트, VM 낱말이 있으면 VM 점검
  assert.equal(parseQuestion('어제 경보').topic, 'events');
  assert.deepEqual([parseQuestion('vCenter 경보 걸린 VM').topic, parseQuestion('vCenter 경보 걸린 VM').vmFlag], ['vms', 'alarm']);
});

test('답 — 범위 안에서만, 거르기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, usDc1 } = s;
    const mk = async (corp, dc, tk, type, name) => (await t.call(tk, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name })).body.id;
    const krVc = await mk(kr, krDc1, tok.kradmin, 'vcenter', 'kr-vc-01');
    const usVc = await mk(us, usDc1, tok.usadmin, 'vcenter', 'us-vc-01');
    const e1 = await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'kr-esx-01');
    const e2 = await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'kr-esx-02');
    const e3 = await mk(us, usDc1, tok.usadmin, 'esxi_host', 'us-esx-01');
    const now = Date.now(); const DAY = 86400000;
    const mm = t.db.prepare('INSERT INTO host_maintenance (device_id, corp_id, since, seen_at) VALUES (?, ?, ?, ?)');
    mm.run(e1, kr.id, now - 5 * DAY, now); mm.run(e2, kr.id, now - 3600000, now); mm.run(e3, us.id, now - 9 * DAY, now);
    const al = t.db.prepare(`INSERT INTO vc_alarms (vcenter_id, a_key, corp_id, entity_type, entity, alarm, status, since, acknowledged, first_seen, updated_at) VALUES (?, ?, ?, 'HostSystem', ?, ?, ?, ?, ?, ?, ?)`);
    al.run(krVc, 'a-1', kr.id, 'kr-esx-01', 'Host connection', 'red', now - DAY, 0, now, now);
    al.run(krVc, 'a-2', kr.id, 'kr-esx-02', 'Host hardware sensor', 'yellow', now - DAY, 0, now, now);
    al.run(krVc, 'a-3', kr.id, 'kr-esx-02', 'HA host status', 'red', now - DAY, 1, now, now);
    al.run(usVc, 'a-9', us.id, 'us-esx-01', 'Host connection', 'red', now - DAY, 0, now, now);
    const ask = async (tk, q) => (await t.call(tk, 'POST', '/api/ask', { q })).body;

    let r = await ask(tok.krview, '유지보수 모드 호스트');
    assert.deepEqual(r.rows.map((x) => x.name), ['kr-esx-01', 'kr-esx-02']); // 오래된 것 먼저, 다른 법인 안 보임
    assert.equal(r.longDays, 3);
    r = await ask(tok.cview, '오래된 유지보수 모드 호스트 몇 대');
    assert.deepEqual([r.total, r.text], [2, '조건에 맞는 유지보수 모드 호스트는 2대입니다.']);
    r = await ask(tok.cview, 'KR 유지보수 모드 kr-esx-02');
    assert.deepEqual(r.rows.map((x) => x.name), ['kr-esx-02']);

    r = await ask(tok.krview, 'vCenter 경보');
    assert.deepEqual(r.rows.map((x) => x.key), ['a-1', 'a-3', 'a-2']); // 빨강·미확인 먼저
    assert.deepEqual([r.rows[0].corpCode, r.rows[0].vcenterName], ['KR', 'kr-vc-01']);
    r = await ask(tok.cview, '확인 안 된 빨간 vCenter 경보');
    assert.deepEqual(r.rows.map((x) => x.key).sort(), ['a-1', 'a-9']);
    r = await ask(tok.cview, 'kr-esx-02 vcenter 알람');
    assert.deepEqual(r.rows.map((x) => x.key), ['a-3', 'a-2']);
    r = await ask(tok.cview, '노란 vCenter 경보 몇 건');
    assert.equal(r.total, 1);
  } finally { await t.close(); }
});
