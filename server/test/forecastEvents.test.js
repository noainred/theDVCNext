// 용량 가득 참 예고 이벤트 — 판정(열기·여유 두고 닫기·옛 추세 제외·끔) · 정책 검증 · 인사이트 주기에서 열고 닫기 · 알림 · 사건에 넣지 않음.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { planForecast, forecastDetail, closeAfterDays, DEFAULT_FULL_DAYS } from '../src/insight/forecastEvents.js';
import { refreshInsights } from '../src/insight/insights.js';
import { rollupWriter } from '../src/metrics/rollup.js';
import { normalizeRules } from '../src/policy/engine.js';
import { buildPayload } from '../src/notify/notify.js';

const today = 20000;
const f = (metric, daysToFull, lastDay = today) => ({ metric, daysToFull, current: 90, slopePerDay: 2, lastDay });

test('판정 — fullDays 안이면 열고, 1.5배 + 1일을 넘거나 예측이 사라지면 닫는다', () => {
  assert.equal(DEFAULT_FULL_DAYS, 7);
  assert.deepEqual(planForecast([f('disk', 5)], false, 7, today).open.value, 5);
  assert.equal(planForecast([f('disk', 8)], false, 7, today), null);
  assert.equal(planForecast([f('disk', 3, today - 3)], false, 7, today), null); // 보고가 끊긴 장비의 옛 추세는 새로 열지 않는다
  assert.equal(planForecast([{ metric: 'disk', daysToFull: null }], false, 7, today), null);
  const two = planForecast([f('memory', 6), f('disk', 2)], false, 7, today).open;
  assert.equal(two.value, 2);
  assert.match(two.detail, /^디스크 약 2일 뒤 가득 참\(지금 90%, 하루 \+2%p\) · 메모리 약 6일 뒤/);
  assert.equal(closeAfterDays(7), 11.5);
  assert.deepEqual(planForecast([f('disk', 10)], true, 7, today).update.value, 10); // 경계 근처에서는 닫지 않는다
  assert.deepEqual(planForecast([f('disk', 12)], true, 7, today), { close: true });
  assert.deepEqual(planForecast([], true, 7, today), { close: true });
  assert.deepEqual(planForecast([f('disk', 1)], true, 0, today), { close: true }); // 끄면 열린 것도 닫는다
  assert.equal(planForecast([f('disk', 1)], false, 0, today), null);
  assert.ok(forecastDetail(Array.from({ length: 20 }, () => f('disk', 1))).length <= 200);
});

test('정책 — fullDays 는 0~90 정수', () => {
  assert.equal(normalizeRules('monitoring', { thresholds: { fullDays: 14 } }).rules.thresholds.fullDays, 14);
  assert.equal(normalizeRules('monitoring', { thresholds: { fullDays: 0 } }).rules.thresholds.fullDays, 0);
  for (const bad of [-1, 91, 1.5, 'x']) assert.ok(normalizeRules('monitoring', { thresholds: { fullDays: bad } }).error, String(bad));
});

test('알림 본문 — 내용에 날수가 있어 값을 되풀이하지 않는다', () => {
  const p = buildPayload('slack', 'open', { kind: 'forecast', corpCode: 'KR', deviceName: 'kr-a', value: 3.7, threshold: 7, detail: '디스크 약 3.7일 뒤 가득 참(지금 89%, 하루 +3%p)' });
  assert.equal(p.text, '[발생] KR kr-a — 용량 가득 참 예고 · 디스크 약 3.7일 뒤 가득 참(지금 89%, 하루 +3%p)');
});

let t; let s; let dev; let flat;
const NOW = Math.floor(Date.now() / 3600000) * 3600000 + 40 * 60000;
before(async () => {
  t = await startServer(); s = await seed(t);
  dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-fill' })).body;
  flat = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-flat' })).body;
  await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '예고', format: 'generic', url: 'https://hooks.example.com/x', kinds: ['forecast'] });
  const add = rollupWriter(t.db);
  t.db.exec('BEGIN');
  // 지난 14일, 하루 4번: kr-fill 디스크가 하루 3%p 씩 오른다(지금쯤 약 89% → 4일 안팎에 100%). kr-flat 은 평탄.
  for (let h = 14 * 24; h >= 1; h -= 6) {
    const at = NOW - h * 3600000;
    const day = (NOW - at) / 86400000;
    add(dev.id, s.kr.id, { state: 'up', cpu: 20, memory: 40, disk: 89 - day * 3 }, at);
    add(flat.id, s.kr.id, { state: 'up', cpu: 20, memory: 40, disk: 50 }, at);
  }
  t.db.exec('COMMIT');
});
after(async () => { await t.close(); });

const openEvents = () => t.db.prepare("SELECT * FROM events WHERE kind = 'forecast' AND ended_at IS NULL").all();

test('인사이트 주기가 예고 이벤트를 열고, 알림을 넣고, 사건에는 넣지 않는다', async () => {
  await refreshInsights(t.db, NOW);
  const ev = openEvents();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].device_id, dev.id);
  assert.equal(ev[0].threshold, 7);
  assert.ok(ev[0].value > 2 && ev[0].value < 6, String(ev[0].value));
  assert.match(ev[0].detail, /^디스크 약 [\d.]+일 뒤 가득 참\(지금 [\d.]+%, 하루 \+[\d.]+%p\)$/);
  assert.equal(ev[0].incident_id, null);
  const out = t.db.prepare('SELECT payload FROM notify_outbox WHERE event_id = ?').all(ev[0].id);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0].payload).event.kind, 'forecast');
  // 다시 돌려도 새로 열지 않는다(같은 이벤트 갱신)
  await refreshInsights(t.db, NOW + 600000);
  assert.equal(openEvents().length, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM notify_outbox').get().n, 1);
  // 장비 이벤트 목록·대응 가이드에도 보인다
  const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body;
  assert.ok(list.some((e) => e.kind === 'forecast' && e.kindLabel === '용량 가득 참 예고'));
});

test('정책에서 끄면(fullDays 0) 열린 예고가 닫힌다', async () => {
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/policies', { name: '예고 끔', type: 'monitoring', rules: { thresholds: { fullDays: 0 } } })).status, 201);
  await refreshInsights(t.db, NOW + 1200000);
  assert.equal(openEvents().length, 0);
  const closed = t.db.prepare("SELECT ended_at FROM events WHERE kind = 'forecast'").get();
  assert.equal(closed.ended_at, NOW + 1200000);
});
