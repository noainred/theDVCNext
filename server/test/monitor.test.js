import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { normalizeRules, monitoringFor } from '../src/policy/engine.js';

let t; let s; let token;
const base = () => `/api/corps/${s.kr.id}`;
before(async () => {
  t = await startServer(); s = await seed(t);
  await t.call(s.tok.kradmin, 'POST', `${base()}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'db-1', tags: 'env:prod role:db' });
  await t.call(s.tok.kradmin, 'POST', `${base()}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'web-1', tags: 'env:prod role:web' });
  await t.call(s.tok.kradmin, 'POST', `${base()}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'lab-1', tags: 'env:dev' });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '기본', type: 'monitoring', rules: { pollIntervalSec: 60, thresholds: { cpu: 90 } } });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: 'DB 는 엄격하게', type: 'monitoring', rules: { tagFilter: 'role:db', thresholds: { cpu: 70 } } });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '깜빡임 억제', type: 'monitoring', rules: { tagFilter: 'env:prod', forMinutes: 10 } });
  await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'hook', format: 'generic', url: 'http://127.0.0.1:9/x' });
  token = (await t.call(s.tok.admin, 'POST', `${base()}/agents`, { name: 'e' })).body.token;
});
after(async () => { await t.close(); });

const report = (devices, collectedAt) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }),
}).then((r) => r.json());
const openEvents = async () => (await t.call(s.tok.krview, 'GET', `${base()}/events?open=1`)).body;
const outbox = () => t.db.prepare('SELECT COUNT(*) n FROM notify_outbox').get().n;
const T0 = Math.floor(Date.now() / 60000) * 60000 - 30 * 60000;

test('정책 검증 — 태그 범위에는 수집 주기를 둘 수 없고, 지속 시간은 0~1440', () => {
  assert.ok(normalizeRules('monitoring', { tagFilter: 'env:prod', pollIntervalSec: 60 }).error);
  assert.ok(normalizeRules('monitoring', { forMinutes: 2000 }).error);
  assert.ok(normalizeRules('monitoring', { tagFilter: 'bad filter!' }).error);
  assert.deepEqual(normalizeRules('monitoring', { tagFilter: ' role:db  -env:dev ', thresholds: { cpu: 70 } }).rules, { tagFilter: 'role:db -env:dev', thresholds: { cpu: 70 } });
});

test('장비별 감시 설정 — 태그 범위가 이기고, 법인 기본값에는 들어가지 않는다', () => {
  const now = Date.now();
  const p = (id, rules, extra = {}) => ({ id, name: `p${id}`, type: 'monitoring', enabled: true, targetAll: true, updatedAt: now + id, version: 1, rules, ...extra });
  const r = monitoringFor([p(2, { tagFilter: 'role:db', thresholds: { cpu: 70 } }), p(1, { pollIntervalSec: 60, thresholds: { cpu: 90, memory: 95 } }), p(3, { thresholds: { cpu: 85 } }, { targetAll: false })]);
  assert.deepEqual(r(['role:db']).thresholds, { cpu: 70, memory: 95 });
  assert.deepEqual(r(['role:web']).thresholds, { cpu: 85, memory: 95 });
  assert.deepEqual(r(null).thresholds, { cpu: 85, memory: 95 });
  assert.equal(r(['role:db']).pollIntervalSec, 60);
});

test('지속 시간 — 10분 이어져야 열리고, 발생 시각은 처음 보인 시각', async () => {
  let r = await report([{ name: 'db-1', state: 'up', cpu: 75 }, { name: 'lab-1', state: 'up', cpu: 95 }], T0);
  assert.equal(r.eventsOpened, 1); // lab-1 은 지속 시간 없음 → 바로
  assert.equal(r.eventsPending, 1); // db-1 은 70 넘었지만 대기
  r = await report([{ name: 'db-1', state: 'up', cpu: 80 }], T0 + 5 * 60000);
  assert.equal(r.eventsOpened, 0);
  r = await report([{ name: 'db-1', state: 'up', cpu: 72 }], T0 + 10 * 60000);
  assert.equal(r.eventsOpened, 1);
  const e = (await openEvents()).find((x) => x.deviceName === 'db-1');
  assert.equal(e.startedAt, T0);
  assert.equal(e.value, 80); // 대기 중 최대값
  assert.equal(e.threshold, 70);
});

test('지속 시간 — 중간에 풀리면 대기를 버리고, 값이 없으면 대기를 유지한다', async () => {
  await report([{ name: 'web-1', state: 'down' }], T0 + 11 * 60000);
  await report([{ name: 'web-1', state: 'unknown' }], T0 + 13 * 60000); // 판단 불가 → 대기 유지
  await report([{ name: 'web-1', state: 'up' }], T0 + 15 * 60000); // 풀림 → 대기 삭제
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM pending_conditions WHERE kind = 'down'").get().n, 0);
  const r = await report([{ name: 'web-1', state: 'down' }], T0 + 22 * 60000);
  assert.equal(r.eventsOpened, 0); // 다시 처음부터 10분
  assert.ok(!(await openEvents()).some((x) => x.deviceName === 'web-1'));
});

test('점검 시간 — 권한·범위, 무음이면 이벤트는 남고 알림은 없다', async () => {
  const url = `${base()}/downtimes`;
  assert.equal((await t.call(s.tok.krview, 'POST', url, { durationMinutes: 60 })).status, 403);
  assert.equal((await t.call(s.tok.admin, 'POST', url, { durationMinutes: 60 })).status, 403); // 중앙 관리자도 법인 소속이 아니면 불가
  assert.equal((await t.call(s.tok.usadmin, 'POST', url, { durationMinutes: 60 })).status, 404);
  assert.equal((await t.call(s.tok.krop, 'POST', url, { durationMinutes: 60, deviceName: 'nope' })).status, 400);
  assert.equal((await t.call(s.tok.krop, 'POST', url, { durationMinutes: 60 * 24 * 31 })).status, 400);
  assert.equal((await t.call(s.tok.krop, 'POST', url, { durationMinutes: 60, tagFilter: 'env:dev', deviceName: 'lab-1' })).status, 400);
  const dt = await t.call(s.tok.krop, 'POST', url, { startsAt: T0, durationMinutes: 24 * 60, tagFilter: 'env:dev', reason: '랩 점검' });
  assert.equal(dt.status, 201, JSON.stringify(dt.body));
  assert.equal(dt.body.state, 'active');
  const before = outbox();
  let r = await report([{ name: 'lab-1', state: 'down' }, { name: 'db-1', state: 'up', cpu: 10 }], T0 + 25 * 60000);
  assert.equal(r.eventsOpened, 1);
  assert.equal(r.eventsClosed, 1); // db-1 CPU 복구. lab-1 CPU 초과는 값이 없어 그대로 열려 있다
  const after1 = outbox();
  // 열린 lab-1 down 은 무음 → 대기열에 없다
  const ev = (await t.call(s.tok.krview, 'GET', `${base()}/events`)).body;
  const labDown = ev.find((x) => x.deviceName === 'lab-1' && x.kind === 'down');
  assert.equal(labDown.muted, true);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM notify_outbox WHERE event_id = ?').get(labDown.id).n, 0);
  // db-1 복구는 lab-1 CPU 초과와 같은 사건(같은 데이터센터·10분 안)이라, 사건이 다 닫히기 전에는 따로 알리지 않는다(사건 묶기)
  assert.equal(after1, before);
  // 장비 목록·상세에 무음 표시
  const list = (await t.call(s.tok.krview, 'GET', `${base()}/devices?tags=env:dev`)).body;
  assert.equal(list[0].muted.reason, '랩 점검');
  assert.equal((await t.call(s.tok.krview, 'GET', `${base()}/devices?tags=role:db`)).body[0].muted, null);
  // 조회는 법인 사용자·중앙, 취소는 운영자
  const items = (await t.call(s.tok.cview, 'GET', url)).body;
  assert.equal(items.items.length, 1);
  assert.equal(items.canManage, false);
  assert.equal((await t.call(s.tok.cview, 'DELETE', `${url}/${dt.body.id}`)).status, 403);
  assert.equal((await t.call(s.tok.krop, 'DELETE', `${url}/${dt.body.id}`)).status, 200);
  assert.equal((await t.call(s.tok.krview, 'GET', url)).body.items[0].state, 'ended'); // 진행 중이던 것은 기록을 남기고 끝낸다
  r = await report([{ name: 'lab-1', state: 'up' }], T0 + 27 * 60000);
  // 무음으로 열린 이벤트의 복구도 알리지 않는다
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM notify_outbox WHERE event_id = ?').get(labDown.id).n, 0);
});

test('운영 상태가 점검이면 무음', async () => {
  const d = (await t.call(s.tok.krview, 'GET', `${base()}/devices?q=web-1`)).body[0];
  await t.call(s.tok.krop, 'PATCH', `${base()}/devices/${d.id}`, { status: 'maintenance' });
  const det = (await t.call(s.tok.krview, 'GET', `${base()}/devices/${d.id}`)).body;
  assert.equal(det.muted.reason, '운영 상태가 점검');
  assert.equal(det.monitoring.forMinutes, 10);
});

test('장비 추이의 임계선은 태그 범위 정책을 따른다', async () => {
  const d = (await t.call(s.tok.krview, 'GET', `${base()}/devices?q=db-1`)).body[0];
  assert.equal((await t.call(s.tok.krview, 'GET', `${base()}/devices/${d.id}/metrics?range=1h`)).body.thresholds.cpu, 70);
  assert.equal((await t.call(s.tok.krview, 'GET', `${base()}/metrics?range=1h`)).body.thresholds.cpu, 90);
});

test('성능 임계 — 디스크 지연(ms)·CPU 준비율(%) 이벤트, 값이 없으면 판단하지 않는다', async () => {
  assert.ok(normalizeRules('monitoring', { thresholds: { latency: 0 } }).error);
  assert.ok(normalizeRules('monitoring', { thresholds: { ready: 120 } }).error);
  assert.deepEqual(normalizeRules('monitoring', { thresholds: { latency: 500, ready: 10 } }).rules, { thresholds: { latency: 500, ready: 10 } });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '지연', type: 'monitoring', rules: { tagFilter: 'env:dev', thresholds: { latency: 30, ready: 10 } } });
  const T1 = T0 + 28 * 60000; // lab-1(env:dev)은 지속 시간 정책이 없다
  let r = await report([{ name: 'lab-1', state: 'up', perf: { diskLatencyMs: 45, cpuReadyPct: 3 } }], T1);
  assert.equal(r.eventsOpened, 1); // 지연만(준비율 3% < 10%)
  let ev = (await openEvents()).filter((e) => e.deviceName === 'lab-1' && ['breach:latency', 'breach:ready'].includes(e.kind));
  assert.deepEqual(ev.map((e) => [e.kind, e.threshold]), [['breach:latency', 30]]);
  // 성능 값이 오지 않으면 열린 이벤트를 닫지 않는다
  await report([{ name: 'lab-1', state: 'up' }], T1 + 30000);
  ev = (await openEvents()).filter((e) => e.deviceName === 'lab-1' && e.kind === 'breach:latency');
  assert.equal(ev.length, 1);
  await report([{ name: 'lab-1', state: 'up', perf: { diskLatencyMs: 5 } }], T1 + 60000);
  ev = (await openEvents()).filter((e) => e.deviceName === 'lab-1' && e.kind === 'breach:latency');
  assert.equal(ev.length, 0);
});
