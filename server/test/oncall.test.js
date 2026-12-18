// 당번 — 순번 계산(현지 날짜·교대 시각·시간대·음수 차례), 권한(순번=법인 관리자, 대신 서기=관리자·운영자, 범위 밖 404),
// 대신 서기 우선, 후보에서 빠진 사람은 자동 지정 안 함, 새 사건 자동 지정, 알림 본문 '담당'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { rotationSlot } from '../src/oncall/rotation.js';
import { assignIncident } from '../src/incident/incidents.js';
import { buildPayload } from '../src/notify/notify.js';

test('순번 계산 — 현지 날짜 기준', () => {
  const rot = { members: [11, 22, 33], shift_days: 7, handoff_minute: 9 * 60, timezone: 'Asia/Seoul', anchor_date: '2026-12-07' };
  // 2026-12-07 09:00 KST = 00:00Z
  const at = (iso) => Date.parse(iso);
  assert.equal(rotationSlot(rot, at('2026-12-07T00:00:00Z')).userId, 11);
  assert.equal(rotationSlot(rot, at('2026-12-06T23:59:00Z')).userId, 33); // 교대 1분 전 = 이전 차례(음수 순번)
  assert.equal(rotationSlot(rot, at('2026-12-14T00:00:00Z')).userId, 22);
  const s = rotationSlot(rot, at('2026-12-18T03:00:00Z')); // 12-18 12:00 KST
  assert.equal(s.userId, 22); assert.equal(s.startDate, '2026-12-14'); assert.equal(s.endDate, '2026-12-21');
  assert.equal(s.endsAt, at('2026-12-21T00:00:00Z'));
  // 다른 시간대: 같은 순간이라도 현지 날짜가 다르면 차례가 다르다
  const ny = { ...rot, timezone: 'America/New_York', handoff_minute: 0, shift_days: 1, anchor_date: '2026-12-18' };
  assert.equal(rotationSlot(ny, at('2026-12-18T04:59:00Z')).userId, 33); // NY 12-17 23:59
  assert.equal(rotationSlot(ny, at('2026-12-18T05:00:00Z')).userId, 11); // NY 12-18 00:00
});

test('당번 API·자동 지정', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const ids = Object.fromEntries(t.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
    const base = `/api/corps/${s.kr.id}/oncall`;
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10); // KST 오늘
    // 교대 2일 — 오늘 00:00(KST)부터 48시간이 krop. 아래에서 '지금 + 40분' 을 쓰므로 1일 교대면 23:20 이후 실행 때 자정을 넘어 다음 당번이 잡힌다(실제로 깨졌던 시각 의존).
    const body = { members: [ids.krop, ids.kradmin], shiftDays: 2, handoffTime: '00:00', timezone: 'Asia/Seoul', anchorDate: today, autoAssign: true };

    let r = await t.call(s.tok.krview, 'GET', base);
    assert.equal(r.status, 200); assert.equal(r.body.rotation, null); assert.equal(r.body.current, null); assert.deepEqual(r.body.candidates, []);
    assert.equal((await t.call(s.tok.usadmin, 'GET', base)).status, 404);
    assert.equal((await t.call(s.tok.krop, 'PUT', `${base}/rotation`, body)).status, 403); // 운영자는 순번을 못 정함
    assert.equal((await t.call(s.tok.admin, 'PUT', `${base}/rotation`, body)).status, 403);
    for (const bad of [
      { ...body, members: [ids.krview] }, { ...body, members: [ids.usadmin] }, { ...body, members: [ids.krop, ids.krop] },
      { ...body, shiftDays: 0 }, { ...body, shiftDays: 15 }, { ...body, handoffTime: '24:00' }, { ...body, timezone: 'Mars/Base' },
      { ...body, anchorDate: '2026-02-30' }, { ...body, autoAssign: 'yes' },
    ]) assert.equal((await t.call(s.tok.kradmin, 'PUT', `${base}/rotation`, bad)).status, 400, JSON.stringify(bad));
    r = await t.call(s.tok.kradmin, 'PUT', `${base}/rotation`, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.current.username, 'krop'); assert.equal(r.body.current.source, 'rotation');
    assert.equal(r.body.upcoming[1].username, 'kradmin');
    assert.ok(r.body.upcoming.length >= 4);
    // 현황 법인 표에 지금 당번
    const ov = (await t.call(s.tok.cview, 'GET', '/api/overview')).body.corporations;
    assert.equal(ov.find((c) => c.id === s.kr.id).oncall.username, 'krop');
    assert.equal(ov.find((c) => c.id === s.us.id).oncall, null);

    // 새 사건 → 당번 자동 지정
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-oc' })).body.id;
    const mkEvent = (at) => Number(t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail) VALUES (?, ?, 'down', ?, '')").run(s.kr.id, dev, at).lastInsertRowid);
    let at = Date.now();
    let inc = assignIncident(t.db, mkEvent(at), s.kr.id, dev, at).incidentId;
    assert.equal(t.db.prepare('SELECT assignee_id FROM incidents WHERE id = ?').get(inc).assignee_id, ids.krop);

    // 대신 서기가 우선
    assert.equal((await t.call(s.tok.krview, 'POST', `${base}/overrides`, { userId: ids.kradmin, startsAt: at - 1000, endsAt: at + 3600000 })).status, 403);
    assert.equal((await t.call(s.tok.krop, 'POST', `${base}/overrides`, { userId: ids.krview, startsAt: at - 1000, endsAt: at + 3600000 })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'POST', `${base}/overrides`, { userId: ids.kradmin, startsAt: at, endsAt: at + 40 * 86400000 })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'POST', `${base}/overrides`, { userId: ids.kradmin, startsAt: at - 7200000, endsAt: at - 3600000 })).status, 400);
    r = await t.call(s.tok.krop, 'POST', `${base}/overrides`, { userId: ids.kradmin, startsAt: at - 1000, endsAt: at + 3600000, reason: '휴가 교대' });
    assert.equal(r.status, 201);
    assert.equal(r.body.current.username, 'kradmin'); assert.equal(r.body.current.source, 'override');
    at = Date.now() + 20 * 60000; // 사건 묶음 창(10분) 밖
    inc = assignIncident(t.db, mkEvent(at), s.kr.id, dev, at).incidentId;
    assert.equal(t.db.prepare('SELECT assignee_id FROM incidents WHERE id = ?').get(inc).assignee_id, ids.kradmin);
    const ovId = r.body.overrides[0].id;
    assert.equal((await t.call(s.tok.usadmin, 'DELETE', `${base}/overrides/${ovId}`)).status, 404);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${base}/overrides/${ovId}`)).status, 200);

    // 알림 본문에 담당자
    const p = buildPayload('json', 'open', { id: 1, kind: 'down', corpCode: 'KR', deviceName: 'kr-oc', assignee: 'krop' });
    assert.match(p.text, /담당 krop/); assert.equal(p.event.assignee, 'krop');
    assert.doesNotMatch(buildPayload('json', 'close', { id: 1, kind: 'down', corpCode: 'KR', deviceName: 'kr-oc', assignee: 'krop' }).text, /담당/);

    // 당번이 소속에서 빠지면 유효하지 않음 → 자동 지정 안 함
    await t.call(s.tok.admin, 'PUT', `/api/users/${ids.krop}/memberships`, { memberships: [{ corpId: s.kr.id, role: 'corp_viewer' }] });
    r = await t.call(s.tok.kradmin, 'GET', base);
    assert.equal(r.body.current.valid, false);
    at = Date.now() + 40 * 60000;
    inc = assignIncident(t.db, mkEvent(at), s.kr.id, dev, at).incidentId;
    assert.equal(t.db.prepare('SELECT assignee_id FROM incidents WHERE id = ?').get(inc).assignee_id, null);

    // 자동 지정 끄기 · 순번 지우기
    r = await t.call(s.tok.kradmin, 'PUT', `${base}/rotation`, { members: [] });
    assert.equal(r.status, 200); assert.equal(r.body.rotation, null);
  } finally { await t.close(); }
});
