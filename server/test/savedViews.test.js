// 저장한 보기 — 개인 소유(남의 것 404) · 앱 안 경로만 · 중복 409 · 30개 상한 · 이름 수정·삭제 · API 키 사용자 불가.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { validHash, MAX } from '../src/views/savedViews.js';

test('저장한 보기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const add = (tok, name, hash) => t.call(tok, 'POST', '/api/views', { name, hash });
    const a = await add(s.tok.krview, 'prod 장비', `#/corps/${s.kr.id}/devices?tags=env%3Aprod`);
    assert.equal(a.status, 201);
    assert.equal((await add(s.tok.krview, 'dup', `#/corps/${s.kr.id}/devices?tags=env%3Aprod`)).status, 409);
    for (const bad of ['https://evil.example', 'javascript:alert(1)', '#//evil.example', '#/a b', '/corps', '#/"x"']) {
      assert.equal((await add(s.tok.krview, 'x', bad)).status, 400, bad);
    }
    assert.deepEqual((await t.call(s.tok.krview, 'GET', '/api/views')).body.map((v) => v.name), ['prod 장비']);
    assert.deepEqual((await t.call(s.tok.kradmin, 'GET', '/api/views')).body, []);
    // 남의 보기는 고치거나 지울 수 없다
    assert.equal((await t.call(s.tok.kradmin, 'PATCH', `/api/views/${a.body.id}`, { name: 'x' })).status, 404);
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/views/${a.body.id}`)).status, 404);
    assert.equal((await t.call(s.tok.krview, 'PATCH', `/api/views/${a.body.id}`, { name: '운영 장비' })).body.name, '운영 장비');
    // 상한
    for (let i = 1; i < MAX; i += 1) assert.equal((await add(s.tok.krview, `v${i}`, `#/ask?q=${i}`)).status, 201);
    assert.equal((await add(s.tok.krview, 'over', '#/ask?q=over')).status, 409);
    assert.equal((await t.call(s.tok.krview, 'DELETE', `/api/views/${a.body.id}`)).status, 200);
    assert.equal((await t.call(s.tok.krview, 'GET', '/api/views')).body.length, MAX - 1);
    assert.equal((await t.call(null, 'GET', '/api/views')).status, 401);
  } finally { await t.close(); }
});

test('경로 검사', () => {
  assert.ok(validHash('#/'));
  assert.ok(validHash('#/corps/1/devices/5'));
  assert.ok(!validHash('#/x\n'));
  assert.ok(!validHash('#/<script>'));
  assert.ok(!validHash(42));
});
