import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { diffConditions, sweepStale, pruneEvents, EVENT_RETENTION_MS } from '../src/edge/events.js';

let t; let s; let token;
before(async () => {
  t = await startServer(); s = await seed(t);
  for (const name of ['kr-a', 'kr-b']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
  await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-a' });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '감시', type: 'monitoring', rules: { pollIntervalSec: 60, thresholds: { cpu: 80 } } });
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
});
after(async () => { await t.close(); });

const report = (devices, collectedAt = Date.now()) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }),
}).then((r) => r.json());

test('판정 — unknown·빈 값은 열지도 닫지도 않는다', () => {
  const th = { cpu: 80 };
  assert.deepEqual(diffConditions({ state: 'unknown', cpu: null }, th, new Set(['down', 'breach:cpu'])), { open: [], close: [], update: [] });
  assert.deepEqual(diffConditions({ state: 'up', cpu: 50 }, th, new Set(['down', 'breach:cpu'])).close, ['down', 'breach:cpu']);
  assert.equal(diffConditions({ state: 'down', cpu: 90 }, th, new Set()).open.length, 2);
  assert.deepEqual(diffConditions({ state: 'up', cpu: 95 }, th, new Set(['breach:cpu'])).update, [{ kind: 'breach:cpu', value: 95 }]);
  assert.deepEqual(diffConditions({ state: 'up', cpu: 95 }, {}, new Set(['breach:cpu'])).close, ['breach:cpu']);
});

test('장애 발생 → 복구가 이벤트로 남는다', async () => {
  let r = await report([{ name: 'kr-a', state: 'down', detail: 'TCP 443 ETIMEDOUT' }, { name: 'kr-b', state: 'up', cpu: 91 }]);
  assert.equal(r.eventsOpened, 2);
  r = await report([{ name: 'kr-a', state: 'down' }, { name: 'kr-b', state: 'up', cpu: 97 }]);
  assert.equal(r.eventsOpened, 0); // 이미 열려 있으면 새로 열지 않는다
  let open = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body;
  assert.deepEqual(open.map((e) => e.kind).sort(), ['breach:cpu', 'down']);
  assert.equal(open.find((e) => e.kind === 'breach:cpu').value, 97); // 최대값 유지
  r = await report([{ name: 'kr-a', state: 'up' }, { name: 'kr-b', state: 'up', cpu: 30 }]);
  assert.equal(r.eventsClosed, 2);
  open = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body;
  assert.equal(open.length, 0);
  const all = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events`)).body;
  assert.ok(all.every((e) => e.endedAt));
});

test('범위 — 다른 법인 사용자에게는 보이지 않고, 확인은 법인 관리자·운영자만', async () => {
  await report([{ name: 'kr-a', state: 'down' }]);
  assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/events?open=1')).body.length, 0);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/events`)).status, 404);
  const ev = (await t.call(s.tok.cview, 'GET', '/api/events?open=1')).body;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].corpCode, 'KR');
  const url = `/api/corps/${s.kr.id}/events/${ev[0].id}/ack`;
  assert.equal((await t.call(s.tok.krview, 'POST', url)).status, 403);
  assert.equal((await t.call(s.tok.admin, 'POST', url)).status, 403);
  assert.equal((await t.call(s.tok.krop, 'POST', url)).status, 200);
  assert.equal((await t.call(s.tok.krop, 'POST', url)).status, 409);
  const ov = (await t.call(s.tok.cview, 'GET', '/api/overview')).body;
  assert.equal(ov.totals.openEvents, 1);
  // 장비 상세에 이벤트
  const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices?q=kr-a`)).body;
  const d = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${list[0].id}`)).body;
  assert.ok(d.events.length >= 2);
  assert.equal(d.events[0].ackedBy, 'krop');
});

test('보고 끊김 — 주기 점검이 stale 을 열고 다음 보고가 닫는다 · 오래된 닫힌 이벤트 정리', async () => {
  const future = Date.now() + 10 * 60 * 1000;
  assert.ok(sweepStale(t.db, future) >= 2);
  assert.equal(sweepStale(t.db, future), 0); // 두 번 열지 않는다
  const r = await report([{ name: 'kr-a', state: 'up' }, { name: 'kr-b', state: 'up', cpu: 10 }]);
  assert.ok(r.eventsClosed >= 2);
  assert.ok(pruneEvents(t.db, Date.now() + EVENT_RETENTION_MS + 1000) >= 1);
});
