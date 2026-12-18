// 빠른 찾기 — 조회 범위(법인 사용자는 소속 법인만), 이름 앞부분 일치 먼저, 주소·시리얼 일치, % _ 는 글자 그대로, 2글자 미만은 빈 결과.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('빠른 찾기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = (tok, corp, dc, name, extra = {}) => t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name, ...extra });
    await mk(s.tok.kradmin, s.kr, s.krDc1, 'web-01', { mgmtAddress: '10.0.0.5' });
    await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-web-02');
    await mk(s.tok.kradmin, s.kr, s.krDc1, 'db-01', { serial: 'SNWEB9' });
    await mk(s.tok.usadmin, s.us, s.usDc1, 'web-us');
    const q = async (tok, x) => (await t.call(tok, 'GET', `/api/search?q=${encodeURIComponent(x)}`)).body;

    let r = await q(s.tok.admin, 'web');
    assert.deepEqual(r.devices.map((d) => d.name), ['web-01', 'web-us', 'kr-web-02', 'db-01']);
    assert.equal(r.devices[3].matched, 'other');
    assert.equal(r.devices[0].corpCode, 'KR'); assert.equal(r.devices[0].dcCode, 'ICN1');
    r = await q(s.tok.krview, 'web');
    assert.deepEqual(r.devices.map((d) => d.name), ['web-01', 'kr-web-02', 'db-01']);
    assert.deepEqual((await q(s.tok.krview, 'us')).corps, []);
    assert.equal((await q(s.tok.admin, 'US')).corps[0].code, 'US');
    assert.equal((await q(s.tok.krview, 'icn')).datacenters[0].code, 'ICN1');
    assert.equal((await q(s.tok.krview, '10.0.0')).devices[0].name, 'web-01');
    assert.equal((await q(s.tok.admin, '%%')).devices.length, 0);
    assert.equal((await q(s.tok.admin, 'w')).devices.length, 0);
    assert.equal((await t.call(null, 'GET', '/api/search?q=web')).status, 401);
  } finally { await t.close(); }
});
