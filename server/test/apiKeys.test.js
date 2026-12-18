// 읽기 전용 API 키 — 발급·폐기는 중앙 관리자만 · 해시만 저장 · 범위(전 법인/고른 법인) · GET 허용 경로만 · 만료·폐기 401 · 속도 제한 429.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { RATE_PER_MIN } from '../src/apikeys/apikeys.js';

test('읽기 전용 API 키', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    for (const tok of [s.tok.cview, s.tok.kradmin]) {
      assert.equal((await t.call(tok, 'POST', '/api/api-keys', { name: 'x', days: 30 })).status, 403);
      assert.equal((await t.call(tok, 'GET', '/api/api-keys')).status, 403);
    }
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'x', days: 0 })).status, 400);
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'x', days: 30, corpIds: [99999] })).status, 400);
    const all = (await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'cmdb', days: 30 })).body;
    const krOnly = (await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'kr-report', days: 30, corpIds: [s.kr.id] })).body;
    assert.match(all.token, /^dvck_/);
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'cmdb', days: 30 })).status, 409);
    const stored = JSON.stringify(t.db.prepare('SELECT * FROM api_keys').all()) + JSON.stringify((await t.call(s.tok.admin, 'GET', '/api/api-keys')).body);
    assert.ok(!stored.includes(all.token) && !stored.includes(krOnly.token));

    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-k1' });
    await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-k1' });
    const g = (tok, url) => t.call(tok, 'GET', url);
    // 전 법인 키
    assert.equal((await g(all.token, '/api/overview')).status, 200);
    assert.equal((await g(all.token, `/api/corps/${s.us.id}/devices`)).status, 200);
    // 법인 키 — 범위 밖 404
    assert.equal((await g(krOnly.token, `/api/corps/${s.kr.id}/devices`)).body.some((d) => d.name === 'kr-k1'), true);
    assert.equal((await g(krOnly.token, `/api/corps/${s.us.id}/devices`)).status, 404);
    assert.deepEqual((await g(krOnly.token, '/api/corps')).body.map((c) => c.code), ['KR']);
    // 허용 밖 경로·쓰기는 403
    for (const url of ['/api/users', '/api/audit', '/api/settings/security', '/api/backups', '/api/notify/channels', `/api/corps/${s.kr.id}/members`, '/api/auth/me', '/api/api-keys']) {
      assert.equal((await g(all.token, url)).status, 403, url);
    }
    assert.equal((await t.call(krOnly.token, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'nope' })).status, 403);
    // 사용 기록
    const listed = (await t.call(s.tok.admin, 'GET', '/api/api-keys')).body;
    assert.ok(listed.find((k) => k.name === 'cmdb').lastUsedAt);
    assert.deepEqual(listed.find((k) => k.name === 'kr-report').corps, ['KR']);
    // 폐기·만료 → 401
    assert.equal((await t.call(s.tok.admin, 'POST', `/api/api-keys/${krOnly.id}/revoke`)).status, 200);
    assert.equal((await g(krOnly.token, '/api/corps')).status, 401);
    t.db.prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?').run(Date.now() - 1, all.id);
    assert.equal((await g(all.token, '/api/corps')).status, 401);
    assert.equal((await g('dvck_unknown', '/api/corps')).status, 401);
    // 속도 제한
    const fast = (await t.call(s.tok.admin, 'POST', '/api/api-keys', { name: 'fast', days: 1 })).body;
    let last = 0;
    for (let i = 0; i <= RATE_PER_MIN; i += 1) last = (await g(fast.token, '/api/corps')).status;
    assert.equal(last, 429);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('apikey.create','apikey.revoke')").get().n, 4);
  } finally { await t.close(); }
});
