// 운영 일정 — 현지 시각 → UTC 변환(서머타임 포함), 반복 점검 창 펼치기, 당번 교대, 인증서 만료·용량 예측, 범위 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { zonedToUtc } from '../src/calendar/calendar.js';

const DAY = 86400000;
const dayOf = (iso) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY);

test('현지 시각 → UTC', () => {
  assert.equal(zonedToUtc(dayOf('2026-12-18'), 9 * 60, 'Asia/Seoul'), Date.parse('2026-12-18T00:00:00Z'));
  assert.equal(zonedToUtc(dayOf('2026-07-01'), 2 * 60, 'America/New_York'), Date.parse('2026-07-01T06:00:00Z')); // EDT
  assert.equal(zonedToUtc(dayOf('2026-12-01'), 2 * 60, 'America/New_York'), Date.parse('2026-12-01T07:00:00Z')); // EST
  assert.equal(zonedToUtc(dayOf('2026-03-29'), 3 * 60, 'Europe/Warsaw'), Date.parse('2026-03-29T01:00:00Z')); // 서머타임 시작일 03:00 CEST
});

test('운영 일정 API', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-cal' })).body.id;
    // 매일 02:00 KST 60분 반복 점검
    assert.equal((await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/downtime-schedules`, { weekdays: [1, 2, 3, 4, 5, 6, 7], startTime: '02:00', durationMinutes: 60, timezone: 'Asia/Seoul', reason: '백업' })).status, 201);
    const ids = Object.fromEntries(t.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
    // 기준일을 KST 어제로 — 오늘로 두면 09:00 KST 전에 돌릴 때 오늘 09:00 교대(→ krop)가 창에 먼저 들어와 결과가 시각에 따라 갈린다.
    // 어제 09:00 krop 시작 → 오늘+6일 09:00 kradmin → 오늘+13일 09:00 krop: 지금이 몇 시든 14일 안 교대는 이 두 번이다.
    const yesterday = new Date(Date.now() + 9 * 3600000 - DAY).toISOString().slice(0, 10);
    await t.call(s.tok.kradmin, 'PUT', `/api/corps/${s.kr.id}/oncall/rotation`, { members: [ids.krop, ids.kradmin], shiftDays: 7, handoffTime: '09:00', timezone: 'Asia/Seoul', anchorDate: yesterday });
    const at = Date.now();
    t.db.prepare("INSERT INTO device_tls (device_id, corp_id, not_after, data, observed_at) VALUES (?, ?, ?, '{}', ?)").run(dev, s.kr.id, at + 5 * DAY, at);
    t.db.prepare('INSERT INTO device_forecasts (device_id, metric, corp_id, current, slope_per_day, r2, days, threshold, days_to_threshold, days_to_full, updated_at) VALUES (?, ?, ?, 70, 1, 0.9, 30, 80, 10, 30, ?)').run(dev, 'disk', s.kr.id, at);
    t.db.prepare('INSERT INTO device_forecasts (device_id, metric, corp_id, current, slope_per_day, r2, days, threshold, days_to_threshold, days_to_full, updated_at) VALUES (?, ?, ?, 70, 1, 0.9, 30, 80, 40, 60, ?)').run(dev, 'memory', s.kr.id, at); // 14일 밖

    const r = await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/calendar`);
    assert.equal(r.status, 200);
    const items = r.body.items;
    for (let i = 1; i < items.length; i++) assert.ok(items[i - 1].at <= items[i].at, '시각순');
    const sched = items.filter((x) => x.type === 'schedule');
    assert.ok(sched.length >= 14 && sched.length <= 15, `반복 점검 ${sched.length}`);
    for (const x of sched) {
      const kst = new Date(x.endsAt + 9 * 3600000);
      assert.equal(kst.getUTCHours(), 3); assert.equal(kst.getUTCMinutes(), 0); // 02:00 + 60분 = 03:00 KST 에 끝
    }
    const oc = items.filter((x) => x.type === 'oncall');
    assert.equal(oc.length, 2); // 7일 순번 · 14일 안 교대 2번
    assert.match(oc[0].title, /^당번 교대 → kradmin$/);
    assert.ok(items.some((x) => x.type === 'cert' && x.deviceName === 'kr-cal'));
    const fc = items.filter((x) => x.type === 'forecast');
    assert.equal(fc.length, 1); assert.match(fc[0].title, /^디스크 80% 도달 예상/);
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/calendar?days=999`)).body.days, 31);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/calendar`)).status, 404);
  } finally { await t.close(); }
});
