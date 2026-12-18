// 사건 전후 지표 — 기본 지표 고르기 · 구간(해상도·잘림·보관 만료) · 장비 순서·값 · 범위(404)·검증(400) · 화면 요약 수치.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { defaultMetric, incidentWindow, MAX_SPAN_MS } from '../src/incident/metrics.js';
import { beforeDuring } from '../../web/src/incidentStats.js';

const MIN = 60000; const DAY = 86400000;

test('기본 지표는 사건에 가장 많은 이벤트 종류를 따른다', () => {
  assert.equal(defaultMetric({ down: 3, 'breach:cpu': 1 }), 'availability');
  assert.equal(defaultMetric({ down: 1, 'breach:memory': 2 }), 'memory');
  assert.equal(defaultMetric({ hardware: 1 }), 'temp');
  assert.equal(defaultMetric({ port_errors: 2 }), 'net');
  assert.equal(defaultMetric({ cert: 4 }), 'cpu');
  assert.equal(defaultMetric({}), 'cpu');
});

test('구간 — 최근 사건은 5분, 오래되거나 긴 사건은 1시간 · 14일에서 자름 · 35일 지나면 만료', () => {
  const now = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN + 2 * MIN;
  const recent = incidentWindow({ opened_at: now - 30 * MIN, closed_at: null }, now);
  assert.equal(recent.res, 300);
  assert.equal(recent.from * 1000, Math.floor((now - 90 * MIN) / (5 * MIN)) * 5 * MIN);
  assert.equal(recent.to * 1000, Math.floor(now / (5 * MIN)) * 5 * MIN);
  assert.equal(recent.cut, false);
  assert.equal(recent.expired, false);
  const closed = incidentWindow({ opened_at: now - 5 * 60 * MIN, closed_at: now - 4 * 60 * MIN }, now);
  assert.equal(closed.to * 1000, Math.floor((now - 210 * MIN) / (5 * MIN)) * 5 * MIN); // 복구 30분 뒤까지
  assert.equal(incidentWindow({ opened_at: now - 10 * DAY, closed_at: now - 10 * DAY + 60 * MIN }, now).res, 3600);
  const long = incidentWindow({ opened_at: now - 20 * DAY, closed_at: null }, now);
  assert.equal(long.res, 3600);
  assert.equal(long.cut, true);
  assert.ok((long.to - long.from) * 1000 <= MAX_SPAN_MS);
  assert.equal(incidentWindow({ opened_at: now - 50 * DAY, closed_at: now - 50 * DAY + 60 * MIN }, now).expired, true);
});

test('직전 평균·사건 중 최악 — 시작이 걸친 버킷은 사건 중으로', () => {
  const R = 5 * MIN; const t0 = 1_000_000 * R;
  const t = [t0, t0 + R, t0 + 2 * R, t0 + 3 * R, t0 + 4 * R];
  const opened = t0 + 2 * R + MIN; // 세 번째 버킷 안
  assert.deepEqual(beforeDuring(t, [10, 20, 90, 70, null], opened, t0 + 3 * R + MIN, 'cpu', R), { before: 15, worst: 90 });
  assert.deepEqual(beforeDuring(t, [100, 100, 50, 0, 100], opened, null, 'availability', R), { before: 100, worst: 0 });
  assert.deepEqual(beforeDuring(t, [null, null, null, null, null], opened, null, 'cpu', R), { before: null, worst: null });
});

let t; let s; let token;
before(async () => {
  t = await startServer(); s = await seed(t);
  for (const name of ['kr-a', 'kr-b']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
});
after(async () => { await t.close(); });

const report = (devices, at) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: at, devices }),
}).then((r) => r.json());

test('사건 전후 지표 API — 처음 열린 순서·기본 가용률·지표 바꾸기·범위', async () => {
  const T0 = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN - 30 * MIN;
  await report([{ name: 'kr-a', state: 'up', cpu: 30 }, { name: 'kr-b', state: 'up', cpu: 50 }], T0 - 40 * MIN);
  await report([{ name: 'kr-b', state: 'down' }], T0);
  await report([{ name: 'kr-a', state: 'down' }], T0 + 2 * MIN);
  const inc = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/incidents?open=1`)).body[0];
  assert.ok(inc);
  const url = `/api/corps/${s.kr.id}/incidents/${inc.id}/metrics`;
  const r = await t.call(s.tok.krview, 'GET', url);
  assert.equal(r.status, 200);
  const d = r.body;
  assert.equal(d.metric, 'availability');
  assert.equal(d.defaultMetric, 'availability');
  assert.equal(d.unit, '%');
  assert.equal(d.resolutionSec, 300);
  assert.deepEqual(d.series.map((x) => x.label), ['kr-b', 'kr-a']); // 먼저 열린 장비가 앞(색 순서)
  assert.deepEqual(d.series.map((x) => x.slot), [0, 1]);
  assert.equal(d.series[0].values.length, d.t.length);
  const iBefore = d.t.indexOf(T0 - 40 * MIN);
  const iAt = d.t.indexOf(T0);
  assert.ok(iBefore >= 0 && iAt >= 0);
  assert.equal(d.series[0].values[iBefore], 100);
  assert.equal(d.series[0].values[iAt], 0);
  assert.equal(d.series[0].values[iBefore + 1], null); // 받은 값이 없는 칸은 null
  assert.equal(d.openedAt, T0);
  assert.equal(d.closedAt, null);

  const cpu = (await t.call(s.tok.krview, 'GET', `${url}?metric=cpu`)).body;
  assert.equal(cpu.metric, 'cpu');
  assert.deepEqual([cpu.series[0].values[iBefore], cpu.series[1].values[iBefore]], [50, 30]);
  assert.equal((await t.call(s.tok.krview, 'GET', `${url}?metric=bogus`)).status, 400);
  assert.equal((await t.call(s.tok.usadmin, 'GET', url)).status, 404);
  assert.equal((await t.call(s.tok.cview, 'GET', url)).status, 200);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/incidents/999999/metrics`)).status, 404);
});
