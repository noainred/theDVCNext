import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { scheduleWindowsIn, bucketRanges } from '../src/slo/maint.js';
import { evaluateSlo } from '../src/slo/slo.js';
import { rollupWriter } from '../src/metrics/rollup.js';

const H = 3600000; const DAY = 24 * H;

test('scheduleWindowsIn — 현지 시각·요일·자정 넘김·기간으로 자르기', () => {
  const mon = Date.parse('2026-12-14T00:00:00+09:00'); // 월요일
  assert.deepEqual(scheduleWindowsIn({ weekdays: '1,2,3,4,5,6,7', start_minute: 120, duration_minutes: 60, timezone: 'Asia/Seoul' }, mon, mon + 2 * DAY),
    [[mon + 2 * H, mon + 3 * H], [mon + 26 * H, mon + 27 * H]]);
  // 23:30 부터 1시간 — 전날 창의 꼬리(00:00~00:30)와 그날 창의 머리(23:30~24:00)
  assert.deepEqual(scheduleWindowsIn({ weekdays: '1,2,3,4,5,6,7', start_minute: 23 * 60 + 30, duration_minutes: 60, timezone: 'Asia/Seoul' }, mon, mon + DAY),
    [[mon, mon + H / 2], [mon + 23.5 * H, mon + DAY]]);
  assert.equal(scheduleWindowsIn({ weekdays: '1', start_minute: 60, duration_minutes: 30, timezone: 'Asia/Seoul' }, mon, mon + 7 * DAY).length, 1); // 월요일만
  assert.deepEqual(scheduleWindowsIn({ weekdays: '1', start_minute: 60, duration_minutes: 30, timezone: 'Not/AZone' }, mon, mon + DAY), []); // 시간대를 못 읽으면 빼지 않는다
});

test('bucketRanges — 걸친 칸 통째로, 겹치거나 맞닿으면 하나로', () => {
  assert.deepEqual(bucketRanges([[0, 1800e3], [3000e3, 4000e3]], 3600), [[0, 7200]]);
  assert.deepEqual(bucketRanges([[3600e3 + 1, 7200e3]], 3600), [[3600, 7200]]);
  assert.deepEqual(bucketRanges([[0, 300e3], [7200e3, 7300e3]], 3600), [[0, 3600], [7200, 10800]]);
});

test('장비 SLO — 점검 시간(태그 범위 1회성 · 장비 반복 일정)에 걸친 칸은 표본에서 뺀다', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const dev = async (name, tags) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name, tags })).body.id;
    const a = await dev('esx-a', ['env:prod']); const b = await dev('esx-b', []);
    const at = Math.floor(Date.now() / H) * H; // 정시 — 칸 경계에 맞춘다
    const add = rollupWriter(t.db);
    for (let h = 1; h <= 48; h++) {
      const ts = at - h * H + 60000;
      add(a, s.kr.id, { state: h >= 8 && h <= 10 ? 'down' : 'up' }, ts); // a: at-10h·-9h·-8h 칸이 장애
      add(b, s.kr.id, { state: h === 20 ? 'down' : 'up' }, ts); // b: at-20h 칸이 장애
    }
    const slo = { target: 99, windowDays: 7, deviceTypes: ['esxi_host'], tagFilter: '' };
    let r = evaluateSlo(t.db, s.kr.id, slo, { at });
    assert.deepEqual([r.samples, r.availability, r.maintSamples, r.maintDevices], [96, 95.833, 0, 0]);
    // 1회성 점검(태그 env:prod) at-10h+15분 ~ at-8h → a 의 at-10h·-9h 칸(장애 2) 뺌, at-8h 칸의 장애는 남는다
    t.db.prepare("INSERT INTO downtimes (corp_id, tag_filter, starts_at, ends_at, reason, created_at) VALUES (?, 'env:prod', ?, ?, '패치', ?)").run(s.kr.id, at - 10 * H + 15 * 60000, at - 8 * H, at);
    // 반복 일정(b 한 대, UTC 매일 at-20h 시각부터 1시간) → b 의 at-20h(장애)·at-44h(정상) 칸 뺌
    const hh = new Date(at - 20 * H).getUTCHours();
    t.db.prepare("INSERT INTO downtime_schedules (corp_id, device_id, weekdays, start_minute, duration_minutes, timezone, reason, created_at) VALUES (?, ?, '1,2,3,4,5,6,7', ?, 60, 'UTC', '백업', ?)").run(s.kr.id, b, hh * 60, at);
    r = evaluateSlo(t.db, s.kr.id, slo, { at, detail: true });
    assert.deepEqual([r.samples, r.maintSamples, r.maintDevices], [92, 4, 2]);
    assert.equal(r.availability, Math.round((100000 * 91) / 92) / 1000);
    assert.deepEqual(r.contributors.map((x) => [x.name, x.downSamples]), [['esx-a', 1]]); // b 의 장애는 점검 칸이라 빠짐
    // 일별 가용률도 같은 칸을 뺀다 — 장애가 남은 a 의 at-8h 칸이 든 날만 100 미만
    const kst = (ms) => new Date(ms + 9 * H).toISOString().slice(0, 10);
    assert.deepEqual(r.daily.filter((x) => x.availability !== null && x.availability < 100).map((x) => x.day), [kst(at - 8 * H + 60000)]);
    // 범위 밖 장비(다른 종류)는 점검에 걸려도 상관없다
    const srv = await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'srv', tags: ['env:prod'] });
    assert.equal(srv.status, 201);
    assert.equal(evaluateSlo(t.db, s.kr.id, slo, { at }).maintDevices, 2);
  } finally { await t.close(); }
});
