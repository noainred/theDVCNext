import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hotp, totp, verifyTotp, base32Encode, base32Decode, stepAt, otpauthUri } from '../src/auth/totp.js';
import { seal, open, loadSecretKey } from '../src/auth/secretBox.js';
import { startServer, seed, ADMIN_PW } from './_helpers.js';

test('HOTP·TOTP — RFC 4226/6238 시험 벡터', () => {
  const key = Buffer.from('12345678901234567890');
  // RFC 4226 부록 D
  assert.deepEqual([0, 1, 2, 9].map((c) => hotp(key, c)), ['755224', '287082', '359152', '520489']);
  // RFC 6238 부록 B(SHA1, 8자리의 끝 6자리)
  assert.equal(totp(key, 59 * 1000), '287082');
  assert.equal(totp(key, 1111111109 * 1000), '081804');
  assert.equal(totp(key, 1234567890 * 1000), '005924');
});

test('base32 왕복·otpauth URI', () => {
  for (let i = 0; i < 20; i++) {
    const b = crypto.randomBytes(i);
    assert.deepEqual(base32Decode(base32Encode(b)), b);
  }
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.deepEqual(base32Decode('mzxw 6ytb-oi'), Buffer.from('foobar'));
  assert.throws(() => base32Decode('MZ1'));
  assert.match(otpauthUri('ABC', 'kr.admin'), /^otpauth:\/\/totp\/TheDVCNext%3Akr\.admin\?secret=ABC&issuer=TheDVCNext/);
});

test('verifyTotp — ±1 단계 허용, 그 밖·재사용·형식 오류는 거부', () => {
  const key = crypto.randomBytes(20);
  const t = 1_700_000_000_000;
  const s = stepAt(t);
  assert.equal(verifyTotp(key, hotp(key, s), t), s);
  assert.equal(verifyTotp(key, hotp(key, s - 1), t), s - 1);
  assert.equal(verifyTotp(key, hotp(key, s + 1), t), s + 1);
  assert.equal(verifyTotp(key, hotp(key, s - 2), t), null);
  assert.equal(verifyTotp(key, hotp(key, s), t, s), null); // 이미 쓴 단계
  assert.equal(verifyTotp(key, hotp(key, s + 1), t, s), s + 1); // 다음 단계는 받는다
  for (const bad of ['', '12345', '1234567', 'abcdef', null, 123456]) assert.equal(verifyTotp(key, bad, t), null);
});

test('secretBox — 다른 키·다른 문맥·변조는 풀리지 않는다', () => {
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  const sealed = seal(k1, Buffer.from('hello'), 'totp:1');
  assert.equal(open(k1, sealed, 'totp:1').toString(), 'hello');
  assert.equal(open(k2, sealed, 'totp:1'), null);
  assert.equal(open(k1, sealed, 'totp:2'), null); // 다른 사용자 행으로 옮긴 암호문
  const raw = Buffer.from(sealed.slice(3), 'base64'); raw[raw.length - 1] ^= 1;
  assert.equal(open(k1, 'v1:' + raw.toString('base64'), 'totp:1'), null);
  assert.equal(open(k1, 'garbage', 'totp:1'), null);
});

test('loadSecretKey — 파일을 만들고(600) 다시 읽으며, 환경 변수가 우선', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-key-'));
  const dbFile = path.join(dir, 'dvc.db');
  const a = loadSecretKey(dbFile, {});
  const b = loadSecretKey(dbFile, {});
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  assert.equal(fs.statSync(path.join(dir, 'secret.key')).mode & 0o777, 0o600);
  const env = crypto.randomBytes(32);
  assert.deepEqual(loadSecretKey(dbFile, { DVC_SECRET_KEY: env.toString('base64') }), env);
  assert.throws(() => loadSecretKey(dbFile, { DVC_SECRET_KEY: 'c2hvcnQ=' }));
  fs.rmSync(dir, { recursive: true });
});

/** 서버가 저장한 다음 단계의 코드(같은 30초 안에 두 번 쓰면 재사용으로 거부되므로 단계를 직접 고른다). */
const codeFor = (secretB32, step) => hotp(base32Decode(secretB32), step);

test('OTP 등록·로그인·재사용 차단·해제·관리자 초기화', async () => {
  const t = await startServer();
  try {
    const { tok, pw } = await seed(t);
    const s0 = stepAt(Date.now());

    // 등록 전 상태
    assert.deepEqual((await t.call(tok.kradmin, 'GET', '/api/auth/otp')).body, { enabled: false, pending: false });
    const setup = (await t.call(tok.kradmin, 'POST', '/api/auth/otp/setup', {})).body;
    assert.match(setup.secret, /^[A-Z2-7]{32}$/);
    assert.match(setup.uri, /^otpauth:\/\/totp\//);
    // 저장값은 평문 비밀이 아니다
    const row = t.db.prepare("SELECT totp_pending_enc FROM users WHERE username = 'kradmin'").get();
    assert.ok(row.totp_pending_enc.startsWith('v1:') && !row.totp_pending_enc.includes(setup.secret));
    // 등록 중에는 로그인에 영향이 없다
    assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw })).status, 200);

    // 비밀번호가 틀리거나 코드가 틀리면 등록되지 않는다
    assert.equal((await t.call(tok.kradmin, 'POST', '/api/auth/otp/enable', { password: 'nope', code: codeFor(setup.secret, s0) })).status, 400);
    assert.equal((await t.call(tok.kradmin, 'POST', '/api/auth/otp/enable', { password: pw, code: '000000' === codeFor(setup.secret, s0) ? '111111' : '000000' })).status, 400);
    const en = await t.call(tok.kradmin, 'POST', '/api/auth/otp/enable', { password: pw, code: codeFor(setup.secret, s0) });
    assert.equal(en.status, 200, JSON.stringify(en.body));
    assert.equal((await t.call(tok.kradmin, 'GET', '/api/auth/me')).body.otpEnabled, true);
    assert.equal((await t.call(tok.kradmin, 'POST', '/api/auth/otp/setup', {})).status, 409);

    // 로그인: 코드 없으면 otp_required, 등록에 쓴 단계의 코드는 재사용으로 거부, 다음 단계 코드는 통과
    const l1 = await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw });
    assert.equal(l1.status, 401); assert.equal(l1.body.error, 'otp_required');
    const l2 = await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw, otp: codeFor(setup.secret, s0) });
    assert.equal(l2.status, 401); assert.equal(l2.body.error, 'invalid_otp');
    const l3 = await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw, otp: codeFor(setup.secret, s0 + 1) });
    assert.equal(l3.status, 200, JSON.stringify(l3.body));
    // 같은 코드로 한 번 더 — 재사용 차단
    assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw, otp: codeFor(setup.secret, s0 + 1) })).body.error, 'invalid_otp');
    // 비밀번호가 틀리면 OTP 단계 이전에 같은 오류(OTP 사용 여부가 새지 않는다)
    assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: 'wrongwrong1' })).body.error, 'invalid_credentials');

    // 사용자 목록에 OTP 상태
    const list = (await t.call(tok.admin, 'GET', '/api/users')).body;
    assert.equal(list.find((u) => u.username === 'kradmin').otpEnabled, true);
    assert.equal(list.find((u) => u.username === 'krop').otpEnabled, false);
    // 초기화는 중앙 관리자만
    const kid = list.find((u) => u.username === 'kradmin').id;
    assert.equal((await t.call(tok.kradmin, 'POST', `/api/users/${kid}/otp/reset`, {})).status, 403);
    assert.equal((await t.call(tok.cview, 'POST', `/api/users/${kid}/otp/reset`, {})).status, 403);
    const rs = await t.call(tok.admin, 'POST', `/api/users/${kid}/otp/reset`, {});
    assert.equal(rs.status, 200); assert.equal(rs.body.otpEnabled, false);
    // 초기화하면 기존 세션이 끊기고, 비밀번호만으로 다시 로그인된다
    assert.equal((await t.call(l3.body.token, 'GET', '/api/auth/me')).status, 401);
    const tk = await t.login('kradmin', pw);

    // 스스로 해제 — 비밀번호 + 코드 모두 필요
    const s2 = (await t.call(tk, 'POST', '/api/auth/otp/setup', {})).body;
    assert.equal((await t.call(tk, 'POST', '/api/auth/otp/enable', { password: pw, code: codeFor(s2.secret, s0) })).status, 200);
    assert.equal((await t.call(tk, 'POST', '/api/auth/otp/disable', { password: pw, code: codeFor(s2.secret, s0) })).status, 400); // 재사용
    assert.equal((await t.call(tk, 'POST', '/api/auth/otp/disable', { password: 'x', code: codeFor(s2.secret, s0 + 1) })).status, 400);
    const ds = await t.call(tk, 'POST', '/api/auth/otp/disable', { password: pw, code: codeFor(s2.secret, s0 + 1) });
    assert.equal(ds.status, 200);
    assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'kradmin', password: pw })).status, 200);

    const actions = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE '%otp%'").all().map((r) => r.action);
    for (const a of ['auth.otp_enabled', 'auth.otp_failed', 'user.otp_reset', 'auth.otp_disabled']) assert.ok(actions.includes(a), a);
  } finally { await t.close(); }
});

test('OTP 오답은 로그인 실패 잠금에 센다', async () => {
  const t = await startServer();
  try {
    const admin = await t.login('admin', ADMIN_PW);
    const s = (await t.call(admin, 'POST', '/api/auth/otp/setup', {})).body;
    const s0 = stepAt(Date.now());
    assert.equal((await t.call(admin, 'POST', '/api/auth/otp/enable', { password: ADMIN_PW, code: codeFor(s.secret, s0) })).status, 200);
    const good = codeFor(s.secret, s0 + 1);
    const wrong = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW, otp: wrong })).status, 401);
    }
    // 잠긴 뒤에는 맞는 코드도 막힌다
    assert.equal((await t.call(null, 'POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW, otp: good })).status, 429);
  } finally { await t.close(); }
});

test('서버 키가 바뀌면 OTP 사용자는 들어오지 못한다(우회 없음)', async () => {
  const t = await startServer();
  try {
    const admin = await t.login('admin', ADMIN_PW);
    const s = (await t.call(admin, 'POST', '/api/auth/otp/setup', {})).body;
    const s0 = stepAt(Date.now());
    await t.call(admin, 'POST', '/api/auth/otp/enable', { password: ADMIN_PW, code: codeFor(s.secret, s0) });
    // 다른 키로 봉인된 것처럼 저장값을 바꾼다
    t.db.prepare("UPDATE users SET totp_secret_enc = ? WHERE username = 'admin'").run(seal(crypto.randomBytes(32), Buffer.alloc(20), 'totp:1'));
    const r = await t.call(null, 'POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW, otp: codeFor(s.secret, s0 + 1) });
    assert.equal(r.status, 500); assert.equal(r.body.error, 'otp_unreadable');
  } finally { await t.close(); }
});
