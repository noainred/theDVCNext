// 서비스 상태 기록 — 같은 상태는 끝만 늘림 · 바뀌면 앞 판정에서 새 구간 · 빈 틈(GAP)은 기록 없음 · 띠 칸은 가장 나쁜 상태 · 보관 · 범위(404).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { recordStates, stripsFor, serviceHistory, pruneServiceHistory, refreshServiceStates, reasonOf, alertStates, STEP_MS, KEEP_DAYS } from '../src/service/history.js';
import { buildServicePayload } from '../src/notify/notify.js';

const HOUR = 3600000;
// 기준 시각은 정시로 떨어뜨려 고정(실제 시각 의존 없음)
const T0 = Math.floor(Date.now() / HOUR) * HOUR - 48 * HOUR;
const svc = (id, status, text = '') => ({ id, status, insights: text ? [{ level: status === 'ok' ? 'info' : status, text }] : [] });

test('구간 적기 · 띠 · 기록', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    const a = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).body.id;
    const b = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'] })).body.id;
    const segs = (id) => t.db.prepare('SELECT status, start_at - ? AS s, end_at - ? AS e, reason FROM service_status_seg WHERE service_id = ? ORDER BY start_at').all(T0, T0, id).map((x) => ({ ...x }));
    const at = (m) => T0 + m * 60000;
    // a: ok 0~10분 → warn 15분(앞 판정 10분에서 시작) → 같은 warn 20분 → (판정 없음 20~40분) → ok 40분(빈 틈 뒤라 40분에 시작)
    recordStates(t.db, kr.id, [svc(a, 'ok'), svc(b, 'ok')], at(0));
    recordStates(t.db, kr.id, [svc(a, 'ok'), svc(b, 'bad', '호스트 esx-a 장애')], at(5));
    recordStates(t.db, kr.id, [svc(a, 'ok'), svc(b, 'bad', '다른 사유')], at(10));
    recordStates(t.db, kr.id, [svc(a, 'warn', '데이터스토어 92%')], at(15));
    recordStates(t.db, kr.id, [svc(a, 'warn', '데이터스토어 93%')], at(20));
    recordStates(t.db, kr.id, [svc(a, 'warn')], at(20)); // 같은 시각 두 번 — 건너뜀
    recordStates(t.db, kr.id, [svc(a, 'warn')], at(10)); // 시계가 되돌아감 — 건너뜀
    recordStates(t.db, kr.id, [svc(a, 'ok', '참고만')], at(40));
    const m = 60000;
    assert.deepEqual(segs(a), [
      { status: 'ok', s: 0, e: 10 * m, reason: null },
      { status: 'warn', s: 10 * m, e: 20 * m, reason: '데이터스토어 92%' }, // 사유는 구간 시작 때 것
      { status: 'ok', s: 40 * m, e: 40 * m, reason: null }, // 참고는 사유 아님
    ]);
    assert.deepEqual(segs(b).map((x) => [x.status, x.s / m, x.e / m]), [['ok', 0, 0], ['bad', 0, 10]]);

    // 띠 — 1시간을 6칸(10분): 칸마다 가장 나쁜 상태, 기록 없는 칸은 null
    const strip = stripsFor(t.db, [a, b, 9999], at(60), { hours: 1, slots: 6 });
    assert.deepEqual(strip.get(a), ['ok', 'warn', 'warn', null, 'ok', null]);
    assert.deepEqual(strip.get(b), ['bad', 'bad', null, null, null, null]);
    assert.deepEqual(strip.get(9999), [null, null, null, null, null, null]);

    // 기록 — 하루: 상태별 시간, 기록 없음 = 나머지, 바뀐 때 최근 먼저(빈 틈 뒤는 prev null)
    const h = serviceHistory(t.db, a, at(60), 1);
    assert.deepEqual([h.ms.ok, h.ms.warn, h.ms.bad], [10 * m, 10 * m, 0]);
    assert.equal(h.ms.none, 86400000 - 20 * m);
    assert.deepEqual(h.changes.map((c) => [c.status, c.prev, (c.at - T0) / m]), [['ok', null, 40], ['warn', 'ok', 10], ['ok', null, 0]]);
    assert.equal(h.firstAt, T0);
    // 기간 앞에서 시작한 구간은 잘리고 '바뀐 때' 에 넣지 않는다
    const h2 = serviceHistory(t.db, a, at(12) + 86400000 - 1, 1);
    assert.deepEqual(h2.changes.map((c) => c.status), ['ok']);
    assert.equal(h2.segments[0].status, 'warn');

    // API — 범위 밖 404, 조회자 OK, days 는 1·7·30 만(그 밖은 7)
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${a}/history`)).status, 404);
    const r = await t.call(tok.krview, 'GET', `/api/services/${a}/history?days=30`);
    assert.equal(r.status, 200); assert.equal(r.body.days, 30);
    assert.equal((await t.call(tok.krview, 'GET', `/api/services/${a}/history?days=2`)).body.days, 7);
    // 목록에 띠(48칸)
    const list = (await t.call(tok.krview, 'GET', '/api/services')).body.services;
    assert.ok(list.every((x) => Array.isArray(x.strip) && x.strip.length === 48));

    // 보관 — KEEP_DAYS 지난 구간 지움 · 서비스를 지우면 구간도
    assert.equal(pruneServiceHistory(t.db, at(20) + KEEP_DAYS * 86400000 + 1), 4); // 끝이 20분 이하인 a 두 구간 + b 두 구간
    assert.equal((await t.call(tok.krop, 'DELETE', `/api/services/${a}`)).status, 200);
    assert.equal(segs(a).length, 0);
  } finally { await t.close(); }
});

test('판정 돌리기 — 실제 판정(buildServices)으로 적고 재진입하지 않음', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    const id = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).body.id;
    const [r1, r2] = await Promise.all([refreshServiceStates(t.db, T0), refreshServiceStates(t.db, T0)]);
    assert.deepEqual([r1.corps, r2.skipped], [1, true]);
    await refreshServiceStates(t.db, T0 + STEP_MS);
    const rows = t.db.prepare('SELECT status, start_at, end_at FROM service_status_seg WHERE service_id = ?').all(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].end_at - rows[0].start_at, STEP_MS);
    // 구성원이 없는 서비스는 '참고' 만 — 정상이고 사유 없음
    assert.equal(rows[0].status, 'ok');
    assert.equal(reasonOf({ status: 'warn', insights: [{ level: 'info', text: 'x' }, { level: 'warn', text: 'y'.repeat(300) }] }).length, 200);
  } finally { await t.close(); }
});

test('서비스 알림 — 기준에 닿으면 한 번 열고 내려오면 닫음 · 기준 바꾸면 조용히 닫음 · 법인 전체 점검 시간엔 열지 않음', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'svc', format: 'generic', url: 'http://127.0.0.1:9/x', kinds: ['service'] });
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'down', format: 'generic', url: 'http://127.0.0.1:9/y', kinds: ['down'] });
    assert.equal((await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'X', vmPatterns: ['x-*'], alertLevel: 'loud' })).status, 400);
    const a = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', tier: 1, vmPatterns: ['erp-*'], alertLevel: 'bad' })).body.id;
    const b = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'], alertLevel: 'warn' })).body.id;
    const c = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'OFF', vmPatterns: ['off-*'] })).body.id;
    const sv = (id, status, text) => ({ id, key: 'k', name: { [a]: 'ERP', [b]: 'HR', [c]: 'OFF' }[id], tier: id === a ? 1 : 2, status, insights: text ? [{ level: status, text }] : [] });
    const out = () => t.db.prepare("SELECT o.phase, o.payload, c.name FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id WHERE o.event_id IS NULL ORDER BY o.id").all().map((r) => [r.name, r.phase, JSON.parse(r.payload).text]);
    const run = (list, m) => alertStates(t.db, kr.id, 'KR', list, T0 + m * 60000);
    // 5분: ERP 주의(기준 문제 → 안 염), HR 주의(기준 주의 → 염), OFF 문제(끔)
    assert.equal(run([sv(a, 'warn', '디스크'), sv(b, 'warn', '쏠림'), sv(c, 'bad', 'x')], 5), 1);
    // 10분: ERP 문제 → 염, HR 문제(이미 열림 → 그대로)
    assert.equal(run([sv(a, 'bad', '호스트 장애'), sv(b, 'bad', 'y'), sv(c, 'bad', 'x')], 10), 1);
    // 40분: ERP 정상 → 닫음(30분), HR 그대로
    assert.equal(run([sv(a, 'ok'), sv(b, 'bad', 'y'), sv(c, 'ok')], 40), 1);
    assert.deepEqual(out(), [
      ['svc', 'open', '[서비스 주의] KR HR — 쏠림'],
      ['svc', 'open', '[서비스 문제] KR ERP(핵심) — 호스트 장애'],
      ['svc', 'close', '[서비스 복구] KR ERP — 지금 정상 · 30분 동안 알림 기준 넘음'],
    ]);
    // HR 기준을 끄면 조용히 닫힘(복구 알림 없음), 다시 켜면 다음 판정에서 새로 염
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${b}`, { alertLevel: 'off' })).status, 200);
    assert.equal(run([sv(b, 'bad', 'y')], 45), 0);
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${b}`, { alertLevel: 'bad' })).status, 200);
    // 법인 전체 점검 시간 — 열지 않음, 끝나고도 문제면 그때 염
    t.db.prepare("INSERT INTO downtimes (corp_id, starts_at, ends_at, reason, created_at) VALUES (?, ?, ?, '패치', ?)").run(kr.id, T0 + 49 * 60000, T0 + 56 * 60000, Date.now());
    assert.equal(run([sv(b, 'bad', 'y')], 50), 0);
    assert.equal(run([sv(b, 'bad', 'y')], 60), 1);
    assert.equal(out().length, 4);
    // 상세·목록에 기준이 보임
    const d = (await t.call(tok.krview, 'GET', `/api/services/${b}`)).body.service;
    assert.deepEqual([d.alertLevel, typeof d.alertOpen], ['bad', 'number']);
    // json 형식
    const p = buildServicePayload('generic', 'open', { id: 1, key: 'erp', name: 'ERP', corpCode: 'KR', tier: 1, status: 'bad', reason: 'r' });
    assert.deepEqual([p.phase, p.service.status, p.service.reason], ['service_open', 'bad', 'r']);
  } finally { await t.close(); }
});
