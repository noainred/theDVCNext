// vCenter 어플라이언스 상태 — 엣지 REST 읽기(세션·캐시·권한 없음·401 은 다시 안 함), 중앙 정제·판정·이벤트(vCenter 장비만)·가상화 화면.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seed } from './_helpers.js';
import { ApplianceClient, readAppliance, _resetApplianceCache, backupJobsOf } from '../../edge/appliance.js';
import { sanitizeAppliance, applianceCondition, applianceDetail, applianceChecks } from '../src/appliance/appliance.js';

const DAY = 86400000;

/** 가짜 vCenter REST — routes: { 'METHOD path': [status, body] } */
async function mockRest(routes) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ m: req.method, p: req.url, auth: req.headers.authorization || null, sid: req.headers['vmware-api-session-id'] || null });
    const r = routes[`${req.method} ${req.url}`] || [404, { error_type: 'NOT_FOUND' }];
    res.writeHead(r[0], { 'content-type': 'application/json' });
    res.end(r[1] === undefined ? '' : JSON.stringify(r[1]));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen, close: () => new Promise((ok) => srv.close(ok)) };
}
const health = (over = {}) => Object.fromEntries(['system', 'storage', 'mem', 'load', 'swap', 'database-storage', 'applmgmt', 'software-packages']
  .map((k) => [`GET /api/appliance/health/${k}`, [200, over[k] || 'green']]));

test('엣지 — 세션 → 상태·백업 → 세션 지움, 10분 캐시, 권한 없는 항목은 denied', async () => {
  _resetApplianceCache();
  const m = await mockRest({
    'POST /api/session': [201, 'tok-abcdef123456'], 'DELETE /api/session': [204],
    ...health({ storage: 'orange', 'software-packages': 'purple' }),
    'GET /api/appliance/recovery/backup/schedules': [200, { default: { enable: true }, old: { enable: false } }],
    'GET /api/appliance/recovery/backup/job/details': [403, { error_type: 'UNAUTHORIZED' }],
  });
  try {
    const now = Date.now();
    const c = new ApplianceClient({ url: m.url, username: 'ro@vsphere.local', password: 'pw' });
    const a = await readAppliance(c, m.url, now);
    assert.equal(a.error, null);
    assert.deepEqual([a.health.system, a.health.storage, a.health.softwarePackages], ['green', 'orange', null]); // 모르는 색은 null
    assert.deepEqual(a.backup, { schedules: 1, last: null, lastSuccessAt: null });
    assert.deepEqual(a.denied, ['backupJobs']);
    // 로그인은 Basic, 나머지는 세션 헤더, 마지막에 세션 지움
    assert.equal(m.seen[0].m, 'POST'); assert.match(m.seen[0].auth, /^Basic /);
    assert.ok(m.seen.slice(1).every((x) => x.auth === null && x.sid === 'tok-abcdef123456'));
    assert.equal(m.seen.at(-1).m, 'DELETE');
    const n = m.seen.length;
    assert.equal(await readAppliance(new ApplianceClient({ url: m.url, username: 'ro', password: 'pw' }), m.url, now + 60000), a); // 캐시
    assert.equal(m.seen.length, n);
  } finally { await m.close(); }
});

test('엣지 — 로그인 401 은 24시간, /api 없음(404)은 6시간 다시 부르지 않는다', async () => {
  _resetApplianceCache();
  const m = await mockRest({ 'POST /api/session': [401, { error_type: 'UNAUTHENTICATED' }] });
  try {
    const now = Date.now();
    const a = await readAppliance(new ApplianceClient({ url: m.url, username: 'x', password: 'y' }), m.url, now);
    assert.match(a.error, /401/); assert.equal(a.health, null);
    await readAppliance(new ApplianceClient({ url: m.url, username: 'x', password: 'y' }), m.url, now + 23 * 3600000);
    assert.equal(m.seen.length, 1); // 다시 로그인하지 않음(계정 잠금 방지)
  } finally { await m.close(); }
  _resetApplianceCache();
  const m2 = await mockRest({});
  try {
    const a = await readAppliance(new ApplianceClient({ url: m2.url, username: 'x', password: 'y' }), m2.url, Date.now());
    assert.match(a.error, /7\.0U2 이전/);
  } finally { await m2.close(); }
});

test('엣지 — 백업 작업: 가장 늦은 작업이 마지막, 성공은 따로', () => {
  const r = backupJobsOf({
    a: { status: 'SUCCEEDED', type: 'SCHEDULED', start_time: '2026-12-15T01:00:00Z', end_time: '2026-12-15T01:10:00Z' },
    b: { status: 'FAILED', type: 'SCHEDULED', start_time: '2026-12-17T01:00:00Z', end_time: '2026-12-17T01:02:00Z' },
    c: { status: 'WEIRD', start_time: 'x' }, d: null,
  });
  assert.deepEqual([r.last.status, r.last.endAt, r.lastSuccessAt], ['FAILED', Date.parse('2026-12-17T01:02:00Z'), Date.parse('2026-12-15T01:10:00Z')]);
  assert.deepEqual(backupJobsOf([]), { last: null, lastSuccessAt: null });
});

test('중앙 — 정제·이벤트 조건·볼 것', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  assert.equal(sanitizeAppliance('x'), null);
  const a = sanitizeAppliance({
    readAt: now + 3600000, health: { system: 'orange', storage: 'red', mem: 'orange', load: 'blue', constructor: 'red', softwarePackages: 'orange' },
    backup: { schedules: 2, last: { status: 'FAILED', type: 'SCHEDULED', startAt: now - DAY, endAt: now - DAY + 60000 }, lastSuccessAt: now - 9 * DAY },
    denied: ['backupJobs', 'evil', 'backupJobs'], error: 'x\u0007y', extra: 1,
  }, now);
  assert.equal(a.readAt, now); // 미래 시각은 받은 시각으로
  assert.deepEqual([a.health.load, a.health.swap, Object.hasOwn(a.health, 'constructor'), a.extra], [null, null, false, undefined]);
  assert.deepEqual(a.denied, ['backupJobs']);
  assert.equal(a.error, 'x y');
  const bad = applianceCondition(a);
  assert.deepEqual(bad, [{ key: 'storage', color: 'red' }, { key: 'mem', color: 'orange' }]);
  assert.equal(applianceDetail(bad), 'vCenter 어플라이언스: 저장소 빨강 · 메모리 주황');
  // 시스템 전체 주황(업데이트만으로도 됨)은 이벤트 아님, 빨강이면 이벤트. 상태를 못 읽었으면 판단 안 함.
  assert.deepEqual(applianceCondition({ health: { system: 'orange', storage: 'green' } }), []);
  assert.deepEqual(applianceCondition({ health: { system: 'red' } }), [{ key: 'system', color: 'red' }]);
  assert.equal(applianceCondition({ health: null, error: '/api 없음' }), null);
  assert.equal(applianceCondition(null), null);
  const checks = applianceChecks(a, now);
  assert.deepEqual(checks.map((c) => [c.level, c.kind]), [['bad', 'appliance'], ['warn', 'backup']]);
  assert.match(checks[1].text, /실패했습니다\(0일 전\) — 마지막 성공 9일 전/);
  const stale = applianceChecks({ health: { system: 'green' }, backup: { schedules: 1, last: { status: 'SUCCEEDED' }, lastSuccessAt: now - 8 * DAY } }, now);
  assert.deepEqual(stale.map((c) => c.level), ['warn']);
  assert.deepEqual(applianceChecks({ health: { system: 'green', mem: 'yellow' }, backup: { schedules: 0, last: null, lastSuccessAt: null } }, now).map((c) => [c.level, c.kind]), [['info', 'appliance'], ['info', 'backup']]);
});

test('보고 → 이벤트(vCenter 장비만)·가상화 화면·vCenter 목록 색', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: 'esx-a' });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) }).then((r) => r.json());
    const open = () => t.db.prepare("SELECT * FROM events WHERE kind = 'appliance' AND ended_at IS NULL").all();
    const app = (h, backup = null) => ({ readAt: Date.now(), health: { system: 'green', storage: 'green', mem: 'green', load: 'green', swap: 'green', databaseStorage: 'green', applmgmt: 'green', softwarePackages: 'green', ...h }, backup, denied: [], error: null });

    await report([{ name: 'kr-vc-01', state: 'up', appliance: app({ storage: 'red', system: 'red' }, { schedules: 0, last: null, lastSuccessAt: null }) },
      { name: 'esx-a', state: 'up', appliance: app({ mem: 'red' }) }]);
    let ev = open();
    assert.equal(ev.length, 1); assert.equal(ev[0].device_id, vc); // ESXi 장비에 실려 온 상태는 버린다
    assert.deepEqual([ev[0].value, ev[0].detail], [1, 'vCenter 어플라이언스: 저장소 빨강']);
    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.equal(v.appliance.tone, 'bad');
    assert.deepEqual(v.appliance.health.find((x) => x.key === 'storage'), { key: 'storage', label: '저장소', color: 'red' });
    assert.ok(v.checks.some((c) => c.kind === 'appliance' && c.level === 'bad'));
    assert.ok(v.checks.some((c) => c.kind === 'backup' && c.level === 'info'));
    const list = (await t.call(tok.krview, 'GET', '/api/compute/vcenters')).body;
    assert.equal((list.vcenters || list).find((x) => x.id === vc).appliance, 'bad');
    // 요약 수(일정 없음은 참고라 백업 수에 안 셈) · 질문
    const sum = (await t.call(tok.krview, 'GET', '/api/compute/summary')).body;
    assert.deepEqual([sum.vcApplianceIssues, sum.vcBackupIssues], [1, 0]);
    let a = (await t.call(tok.krview, 'POST', '/api/ask', { q: 'vCenter 백업' })).body;
    assert.deepEqual([a.topic, a.total, a.apKnown, a.rows[0].level, a.rows[0].issues[0].kind], ['appliance', 1, 1, 'info', 'backup']);
    a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '백업 실패한 vCenter 몇 곳?' })).body;
    assert.deepEqual([a.topic, a.total], ['appliance', 0]);
    a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '어플라이언스 문제 있는 vCenter' })).body;
    assert.deepEqual([a.total, a.rows[0].level, a.rows[0].corpCode], [1, 'bad', 'KR']);
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/ask', { q: 'vCenter 백업' })).body.total, 0); // 다른 법인 것은 안 보임
    // 값이 늘면 최신값, 못 읽은 보고(오류)는 판단하지 않음, 모두 정상이면 닫힘
    await report([{ name: 'kr-vc-01', state: 'up', appliance: app({ storage: 'red', mem: 'orange' }) }]);
    assert.equal(open()[0].value, 2);
    await report([{ name: 'kr-vc-01', state: 'up', appliance: { readAt: Date.now(), health: null, error: '세션 로그인 거부(401)' } }]);
    assert.equal(open().length, 1);
    await report([{ name: 'kr-vc-01', state: 'up', appliance: app({ system: 'orange', softwarePackages: 'orange' }) }]);
    assert.equal(open().length, 0);
    // 다른 법인 사용자는 이 vCenter 를 못 본다
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/vcenters/${vc}`)).status, 404);
  } finally { await t.close(); }
});
