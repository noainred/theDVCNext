// 서비스 점검 시간 — 점검 시간(태그 범위 service:<key>·법인 전체)이 서비스에 걸리는 규칙, 상태 기록 점검 표시, SLO·가용률에서 빼기,
// 서비스 알림 안 열기, 상세·목록 응답, key 바꾸면 따라가기, 권한(조회자 403 · 범위 밖 404).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { maintScope, maintOf, serviceMaintMap } from '../src/service/maint.js';
import { recordStates, alertStates, serviceHistory, maintStripsFor, refreshServiceStates } from '../src/service/history.js';
import { serviceSlos, serviceAvailabilityIn } from '../src/service/slo.js';
import { parseTagFilter } from '../src/tags.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const T0 = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR; // 정시로 떨어뜨려 고정
const dt = (tf, extra = {}) => ({ id: 1, device_id: null, tag_filter: tf, terms: tf ? parseTagFilter(tf).terms : null, ends_at: 100, reason: '', ...extra });

test('maintScope — 서비스 태그 조건이 있고 service:<key> 에 맞는 범위만', () => {
  assert.equal(maintScope(dt(''), 'shop'), 'corp');
  assert.equal(maintScope(dt('service:shop'), 'shop'), 'service');
  assert.equal(maintScope(dt('service:shop'), 'erp'), null);
  assert.equal(maintScope(dt('service:*'), 'erp'), 'service');
  assert.equal(maintScope(dt('service:shop -env:dev'), 'shop'), 'service');
  assert.equal(maintScope(dt('env:prod'), 'shop'), null); // 서비스 조건 없음 — 그 장비만
  assert.equal(maintScope(dt('-env:dev'), 'shop'), null);
  assert.equal(maintScope(dt('-service:erp'), 'shop'), null); // 부정만 — 서비스 점검 아님
  assert.equal(maintScope(dt('service:shop env:prod'), 'shop'), null); // 서비스 태그만으로는 안 맞음
  assert.equal(maintScope(dt('', { device_id: 7 }), 'shop'), null);
  // 여럿이면 가장 늦게 끝나는 것
  const m = maintOf('shop', [dt('service:shop', { id: 1, ends_at: 50, reason: '배포' }), dt('', { id: 2, ends_at: 80, reason: '법인 점검' }), dt('service:erp', { id: 3, ends_at: 99 })]);
  assert.deepEqual(m, { until: 80, reason: '법인 점검', downtimeId: 2, scope: 'corp' });
  assert.equal(maintOf('shop', [dt('service:erp')]), null);
});

test('상태 기록 점검 표시 · SLO·가용률에서 빼기 · 알림 안 열기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok } = s;
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'svc', format: 'generic', url: 'http://127.0.0.1:9/x', kinds: ['service'] });
    const a = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'SHOP', key: 'shop', vmPatterns: ['shop-*'], alertLevel: 'bad', sloTarget: 99, sloDays: 7 })).body.id;
    const at = (m) => T0 + m * MIN;
    const sv = (status) => ({ id: a, key: 'shop', name: 'SHOP', tier: 2, status, insights: status === 'ok' ? [] : [{ level: status, text: '호스트 장애' }] });
    const M = new Map([[a, { until: at(200), scope: 'service' }]]);
    // 5분마다 판정: 0~60 정상 · 65~120 문제(점검 중) · 125 문제(점검 끝 — 같은 '문제' 라도 점검 표시가 다르면 새 구간) · 130~180 정상
    for (let m = 0; m <= 180; m += 5) recordStates(t.db, kr.id, [sv(m <= 60 || m >= 130 ? 'ok' : 'bad')], at(m), m >= 65 && m <= 120 ? M : undefined);
    const segs = t.db.prepare('SELECT status, maint, start_at AS s, end_at AS e FROM service_status_seg WHERE service_id = ? ORDER BY start_at').all(a)
      .map((r) => [r.status, r.maint, (r.s - T0) / MIN, (r.e - T0) / MIN]);
    assert.deepEqual(segs, [['ok', 0, 0, 60], ['bad', 1, 60, 120], ['bad', 0, 120, 125], ['ok', 0, 125, 180]]);

    // SLO — 점검 60분은 가용·불가 어느 쪽에도 넣지 않는다(문제 5분만 셈), coverage 에는 든다
    const slo = serviceSlos(t.db, [{ id: a, slo_target: 99, slo_days: 7 }], at(180)).get(a);
    assert.deepEqual([slo.minutes, slo.badMinutes, slo.maintMinutes], [120, 5, 60]);
    assert.equal(slo.coverage, Math.round((1000 * 180) / (7 * 1440)) / 1000);
    const w = serviceAvailabilityIn(t.db, [a], at(0), at(180)).get(a);
    assert.deepEqual([w.badMinutes, w.maintMinutes, w.availability, w.coverage], [5, 60, Math.round((100000 * 115) / 120) / 1000, 1]);

    // 기록 — 점검 구간 합·바뀐 때에 점검 표시
    const h = serviceHistory(t.db, a, at(180), 1);
    assert.equal(h.ms.maint, 60 * MIN);
    assert.equal(h.ms.bad, 65 * MIN); // 상태별 시간은 점검과 겹쳐 그대로
    assert.deepEqual(h.changes.map((c) => [c.status, c.maint, c.prev, c.prevMaint]), [['ok', false, 'bad', false], ['bad', false, 'bad', true], ['bad', true, 'ok', false], ['ok', false, null, null]]);
    // 띠 — 3시간을 6칸(30분): 점검이 든 칸만 true
    assert.deepEqual(maintStripsFor(t.db, [a], at(180), { hours: 3, slots: 6 }).get(a), [false, false, true, true, true, false]);
    assert.equal(maintStripsFor(t.db, [9999], at(180)).has(9999), false);

    // 알림 — 점검 중이면 열지 않고, 끝난 뒤에도 문제면 그때 연다
    const opened = () => t.db.prepare('SELECT alert_open_at FROM services WHERE id = ?').get(a).alert_open_at;
    assert.equal(alertStates(t.db, kr.id, 'KR', [sv('bad')], at(190), M), 0);
    assert.equal(opened(), null);
    // maint 를 주지 않으면 그 자리에서 점검 시간을 읽는다 — 태그 범위 service:shop
    t.db.prepare("INSERT INTO downtimes (corp_id, tag_filter, starts_at, ends_at, reason, created_at) VALUES (?, 'service:shop', ?, ?, '배포', ?)").run(kr.id, at(190), at(200), Date.now());
    assert.equal(alertStates(t.db, kr.id, 'KR', [sv('bad')], at(195)), 0);
    assert.equal(alertStates(t.db, kr.id, 'KR', [sv('bad')], at(205)), 1);
    assert.equal(opened(), at(205));
  } finally { await t.close(); }
});

test('API — 상세 점검 시간 · 목록 점검 중 · 주기 판정 기록 · key 바꾸면 따라감 · 권한', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok } = s;
    const a = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'SHOP', key: 'shop', vmPatterns: ['shop-*'] })).body.id;
    const b = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', key: 'erp', vmPatterns: ['erp-*'] })).body.id;
    const base = `/api/corps/${kr.id}/downtimes`;
    // 조회자는 점검 시간을 정할 수 없다(기존 점검 시간 규칙 그대로), 다른 법인은 404
    assert.equal((await t.call(tok.krview, 'POST', base, { tagFilter: 'service:shop', durationMinutes: 60 })).status, 403);
    assert.equal((await t.call(tok.usadmin, 'POST', base, { tagFilter: 'service:shop', durationMinutes: 60 })).status, 404);
    const now = (await t.call(tok.krop, 'POST', base, { tagFilter: 'service:shop', durationMinutes: 90, reason: '정기 배포' })).body;
    const later = (await t.call(tok.krop, 'POST', base, { tagFilter: 'service:shop', startsAt: Date.now() + 2 * 86400000, durationMinutes: 60, reason: '다음 배포' })).body;
    await t.call(tok.krop, 'POST', base, { tagFilter: 'env:prod', durationMinutes: 60 }); // 서비스 점검 아님
    await t.call(tok.krop, 'POST', `/api/corps/${kr.id}/downtime-schedules`, { tagFilter: 'service:*', weekdays: [2, 4], startTime: '02:00', durationMinutes: 60, reason: '주간 작업' });

    const d = (await t.call(tok.krview, 'GET', `/api/services/${a}`)).body;
    assert.equal(d.service.maint.scope, 'service');
    assert.equal(d.service.maint.reason, '정기 배포');
    assert.equal(d.service.maint.downtimeId, now.id);
    assert.deepEqual(d.maintenance.items.map((x) => [x.id, x.state, x.own]), [[now.id, 'active', true], [later.id, 'scheduled', true]]);
    assert.equal(d.maintenance.tagFilter, 'service:shop');
    assert.equal(d.maintenance.schedules.length, 1);
    assert.match(d.maintenance.schedules[0].text, /매주 화·목 02:00/);
    const e = (await t.call(tok.krview, 'GET', `/api/services/${b}`)).body;
    assert.equal(e.service.maint, null);
    assert.deepEqual(e.maintenance.items, []); // env:prod 는 서비스 점검 아님
    assert.equal(e.maintenance.schedules.length, 1); // service:* 는 모든 서비스

    const list = (await t.call(tok.krview, 'GET', `/api/services?corpId=${kr.id}`)).body.services;
    assert.equal(list.find((x) => x.id === a).maint.reason, '정기 배포');
    assert.equal(list.find((x) => x.id === b).maint, null);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${a}`)).status, 404);

    // 주기 판정 — 점검 중인 서비스는 구간에 점검 표시
    await refreshServiceStates(t.db, Date.now());
    const mOf = (id) => t.db.prepare('SELECT maint FROM service_status_seg WHERE service_id = ? ORDER BY start_at DESC LIMIT 1').get(id).maint;
    assert.deepEqual([mOf(a), mOf(b)], [1, 0]);
    assert.deepEqual([...serviceMaintMap(t.db, [{ id: a, corp_id: kr.id, key: 'shop' }, { id: b, corp_id: kr.id, key: 'erp' }]).keys()], [a]);

    // key 를 바꾸면 이 서비스용(정확히 service:shop) 점검 시간이 따라간다 — 다른 범위·다른 법인은 그대로
    t.db.prepare("INSERT INTO downtimes (corp_id, tag_filter, starts_at, ends_at, created_at) VALUES (?, 'service:shop', ?, ?, ?)").run(us.id, Date.now(), Date.now() + HOUR, Date.now());
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${a}`, { key: 'webshop' })).status, 200);
    const tf = t.db.prepare('SELECT corp_id, tag_filter FROM downtimes ORDER BY id').all().map((r) => [r.corp_id === kr.id ? 'kr' : 'us', r.tag_filter]);
    assert.deepEqual(tf, [['kr', 'service:webshop'], ['kr', 'service:webshop'], ['kr', 'env:prod'], ['us', 'service:shop']]);
    assert.equal((await t.call(tok.krview, 'GET', `/api/services/${a}`)).body.service.maint.reason, '정기 배포');

    // 취소는 점검 시간 API 그대로 — 진행 중이면 지금 끝냄
    assert.equal((await t.call(tok.krop, 'DELETE', `${base}/${now.id}`)).status, 200);
    const d2 = (await t.call(tok.krview, 'GET', `/api/services/${a}`)).body;
    assert.equal(d2.service.maint, null);
    assert.deepEqual(d2.maintenance.items.map((x) => x.state), ['scheduled', 'ended']);
  } finally { await t.close(); }
});
