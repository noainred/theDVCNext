// 로그인 세션 관리 — 내 세션 목록(현재 표시·접속 정보·해시 전체 미노출) · 하나 끊기 · 나머지 끊기 · 남의 세션 404 ·
// 중앙 관리자의 사용자 세션 끊기(감사) · 마지막 사용 시각은 1분에 한 번만 쓴다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { describeUa } from '../src/auth/sessionsRoutes.js';
import { SEEN_EVERY_MS } from '../src/auth/session.js';

test('로그인 세션 관리', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const a = s.tok.krview;
    const b = await t.login('krview', s.pw);
    const c = await t.login('krview', s.pw);
    let list = (await t.call(a, 'GET', '/api/auth/sessions')).body;
    assert.equal(list.length, 3); // seed 로그인 1 + 여기서 2
    assert.equal(list.filter((x) => x.current).length, 1);
    assert.ok(list.every((x) => /^[0-9a-f]{16}$/.test(x.id) && x.ip !== undefined && x.client));
    const raw = JSON.stringify(list);
    const hashes = t.db.prepare('SELECT token_hash FROM sessions').all().map((r) => r.token_hash);
    assert.ok(!hashes.some((h) => raw.includes(h)), '해시 전체는 내려가지 않는다');

    // b 의 세션을 a 에서 끊는다 → b 는 401
    const bId = (await t.call(b, 'GET', '/api/auth/sessions')).body.find((x) => x.current).id;
    assert.equal((await t.call(a, 'DELETE', `/api/auth/sessions/${bId}`)).status, 200);
    assert.equal((await t.call(b, 'GET', '/api/auth/me')).status, 401);
    // 남의 세션 id 는 404, 형식 오류 400
    const adminSid = (await t.call(s.tok.admin, 'GET', '/api/auth/sessions')).body[0].id;
    assert.equal((await t.call(a, 'DELETE', `/api/auth/sessions/${adminSid}`)).status, 404);
    assert.equal((await t.call(a, 'DELETE', '/api/auth/sessions/xyz')).status, 400);

    // 나머지 끊기 — a 만 남는다
    const r = await t.call(a, 'POST', '/api/auth/sessions/revoke-others');
    assert.ok(r.body.revoked >= 1);
    assert.equal((await t.call(c, 'GET', '/api/auth/me')).status, 401);
    list = (await t.call(a, 'GET', '/api/auth/sessions')).body;
    assert.deepEqual(list.map((x) => x.current), [true]);

    // 중앙 관리자 — 사용자 세션 보기·끊기. 그 밖의 역할은 403
    const krviewId = (await t.call(s.tok.admin, 'GET', '/api/users')).body.find((u) => u.username === 'krview').id;
    assert.equal((await t.call(s.tok.admin, 'GET', `/api/users/${krviewId}/sessions`)).body.length, 1);
    assert.equal((await t.call(s.tok.cview, 'POST', `/api/users/${krviewId}/sessions/revoke`)).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/users/${krviewId}/sessions`)).status, 403);
    assert.equal((await t.call(s.tok.admin, 'POST', `/api/users/${krviewId}/sessions/revoke`)).body.revoked, 1);
    assert.equal((await t.call(a, 'GET', '/api/auth/me')).status, 401);
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/users/999999/sessions/revoke')).status, 404);
    const actions = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'session.%' ORDER BY id").all().map((x) => x.action);
    assert.deepEqual(actions, ['session.revoke', 'session.revoke_others', 'session.revoke_user']);
    assert.equal((await t.call(null, 'GET', '/api/auth/sessions')).status, 401);
  } finally { await t.close(); }
});

test('마지막 사용 시각은 1분 간격으로만 갱신', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const tok = s.tok.cview;
    t.db.prepare("UPDATE sessions SET last_seen_at = 1000 WHERE user_id = (SELECT id FROM users WHERE username = 'cview')").run();
    await t.call(tok, 'GET', '/api/auth/me');
    const seen = t.db.prepare("SELECT last_seen_at FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = 'cview')").get().last_seen_at;
    assert.ok(seen > Date.now() - 10000);
    t.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE last_seen_at = ?').run(seen - (SEEN_EVERY_MS - 5000), seen);
    await t.call(tok, 'GET', '/api/auth/me');
    const again = t.db.prepare("SELECT last_seen_at FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = 'cview')").get().last_seen_at;
    assert.equal(again, seen - (SEEN_EVERY_MS - 5000)); // 1분이 안 지났으면 쓰지 않는다
  } finally { await t.close(); }
});

test('User-Agent 설명', () => {
  assert.equal(describeUa('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'), 'Edge · Windows');
  assert.equal(describeUa('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'), 'Safari · macOS');
  assert.equal(describeUa('curl/8.5.0'), 'curl');
  assert.equal(describeUa(''), '알 수 없음');
});
