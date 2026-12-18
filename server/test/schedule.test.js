// 반복 점검 시간 — 현지 요일·시각 판정(자정 넘김·시간대), 검증, 권한, 진행 중이면 무음(mutedMap), 끄면 무음 아님.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { windowAt, localParts, validTz, scheduleText } from '../src/monitor/schedule.js';
import { mutedMap } from '../src/monitor/downtime.js';

const kst = (s) => Date.parse(`${s}+09:00`);

test('창 판정 — 요일·시작·길이·자정 넘김·시간대', () => {
  // 2026-12-15 는 화요일(KST)
  assert.deepEqual(localParts(kst('2026-12-15T02:30:00'), 'Asia/Seoul'), { weekday: 2, minute: 150 });
  const s = { weekdays: [2], start_minute: 120, duration_minutes: 120, timezone: 'Asia/Seoul' }; // 화 02:00~04:00
  assert.equal(windowAt(s, kst('2026-12-15T01:59:00')), null);
  assert.equal(windowAt(s, kst('2026-12-15T02:00:00')).endsAt, kst('2026-12-15T04:00:00'));
  assert.equal(windowAt(s, kst('2026-12-15T03:59:30')).endsAt, kst('2026-12-15T04:00:00'));
  assert.equal(windowAt(s, kst('2026-12-15T04:00:00')), null);
  assert.equal(windowAt(s, kst('2026-12-16T02:30:00')), null); // 수요일
  // 일 23:00 부터 180분 → 월 02:00 까지(전날 요일 창이 이어짐)
  const n = { weekdays: [7], start_minute: 23 * 60, duration_minutes: 180, timezone: 'Asia/Seoul' };
  assert.equal(windowAt(n, kst('2026-12-14T01:00:00')).endsAt, kst('2026-12-14T02:00:00')); // 2026-12-14 월
  assert.equal(windowAt(n, kst('2026-12-14T02:00:00')), null);
  assert.equal(windowAt(n, kst('2026-12-13T23:30:00')).endsAt, kst('2026-12-14T02:00:00'));
  // 시간대: 바르샤바 화 02:00(겨울 UTC+1) = KST 화 10:00
  const w = { weekdays: [2], start_minute: 120, duration_minutes: 60, timezone: 'Europe/Warsaw' };
  assert.ok(windowAt(w, kst('2026-12-15T10:30:00')));
  assert.equal(windowAt(w, kst('2026-12-15T02:30:00')), null);
  assert.equal(validTz('Bad/Zone'), false); assert.equal(validTz('America/New_York'), true);
  assert.equal(scheduleText({ weekdays: [2, 4], start_minute: 120, duration_minutes: 90, timezone: 'Asia/Seoul' }), '매주 화·목 02:00부터 90분 (Asia/Seoul)');
});

test('API — 검증·권한·무음 연동', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = (name, tags) => t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, tags });
    const a = (await mk('kr-a', 'env:prod')).body; const b = (await mk('kr-b', 'env:dev')).body;
    const url = `/api/corps/${s.kr.id}/downtime-schedules`;
    const body = { weekdays: [1, 2, 3, 4, 5, 6, 7], startTime: '00:00', durationMinutes: 1440, tagFilter: 'env:prod', reason: '야간 배치' };
    assert.equal((await t.call(s.tok.krview, 'POST', url, body)).status, 403);
    assert.equal((await t.call(s.tok.admin, 'POST', url, body)).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'POST', url, body)).status, 404);
    for (const bad of [{ weekdays: [] }, { weekdays: [8] }, { startTime: '24:00' }, { startTime: '2:00' }, { durationMinutes: 0 }, { durationMinutes: 1441 }, { durationMinutes: '60' }, { timezone: 'Mars/Base' }, { deviceName: 'nope' }, { deviceName: 'kr-a', tagFilter: 'env:prod' }]) {
      assert.equal((await t.call(s.tok.krop, 'POST', url, { ...body, ...bad })).status, 400, JSON.stringify(bad));
    }
    const sc = await t.call(s.tok.krop, 'POST', url, body);
    assert.equal(sc.status, 201); assert.equal(sc.body.active, true); assert.equal(sc.body.text, '매주 월·화·수·목·금·토·일 00:00부터 1440분 (Asia/Seoul)');
    let m = mutedMap(t.db, s.kr.id, Date.now());
    assert.ok(m.has(a.id)); assert.ok(!m.has(b.id)); assert.equal(m.get(a.id).reason, '야간 배치 (반복)');
    assert.equal((await t.call(s.tok.krview, 'GET', url)).body.items.length, 1);
    assert.equal((await t.call(s.tok.krview, 'PATCH', `${url}/${sc.body.id}`, { enabled: false })).status, 403);
    assert.equal((await t.call(s.tok.krop, 'PATCH', `${url}/${sc.body.id}`, { enabled: false })).body.active, false);
    m = mutedMap(t.db, s.kr.id, Date.now());
    assert.ok(!m.has(a.id));
    // 장비 상세에도 무음으로 보인다(같은 판정)
    await t.call(s.tok.krop, 'PATCH', `${url}/${sc.body.id}`, { enabled: true });
    const det = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${a.id}`)).body;
    assert.equal(det.muted.reason, '야간 배치 (반복)');
    assert.equal((await t.call(s.tok.usadmin, 'DELETE', `${url}/${sc.body.id}`)).status, 404);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${url}/${sc.body.id}`)).status, 204);
    assert.equal(mutedMap(t.db, s.kr.id, Date.now()).size, 0);
  } finally { await t.close(); }
});
