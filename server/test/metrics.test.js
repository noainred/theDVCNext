import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { rangeSpec, pruneMetrics, RES_5M, RES_1H } from '../src/metrics/rollup.js';

let t; let s; let token; let devA;
before(async () => {
  t = await startServer(); s = await seed(t);
  devA = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-a' })).body;
  await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-b' });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '감시', type: 'monitoring', rules: { pollIntervalSec: 60, thresholds: { cpu: 80 } } });
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
});
after(async () => { await t.close(); });

const report = (devices, collectedAt) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }),
}).then((r) => r.json());

// 기준 시각: 실제 시각을 5분 경계로 내린 뒤 1분 — 버킷 경계에 걸쳐 흔들리지 않게.
const base = Math.floor(Date.now() / 300000) * 300000 - 240000;

test('기간 → 해상도', () => {
  assert.equal(rangeSpec('24h').res, RES_5M);
  assert.equal(rangeSpec('24h').buckets, 288);
  assert.equal(rangeSpec('7d').res, RES_1H);
  assert.equal(rangeSpec('2y'), null);
});

test('보고가 버킷에 쌓이고, null 은 표본으로 세지 않으며, 같은 보고는 두 번 세지 않는다', async () => {
  let r = await report([{ name: 'kr-a', state: 'up', cpu: 40, memory: 50 }, { name: 'kr-b', state: 'up', cpu: 90 }], base);
  assert.equal(r.sampled, 2);
  r = await report([{ name: 'kr-a', state: 'up', cpu: 40, memory: 50 }, { name: 'kr-b', state: 'up', cpu: 90 }], base); // 재전송
  assert.equal(r.sampled, 0);
  r = await report([{ name: 'kr-a', state: 'down', cpu: 60, memory: null }, { name: 'kr-b', state: 'up', cpu: '70' }], base + 30000);
  assert.equal(r.sampled, 2);
  r = await report([{ name: 'kr-a', state: 'up', cpu: 99 }], base - 120000); // 늦게 온 옛 보고 — 최신 상태도 추이도 건드리지 않는다
  assert.equal(r.sampled, 0);

  const d = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${devA.id}/metrics?range=1h`)).body;
  assert.equal(d.resolutionSec, 300);
  assert.equal(d.points.length, 12);
  const filled = d.points.filter((p) => p.cpu !== null);
  assert.equal(filled.length, 1);
  assert.equal(filled[0].cpu, 50); // (40+60)/2
  assert.equal(filled[0].cpuMax, 60);
  assert.equal(filled[0].memory, 50); // null 은 평균에 들어가지 않는다
  assert.equal(filled[0].availability, 50);
  assert.equal(d.points.filter((p) => p.cpu === null).length, 11); // 빈 버킷은 0 이 아니라 null
  assert.equal(d.summary.cpu.samples, 2);
  assert.equal(d.summary.disk.avg, null);
  assert.equal(d.thresholds.cpu, 80);
  assert.equal(d.gapBuckets, 1); // 60초 주기 · 5분 칸 → 빈 칸 1개까지 잇는다

  const c = (await t.call(s.tok.cview, 'GET', `/api/corps/${s.kr.id}/metrics?range=24h&metric=cpu`)).body;
  const cp = c.points.filter((p) => p.cpu !== null);
  assert.equal(cp.length, 1);
  assert.equal(cp[0].cpu, 65); // (40+60+90+70)/4 — 표본 가중 평균
  assert.equal(cp[0].cpuMax, 90);
  assert.deepEqual(c.top.map((x) => [x.name, x.avg, x.max]), [['kr-b', 80, 90], ['kr-a', 50, 60]]);

  const dc = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?range=7d&datacenterId=${s.krDc1.id}`)).body;
  assert.equal(dc.resolutionSec, 3600);
  assert.equal(dc.top.length, 2);
});

test('범위·입력 — 다른 법인은 404, 잘못된 값은 400', async () => {
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/metrics`)).status, 404);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/devices/${devA.id}/metrics`)).status, 404);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.us.id}/devices/${devA.id}/metrics`)).status, 404); // 남의 장비 id
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?range=2y`)).status, 400);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?metric=power`)).status, 400);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?datacenterId=${s.usDc1.id}`)).status, 404);
  assert.equal((await t.call(null, 'GET', `/api/corps/${s.kr.id}/metrics`)).status, 401);
});

test('보관 기간이 지난 버킷 정리 — 해상도별', () => {
  const old = Math.floor((Date.now() - 10 * 86400000) / 1000);
  t.db.prepare('INSERT INTO metrics_rollup (device_id, res, bucket, corp_id) VALUES (?, ?, ?, ?)').run(devA.id, RES_5M, old - (old % 300), s.kr.id);
  t.db.prepare('INSERT INTO metrics_rollup (device_id, res, bucket, corp_id) VALUES (?, ?, ?, ?)').run(devA.id, RES_1H, old - (old % 3600), s.kr.id);
  assert.equal(pruneMetrics(t.db), 1); // 5분은 3일 보관이라 지워지고, 1시간은 35일 보관이라 남는다
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM metrics_rollup WHERE res = ? AND bucket = ?').get(RES_1H, old - (old % 3600)).n, 1);
});

test('장비를 지우면 추이도 함께 지워진다', async () => {
  assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/corps/${s.kr.id}/devices/${devA.id}`)).status, 200);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM metrics_rollup WHERE device_id = ?').get(devA.id).n, 0);
});
