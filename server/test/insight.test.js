import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { band, judge, linreg, median, refreshInsights, computeCorp } from '../src/insight/insights.js';
import { rollupWriter } from '../src/metrics/rollup.js';

let t; let s; let devA; let devB;
// 기준 시각: 실제 시각을 정시로 내린 뒤 40분 — 최근 1시간 칸과 시간대 경계가 흔들리지 않게.
const NOW = Math.floor(Date.now() / 3600000) * 3600000 + 40 * 60000;
before(async () => {
  t = await startServer(); s = await seed(t);
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '감시', type: 'monitoring', rules: { thresholds: { disk: 80 } } });
  devA = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-a' })).body;
  devB = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-b' })).body;
  const add = rollupWriter(t.db);
  t.db.exec('BEGIN');
  // 지난 20일, 매시 정각+10분에 한 번: kr-a CPU 는 하루 주기(낮 60 · 밤 20)로 안정, 디스크는 하루 0.5%p 증가. kr-b 는 평탄.
  for (let h = 20 * 24; h >= 1; h -= 1) {
    const at = NOW - 40 * 60000 - h * 3600000 + 10 * 60000;
    const hod = new Date(at).getUTCHours();
    const day = (NOW - at) / 86400000;
    add(devA.id, s.kr.id, { state: 'up', cpu: (hod >= 8 && hod < 20 ? 60 : 20) + (h % 3), memory: 50, disk: 70 - day * 0.5 }, at);
    add(devB.id, s.kr.id, { state: 'up', cpu: 40 + (h % 2), memory: 30, disk: 40 }, at);
  }
  // 지금(최근 1시간): kr-a CPU 가 평소보다 크게 높음, kr-b 는 평소대로
  const hodNow = new Date(NOW).getUTCHours();
  const usual = hodNow >= 8 && hodNow < 20 ? 60 : 20;
  add(devA.id, s.kr.id, { state: 'up', cpu: usual + 35, memory: 50, disk: 70 }, NOW - 20 * 60000);
  add(devB.id, s.kr.id, { state: 'up', cpu: 41, memory: 30, disk: 40 }, NOW - 20 * 60000);
  t.db.exec('COMMIT');
});
after(async () => { await t.close(); });

test('통계 도우미', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(band('cpu', [1, 2, 3]), null); // 표본 5개 미만이면 판정하지 않는다
  const b = band('cpu', [30, 31, 29, 30, 30, 32]);
  assert.equal(b.expected, 30);
  assert.equal(judge('cpu', 33, b), null); // 바닥값(2%p) 덕에 작은 흔들림은 이상이 아니다
  assert.ok(judge('cpu', 70, b).score > 4);
  assert.equal(judge('cpu', null, b), null);
  const fit = linreg([[0, 10], [1, 12], [2, 14], [3, 16]]);
  assert.equal(fit.slope, 2);
  assert.equal(fit.r2, 1);
});

test('이상 탐지 — 같은 시각 평소값 대비, 평소대로인 장비는 빠진다', () => {
  const r = computeCorp(t.db, s.kr.id, NOW);
  const a = r.anomalies.filter((x) => x.metric === 'cpu');
  assert.deepEqual(a.map((x) => x.deviceId), [devA.id]);
  assert.ok(a[0].score > 4);
  assert.ok(a[0].value - a[0].expected >= 30);
});

test('용량 예측 — 증가 추세만, 임계·100% 도달 일수', () => {
  const r = computeCorp(t.db, s.kr.id, NOW);
  const f = r.forecasts.filter((x) => x.metric === 'disk');
  assert.deepEqual(f.map((x) => x.deviceId), [devA.id]); // kr-b 는 평탄이라 없음
  assert.ok(Math.abs(f[0].slopePerDay - 0.5) < 0.05);
  assert.ok(Math.abs(f[0].daysToThreshold - 20) < 2.5); // 70% → 80% 에 하루 0.5%p
  assert.ok(Math.abs(f[0].daysToFull - 60) < 5);
  assert.ok(f[0].r2 > 0.9);
});

test('저장·조회·범위 — 장비 상세와 추이 평소 범위', async () => {
  await refreshInsights(t.db, NOW);
  const r = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/insights`)).body;
  assert.equal(r.anomalies[0].deviceName, 'kr-a');
  assert.equal(r.anomalies[0].direction, 'up');
  assert.equal(r.forecasts[0].metric, 'disk');
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/insights`)).status, 404);
  assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/insights')).body.anomalies.length, 0);
  assert.equal((await t.call(s.tok.cview, 'GET', '/api/insights')).body.anomalies.length, 1);
  const det = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${devA.id}`)).body;
  assert.equal(det.insights.anomalies[0].metric, 'cpu');
  const m = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${devA.id}/metrics?range=7d`)).body;
  const withBand = m.points.filter((p) => p.cpuLo !== null);
  assert.ok(withBand.length > 100);
  // 다시 계산해도 '처음 본 시각' 은 유지
  const since = r.anomalies[0].since;
  await refreshInsights(t.db, NOW + 600000);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/insights`)).body.anomalies[0].since, since);
});
