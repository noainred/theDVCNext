// 서비스 SLO — 상태 기록으로 가용성(정상·주의 = 가용, 문제 = 불가, 기록 없음 = 빼기)·오류 예산·소진 속도·일별, 입력 검증, 목록·SLO 목록·범위(404).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { serviceSlos, refreshServiceSloStates } from '../src/service/slo.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MIN = 60000;
// 기준 시각은 KST 자정(= UTC 15:00)으로 떨어뜨려 고정 — 일별 칸 경계가 실행 시각에 따라 갈리지 않게.
const AT = Math.floor((Date.now() + 9 * HOUR) / DAY) * DAY - 9 * HOUR;
const kstDay = (ms) => new Date(ms + 9 * HOUR).toISOString().slice(0, 10);

test('serviceSlos — 가용·불가·기록 없음, 예산, 소진 속도, 일별', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    const mk = async (name, extra) => (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name, vmPatterns: [`${name.toLowerCase()}-*`], ...extra })).body.id;
    const a = await mk('ERP', { sloTarget: 99, sloDays: 7 });
    const b = await mk('HR', { sloTarget: 99.5 }); // 기간 기본 30일
    const c = await mk('WIKI', {});
    const d = await mk('MAIL', { sloTarget: 99.9 });
    const ins = t.db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason) VALUES (?, ?, ?, ?, ?, NULL)');
    // a: 7일 기간 중 6일만 기록. 3일 전 문제 60분 → 주의 120분(가용) · 지금 직전 문제 30분. 그 앞 하루는 기록 없음(분모에서 빠진다).
    ins.run(a, kr.id, 'ok', AT - 6 * DAY, AT - 3 * DAY);
    ins.run(a, kr.id, 'bad', AT - 3 * DAY, AT - 3 * DAY + 60 * MIN);
    ins.run(a, kr.id, 'warn', AT - 3 * DAY + 60 * MIN, AT - 3 * DAY + 180 * MIN);
    ins.run(a, kr.id, 'ok', AT - 3 * DAY + 180 * MIN, AT - 30 * MIN);
    ins.run(a, kr.id, 'bad', AT - 30 * MIN, AT);
    // b: 30일 기간 중 2일 기록, 문제 10분(1일 전 — 최근 6시간 밖). 기간 앞에서 시작한 구간은 잘린다.
    ins.run(b, kr.id, 'ok', AT - 40 * DAY, AT - 39 * DAY); // 기간 밖
    ins.run(b, kr.id, 'ok', AT - 2 * DAY, AT - DAY);
    ins.run(b, kr.id, 'bad', AT - DAY, AT - DAY + 10 * MIN);
    ins.run(b, kr.id, 'ok', AT - DAY + 10 * MIN, AT);
    // d: 목표는 있으나 기록 없음
    const rows = t.db.prepare('SELECT id, slo_target, slo_days FROM services ORDER BY id').all();
    const out = serviceSlos(t.db, rows, AT, { daily: true });
    assert.equal(out.has(c), false); // 목표 없음은 빠진다

    const ra = out.get(a);
    assert.equal(ra.days, 7); assert.equal(ra.target, 99);
    assert.equal(ra.minutes, 6 * 1440); assert.equal(ra.badMinutes, 90); assert.equal(ra.allowedMinutes, 86); // 8640 × 1%
    assert.equal(ra.availability, Math.round((100000 * 8550) / 8640) / 1000); // 98.958
    assert.equal(ra.status, 'breached');
    assert.ok(ra.budgetRemaining < 0);
    assert.equal(ra.burn1h, 50); // 최근 1시간 문제 30/60 ÷ 1%
    assert.equal(ra.burn6h, 8.33); // 30/360 ÷ 1%
    assert.equal(ra.coverage, Math.round((1000 * 6) / 7) / 1000);
    assert.equal(ra.daily.length, 7);
    assert.deepEqual(ra.daily[0], { day: kstDay(AT - 7 * DAY), availability: null }); // 기록 없는 날
    assert.equal(ra.daily.find((x) => x.day === kstDay(AT - 3 * DAY)).availability, Math.round((100000 * 1380) / 1440) / 1000); // 주의는 가용
    assert.equal(ra.daily[6].day, kstDay(AT - DAY));
    assert.equal(ra.daily[6].availability, Math.round((100000 * 1410) / 1440) / 1000);

    const rb = out.get(b);
    assert.equal(rb.days, 30); assert.equal(rb.minutes, 2880); assert.equal(rb.badMinutes, 10);
    assert.equal(rb.status, 'ok'); // 99.653 ≥ 99.5, 남은 예산 1 − 10/14.4
    assert.equal(rb.budgetRemaining, Math.round((1 - 10 / 14.4) * 1000) / 1000);
    assert.equal(rb.burn1h, 0);
    assert.equal(rb.coverage, Math.round((1000 * 2) / 30) / 1000);
    assert.equal(rb.daily.length, 30);

    const rd = out.get(d);
    assert.equal(rd.status, 'no_data'); assert.equal(rd.availability, null); assert.equal(rd.minutes, 0); assert.equal(rd.coverage, 0);
  } finally { await t.close(); }
});

test('서비스 SLO API — 입력 검증 · 목록 · SLO 목록 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok } = s;
    const post = (tk, body) => t.call(tk, 'POST', '/api/services', { corpId: kr.id, vmPatterns: ['x-*'], ...body });
    for (const v of [100, 89.9, 99.9999, 'abc', true]) assert.equal((await post(tok.krop, { name: 'BAD', sloTarget: v })).status, 400, String(v));
    assert.equal((await post(tok.krop, { name: 'BAD', sloTarget: 99, sloDays: 10 })).status, 400);
    const a = (await post(tok.krop, { name: 'ERP', sloTarget: '99.95', sloDays: 14 })).body.id;
    const b = (await post(tok.krop, { name: 'HR' })).body.id;
    let row = t.db.prepare('SELECT slo_target, slo_days FROM services WHERE id = ?').get(a);
    assert.deepEqual({ ...row }, { slo_target: 99.95, slo_days: 14 });
    assert.deepEqual({ ...t.db.prepare('SELECT slo_target, slo_days FROM services WHERE id = ?').get(b) }, { slo_target: null, slo_days: 30 });

    // 목록·상세 — 목표가 있으면 slo, 없으면 null. 상세는 일별까지.
    const list = (await t.call(tok.krview, 'GET', '/api/services')).body.services;
    assert.equal(list.find((x) => x.id === a).slo.target, 99.95);
    assert.equal(list.find((x) => x.id === a).slo.status, 'no_data');
    assert.equal(list.find((x) => x.id === b).slo, null);
    const det = (await t.call(tok.krview, 'GET', `/api/services/${a}`)).body.service;
    assert.equal(det.sloTarget, 99.95); assert.equal(det.sloDays, 14); assert.equal(det.slo.daily.length, 15); // 14일 전 그날(일부) ~ 오늘(일부)
    assert.equal((await t.call(tok.krview, 'GET', `/api/services/${b}`)).body.service.slo, null);

    // SLO 목록 — 목표 있는 것만, 범위 안 법인만
    const sl = (await t.call(tok.cview, 'GET', '/api/services/slos')).body.services;
    assert.deepEqual(sl.map((x) => [x.name, x.corpCode, x.target, x.days]), [['ERP', 'KR', 99.95, 14]]);
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/services/slos')).body.services, []);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/slos?corpId=${kr.id}`)).status, 404);

    // 질문 — '서비스 SLO' 는 SLO 주제에서 서비스 것만, 'SLO 어때' 는 장비·서비스 SLO 함께
    const ask = (await t.call(tok.krview, 'POST', '/api/ask', { q: '서비스 SLO' })).body;
    assert.equal(ask.topic, 'slos');
    assert.deepEqual(ask.rows.map((x) => [x.kind, x.sloName, x.href]), [['service', '서비스 ERP', `#/compute/services?svc=${a}`]]);
    assert.equal((await t.call(tok.admin, 'POST', '/api/slos', { name: '전사', target: 99.9, windowDays: 30 })).status, 201);
    const ask2 = (await t.call(tok.krview, 'POST', '/api/ask', { q: 'SLO 어때' })).body;
    assert.ok(ask2.rows.some((x) => x.kind === 'service'));
    assert.equal((await t.call(tok.krview, 'POST', '/api/ask', { q: '문제 있는 서비스' })).body.topic, 'services');

    // PATCH — 보낸 필드만 바꾸고, null 이면 목표 없앰. 조회만 되는 사용자는 403.
    assert.equal((await t.call(tok.krview, 'PATCH', `/api/services/${a}`, { sloTarget: 99 })).status, 403);
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${a}`, { owner: '운영팀' })).status, 200);
    row = t.db.prepare('SELECT slo_target, slo_days FROM services WHERE id = ?').get(a);
    assert.deepEqual({ ...row }, { slo_target: 99.95, slo_days: 14 }); // 그대로
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${a}`, { sloTarget: null })).status, 200);
    assert.equal(t.db.prepare('SELECT slo_target FROM services WHERE id = ?').get(a).slo_target, null);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/services/slos')).body.services, []);
    const au = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'service.update' ORDER BY id DESC LIMIT 1").get();
    assert.match(au.detail, /"sloTarget":null/);
    assert.ok(us); // 다른 법인은 위에서 404 로 확인
  } finally { await t.close(); }
});

test('서비스 SLO 알림 — 바뀔 때만 · 나빠짐 open/회복 close · 목표 바꾸면 처음부터 · 링크는 서비스', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    await t.call(tok.admin, 'PUT', '/api/settings/portal', { baseUrl: 'https://dvc.example.test' });
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'slo', format: 'generic', url: 'http://127.0.0.1:9/x', kinds: ['slo'] });
    const id = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'], sloTarget: 99, sloDays: 7 })).body.id;
    const outbox = () => t.db.prepare('SELECT phase, payload FROM notify_outbox WHERE event_id IS NULL ORDER BY id').all().map((r) => ({ phase: r.phase, ...JSON.parse(r.payload) }));
    const now = Date.now();
    assert.deepEqual(refreshServiceSloStates(t.db, now), { evaluated: 1, notified: 0 }); // 기록 없음 = 자료 없음
    assert.equal(t.db.prepare('SELECT slo_status FROM services WHERE id = ?').get(id).slo_status, 'no_data');
    const ins = t.db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason) VALUES (?, ?, ?, ?, ?, NULL)');
    ins.run(id, kr.id, 'ok', now - 2 * DAY, now - 3 * HOUR);
    ins.run(id, kr.id, 'bad', now - 3 * HOUR, now); // 3시간 문제 / 48시간 → 93.75%
    assert.equal(refreshServiceSloStates(t.db, now).notified, 1);
    let o = outbox();
    assert.equal(o.length, 1); assert.equal(o[0].phase, 'slo_open');
    assert.match(o[0].text, /^\[SLO 목표 미달\] KR 서비스 ERP — 가용성 93\.75% \(목표 99% \/ 7일\)/);
    assert.equal(o[0].slo.serviceId, id); assert.equal(o[0].slo.id, null);
    assert.equal(o[0].link, `https://dvc.example.test/#/compute/services?svc=${id}`);
    assert.equal(refreshServiceSloStates(t.db, now).notified, 0); // 그대로면 다시 안 보냄

    // 8일 뒤 — 기간(7일) 안이 모두 정상이면 회복 알림
    ins.run(id, kr.id, 'ok', now, now + 8 * DAY);
    assert.equal(refreshServiceSloStates(t.db, now + 8 * DAY).notified, 1);
    o = outbox();
    assert.equal(o[1].phase, 'slo_close'); assert.match(o[1].text, /^\[SLO 회복\] KR 서비스 ERP/);

    // 목표를 바꾸면 상태를 비우고 다음 판정을 처음으로 — 정상이면 조용히
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${id}`, { sloTarget: 90 })).status, 200);
    assert.equal(t.db.prepare('SELECT slo_status FROM services WHERE id = ?').get(id).slo_status, null);
    assert.equal(refreshServiceSloStates(t.db, now + 8 * DAY).notified, 0);
    assert.equal(t.db.prepare('SELECT slo_status FROM services WHERE id = ?').get(id).slo_status, 'ok');
    // 목표 없앰 → 대상에서 빠짐(회복 알림 없음)
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${id}`, { sloTarget: null })).status, 200);
    assert.deepEqual(refreshServiceSloStates(t.db, now + 8 * DAY), { evaluated: 0, notified: 0 });
    assert.equal(outbox().length, 2);
  } finally { await t.close(); }
});

test('주간 리포트 — 서비스 가용률(이번 주·지난주·문제 시간·목표 미달)·하이라이트', async () => {
  const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    const a = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'], sloTarget: 99.9 })).body.id;
    const b = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'] })).body.id;
    const c = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'WIKI', vmPatterns: ['wiki-*'] })).body.id;
    // 지난주 한 주를 통째로 본다(진행 중인 주는 지금까지만 세므로)
    const start = weekStart(Date.now()) - 7 * DAY;
    const ins = t.db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason) VALUES (?, ?, ?, ?, ?, NULL)');
    ins.run(a, kr.id, 'ok', start, start + 3 * DAY);
    ins.run(a, kr.id, 'bad', start + 3 * DAY, start + 3 * DAY + 60 * MIN); // 60분 문제 → 99.405%
    ins.run(a, kr.id, 'ok', start + 3 * DAY + 60 * MIN, start + 7 * DAY);
    ins.run(b, kr.id, 'warn', start, start + 7 * DAY); // 주의는 가용
    ins.run(b, kr.id, 'ok', start - 7 * DAY, start - 6 * DAY); // 그 전 주(지난주 칸)
    const r = buildWeekly(t.db, [{ id: kr.id, code: 'KR', name: '한국' }], start, Date.now()).corporations[0];
    assert.equal(r.services.count, 3); assert.equal(r.services.belowTarget, 1); assert.equal(r.services.withProblem, 1);
    const rows = r.services.rows;
    assert.deepEqual(rows.map((x) => x.name), ['ERP', 'HR', 'WIKI']); // 문제 시간 긴 순 → 가용률 → 기록 없음은 뒤
    assert.equal(rows[0].availability, Math.round((100000 * (7 * 1440 - 60)) / (7 * 1440)) / 1000);
    assert.equal(rows[0].badMinutes, 60); assert.equal(rows[0].below, true); assert.equal(rows[0].coverage, 1);
    assert.equal(rows[1].availability, 100); assert.equal(rows[1].prevAvailability, 100); assert.equal(rows[1].below, false);
    assert.equal(rows[2].availability, null); assert.equal(rows[2].id, c);
    assert.ok(r.highlights.some((h) => h.tone === 'bad' && /서비스 가용률 목표 미달: ERP 99\.405%\(목표 99\.9%\)/.test(h.text)));
    // API — 합계
    const api = (await t.call(tok.krview, 'GET', `/api/reports/weekly?week=${new Date(start + 9 * HOUR).toISOString().slice(0, 10)}`)).body;
    assert.equal(api.totals.servicesBelowTarget, 1); assert.equal(api.totals.servicesWithProblem, 1);
  } finally { await t.close(); }
});
