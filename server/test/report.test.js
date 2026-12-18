import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { weekStart, parseWeek, fmtDate, buildWeekly } from '../src/report/weekly.js';
import { rollupWriter } from '../src/metrics/rollup.js';

test('주 경계 — KST 월요일 0시', () => {
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-18T12:00:00+09:00'))), '2026-12-14');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-14T00:00:00+09:00'))), '2026-12-14');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-13T23:59:00+09:00'))), '2026-12-07');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-13T16:00:00Z'))), '2026-12-14'); // UTC 일요일 16시 = KST 월요일 01시
  assert.equal(parseWeek('2026-13-01'), null);
  assert.equal(parseWeek('x'), null);
});

let t; let s; let devId; let dev2;
before(async () => {
  t = await startServer(); s = await seed(t);
  devId = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'srv-1' })).body.id;
  dev2 = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-1' })).body.id;
});
after(async () => { await t.close(); });

test('리포트 — 가용률(보고 수 가중)·장애 시간(주 경계로 자름)·지난주 비교', () => {
  const start = weekStart(Date.now()) - 7 * 86400000; // 지난주(다 지난 주)
  const add = rollupWriter(t.db);
  // 이번 리포트 주: 정상 9, 장애 1 → 90% / 지난주: 정상 10 → 100%
  for (let i = 0; i < 9; i++) add(devId, s.kr.id, { state: 'up' }, start + i * 3600000);
  add(devId, s.kr.id, { state: 'down' }, start + 10 * 3600000);
  for (let i = 0; i < 10; i++) add(devId, s.kr.id, { state: 'up' }, start - 86400000 + i * 3600000);
  // 장애 이벤트: 주 시작 30분 전에 열려 주 시작 + 90분에 닫힘 → 이번 주 몫 90분, 지난주 몫 30분
  t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail) VALUES (?, ?, 'down', ?, ?, '')").run(s.kr.id, devId, start - 30 * 60000, start + 90 * 60000);
  const r = buildWeekly(t.db, [{ id: s.kr.id, code: 'KR', name: '한국' }], start, Date.now());
  const c = r.corporations[0];
  assert.equal(c.availability, 90);
  assert.equal(c.prev.availability, 100);
  assert.equal(c.events.downMinutes, 90);
  assert.equal(c.prev.downMinutes, 30);
  assert.equal(c.events.opened, 0); // 지난주에 열린 이벤트는 이번 주 건수에 넣지 않는다
  assert.equal(c.prev.opened, 1);
  assert.equal(c.lowestAvailability[0].availability, 90);
  assert.ok(c.highlights.some((h) => /가용률이 지난주보다 10\.00%p 낮아졌습니다/.test(h.text)));
  assert.equal(r.week.inProgress, false);
  assert.equal(r.totals.availability, 90);
});

test('API — 범위와 주 검증', async () => {
  let r = await t.call(s.tok.kradmin, 'GET', '/api/reports/weekly');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.corporations.map((c) => c.corpCode), ['KR']);
  assert.equal(r.body.week.inProgress, true);
  assert.equal(r.body.nextWeek, false);
  r = await t.call(s.tok.admin, 'GET', '/api/reports/weekly');
  assert.deepEqual(r.body.corporations.map((c) => c.corpCode), ['KR', 'US']);
  assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/reports/weekly?corpId=${s.us.id}`)).status, 404);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=2099-01-05')).status, 400);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=2020-01-06')).status, 400);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=bad')).status, 400);
  const last = fmtDate(weekStart(Date.now()) - 7 * 86400000);
  r = await t.call(s.tok.admin, 'GET', `/api/reports/weekly?week=${last}`);
  assert.equal(r.body.week.startDate, last);
  assert.equal(r.body.nextWeek, true);
});
