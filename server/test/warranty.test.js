// 벤더 보증 자동 조회 — 기본 꺼짐(아무것도 보내지 않음) · 설정은 중앙 관리자만 · 비밀은 응답·저장 평문에 없음 ·
// 보내는 것은 시리얼뿐 · 벤더별 응답 해석 · 법인이 적은 날짜가 우선 · 인증 실패 시 그 벤더 멈춤.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { runWarrantyLookups, PARSERS, vendorOf } from '../src/warranty/warranty.js';
import { lifecycleSummary } from '../src/calendar/calendar.js';

function fakeFetch(log, { dellStatus = 200 } = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    log.push({ url: u, init });
    const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (u.includes('/token')) return dellStatus !== 200 && u.includes('dell') ? json(dellStatus, {}) : json(200, { access_token: 'tok-1' });
    if (u.includes('asset-entitlements')) {
      const tags = new URL(u).searchParams.get('servicetags').split(',');
      return json(200, tags.map((t) => (t === 'DELL1'
        ? { serviceTag: 'DELL1', invalid: false, entitlements: [{ endDate: '2027-01-31T23:59:59Z', serviceLevelDescription: 'Basic' }, { endDate: '2028-05-01T00:00:00Z', serviceLevelDescription: 'ProSupport' }] }
        : { serviceTag: t, invalid: true, entitlements: [] })));
    }
    if (u.includes('lenovo')) return json(200, [{ Serial: 'LNV1', Warranty: [{ Start: '2024-01-01', End: '2027-03-03T00:00:00', Name: 'Base' }] }]);
    if (u.includes('sn2info')) return json(200, { serial_numbers: [{ sr_no: 'FOC1', warranty_end_date: '2025-01-01', covered_product_line_end_date: '2027-09-30', service_contract_number: '123' }] });
    return json(404, {});
  };
}

test('벤더 보증 자동 조회', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, extra) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, ...extra })).body;
    const d1 = await mk('kr-dell-1', { vendor: 'Dell', serial: 'dell1' });
    const d2 = await mk('kr-dell-2', { vendor: 'Dell Inc.', serial: 'DELL2' });
    const d3 = await mk('kr-dell-manual', { vendor: 'Dell', serial: 'DELL1', warrantyUntil: '2026-12-25' });
    const l1 = await mk('kr-lenovo', { vendor: 'Lenovo', serial: 'LNV1' });
    const c1 = await mk('kr-sw', { vendor: 'Cisco', serial: 'FOC1' });
    await mk('kr-hpe', { vendor: 'HPE', serial: 'HPE1' });
    await mk('kr-noserial', { vendor: 'Dell', serial: '' });

    // 기본 꺼짐 — 아무것도 보내지 않는다
    const log = [];
    assert.deepEqual(await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log) }), { skipped: 'disabled' });
    assert.equal(log.length, 0);
    const g0 = (await t.call(s.tok.cview, 'GET', '/api/settings/warranty')).body;
    assert.equal(g0.enabled, false);
    assert.equal(g0.vendors.dell.apiUrl, 'https://apigtwb2c.us.dell.com/PROD/sbil/eapi/v5/asset-entitlements');

    // 권한 — 중앙 관리자만 바꾼다
    const body = {
      enabled: true, intervalDays: 7,
      vendors: { dell: { enabled: true, clientId: 'dell-id', clientSecret: 'dell-SECRET-xyz' }, lenovo: { enabled: true, clientId: 'lenovo-KEY-abc' }, cisco: { enabled: true, clientId: 'cid', clientSecret: 'cisco-SECRET-q' } },
    };
    assert.equal((await t.call(s.tok.cview, 'PUT', '/api/settings/warranty', body)).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'PUT', '/api/settings/warranty', body)).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/settings/warranty')).status, 403);
    assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/warranty', { ...body, vendors: { dell: { enabled: true, apiUrl: 'http://evil.example/x' } } })).status, 400);
    const saved = await t.call(s.tok.admin, 'PUT', '/api/settings/warranty', body);
    assert.equal(saved.status, 200);
    const txt = JSON.stringify(saved.body) + t.db.prepare("SELECT value FROM settings WHERE key = 'warranty'").get().value
      + JSON.stringify(t.db.prepare("SELECT detail FROM audit_log WHERE action = 'settings.warranty'").all());
    for (const secret of ['dell-SECRET-xyz', 'lenovo-KEY-abc', 'cisco-SECRET-q', 'dell-id']) assert.ok(!txt.includes(secret), secret);
    assert.deepEqual(saved.body.vendors.dell.has, { clientId: true, clientSecret: true });
    // 비밀 없이 다시 저장해도 기존 비밀을 둔다
    assert.deepEqual((await t.call(s.tok.admin, 'PUT', '/api/settings/warranty', { enabled: true, vendors: { dell: { enabled: true }, lenovo: { enabled: true }, cisco: { enabled: true } } })).body.vendors.dell.has, { clientId: true, clientSecret: true });

    // 조회 — 보내는 것은 시리얼뿐
    const r = await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log) });
    assert.equal(r.checked, 5); // dell 3(한 묶음) + lenovo 1 + cisco 1 — HPE·시리얼 없음 제외
    const sent = JSON.stringify(log.map((x) => [x.url, x.init.body ? String(x.init.body) : '']));
    for (const leak of ['kr-dell-1', 'kr-lenovo', 'KR', 'ICN1']) assert.ok(!sent.includes(leak), leak);
    assert.equal(log.filter((x) => x.url.includes('asset-entitlements')).length, 1);
    const tokenReq = log.find((x) => x.url.includes('dell.com/auth'));
    assert.match(String(tokenReq.init.body), /grant_type=client_credentials/);
    assert.equal(log.find((x) => x.url.includes('lenovo')).init.headers.ClientID, 'lenovo-KEY-abc');

    const w = (id) => t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${id}`).then((x) => x.body.warrantyLookup);
    assert.deepEqual([(await w(d1.id)).endDate, (await w(d1.id)).serviceLevel, (await w(d1.id)).status], ['2028-05-01', 'ProSupport', 'ok']);
    assert.equal((await w(d2.id)).status, 'notfound');
    assert.equal((await w(l1.id)).endDate, '2027-03-03');
    assert.equal((await w(c1.id)).endDate, '2027-09-30');
    // 법인이 적은 날짜가 우선(조회값은 따로 보인다)
    const man = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${d3.id}`)).body;
    assert.equal(man.warrantyUntil, '2026-12-25');
    assert.equal(man.warrantyLookup.endDate, '2028-05-01');
    // 수명 주기 요약은 조회값을 쓴다 — 날짜를 아는 장비: d1·l1·c1(조회)·d3(직접)
    const at = Date.parse('2026-12-18T00:00:00Z');
    const sum = lifecycleSummary(t.db, s.kr.id, at);
    assert.equal(sum.warrantySoon, 2); // d3 2026-12-25 · lenovo 2027-03-03
    assert.equal(sum.warrantyUnknown, 3); // d2(못 찾음) · hpe · 시리얼 없음

    // 주기 안이면 다시 보내지 않는다
    const before = log.length;
    assert.equal((await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log) })).checked, 0);
    assert.equal(log.length, before);
    // 시리얼이 바뀌면 다시 조회
    await t.call(s.tok.kradmin, 'PATCH', `/api/corps/${s.kr.id}/devices/${d2.id}`, { serial: 'DELL1' });
    assert.equal((await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log) })).checked, 1);

    // 인증 실패 — 그 벤더를 멈추고, 설정을 다시 저장하면 풀린다
    const r2 = await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log, { dellStatus: 401 }), force: true });
    assert.match(r2.vendors.dell.error, /인증 실패/);
    const g1 = (await t.call(s.tok.admin, 'GET', '/api/settings/warranty')).body;
    assert.ok(g1.vendors.dell.authFailed);
    const n = log.length;
    const r3 = await runWarrantyLookups(t.db, { fetchImpl: fakeFetch(log), force: true });
    assert.equal(r3.vendors.dell, undefined);
    assert.ok(!log.slice(n).some((x) => x.url.includes('dell.com')));
    await t.call(s.tok.admin, 'PUT', '/api/settings/warranty', { enabled: true, vendors: { dell: { enabled: true }, lenovo: { enabled: true }, cisco: { enabled: true } } });
    assert.equal((await t.call(s.tok.admin, 'GET', '/api/settings/warranty')).body.vendors.dell.authFailed, null);

    // 실행 API — 중앙 관리자만, 꺼져 있으면 400
    assert.equal((await t.call(s.tok.cview, 'POST', '/api/settings/warranty/run', {})).status, 403);
    await t.call(s.tok.admin, 'PUT', '/api/settings/warranty', { enabled: false });
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/settings/warranty/run', {})).status, 400);
  } finally { await t.close(); }
});

test('벤더 판별과 응답 해석', () => {
  assert.equal(vendorOf('Dell Inc.'), 'dell');
  assert.equal(vendorOf('', 'PowerEdge R750'), 'dell');
  assert.equal(vendorOf('Lenovo'), 'lenovo');
  assert.equal(vendorOf('Cisco Systems'), 'cisco');
  assert.equal(vendorOf('HPE'), null);
  assert.equal(PARSERS.dell({ not: 'array' }).size, 0);
  assert.equal(PARSERS.dell([{ serviceTag: 'A', entitlements: [{ endDate: 'garbage' }] }]).get('A'), null);
  assert.equal(PARSERS.lenovo({ Serial: 'x1', Warranty: [{ End: '2030-01-01' }] }).get('X1').end, '2030-01-01');
  const c = PARSERS.cisco({ serial_numbers: [{ sr_no: 'S', warranty_end_date: '2029-01-01', covered_product_line_end_date: '2027-01-01' }] }).get('S');
  assert.deepEqual(c.end, '2029-01-01');
});
