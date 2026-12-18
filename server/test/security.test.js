import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { hotp, base32Decode, stepAt } from '../src/auth/totp.js';
import { needsOtpEnrollment } from '../src/auth/access.js';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { startServer, seed } from './_helpers.js';

test('needsOtpEnrollment — 중앙·법인 역할 어느 쪽이든 의무 역할이면 대상', () => {
  const u = (globalRole, roles, otpEnabled = false) => ({ globalRole, otpEnabled, memberships: roles.map((role, i) => ({ corpId: i + 1, role })) });
  assert.equal(needsOtpEnrollment(u('central_admin', []), ['central_admin']), true);
  assert.equal(needsOtpEnrollment(u('central_admin', [], true), ['central_admin']), false);
  assert.equal(needsOtpEnrollment(u('none', ['corp_viewer', 'corp_admin']), ['corp_admin']), true);
  assert.equal(needsOtpEnrollment(u('none', ['corp_viewer']), ['corp_admin']), false);
  assert.equal(needsOtpEnrollment(u('central_admin', []), []), false);
  assert.equal(needsOtpEnrollment(null, ['central_admin']), false);
});

test('OTP 의무화 — 설정은 중앙 관리자만, 대상은 등록 전까지 등록 화면만 쓸 수 있다', async () => {
  const t = await startServer();
  try {
    const { tok, kr, pw } = await seed(t);
    assert.equal((await t.call(tok.cview, 'PUT', '/api/settings/security', { otpRequiredRoles: ['corp_admin'] })).status, 403);
    assert.equal((await t.call(tok.kradmin, 'GET', '/api/settings/security')).status, 403);
    assert.equal((await t.call(tok.admin, 'PUT', '/api/settings/security', { otpRequiredRoles: ['nope'] })).status, 400);
    assert.equal((await t.call(tok.admin, 'PUT', '/api/settings/security', { otpRequiredRoles: ['corp_admin', 'corp_admin'] })).status, 200);
    const g = (await t.call(tok.cview, 'GET', '/api/settings/security')).body;
    assert.deepEqual(g.otpRequiredRoles, ['corp_admin']);
    assert.equal(g.coveredUsers, 2); // kradmin · usadmin
    assert.equal(g.notEnrolled, 2);

    // 대상(kradmin): 기존 세션도 바로 막힌다 — /me 는 되고 표시가 붙는다
    const me = (await t.call(tok.kradmin, 'GET', '/api/auth/me')).body;
    assert.equal(me.otpEnrollmentRequired, true);
    const blocked = await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}`);
    assert.equal(blocked.status, 403); assert.equal(blocked.body.error, 'otp_enrollment_required');
    // 대상 아님(krop): 그대로
    assert.equal((await t.call(tok.krop, 'GET', `/api/corps/${kr.id}`)).status, 200);
    assert.equal((await t.call(tok.krop, 'GET', '/api/auth/me')).body.otpEnrollmentRequired, false);

    // 등록하면 풀린다
    const s = (await t.call(tok.kradmin, 'POST', '/api/auth/otp/setup', {})).body;
    const en = await t.call(tok.kradmin, 'POST', '/api/auth/otp/enable', { password: pw, code: hotp(base32Decode(s.secret), stepAt(Date.now())) });
    assert.equal(en.status, 200);
    assert.equal((await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}`)).status, 200);
    assert.equal((await t.call(tok.admin, 'GET', '/api/settings/security')).body.notEnrolled, 1);

    // 의무 대상은 맞는 코드가 있어도 스스로 끌 수 없다
    const dis = await t.call(tok.kradmin, 'POST', '/api/auth/otp/disable', { password: pw, code: hotp(base32Decode(s.secret), stepAt(Date.now()) + 1) });
    assert.equal(dis.status, 409); assert.equal(dis.body.error, 'otp_mandatory');

    // 중앙 관리자 자신을 대상으로 해도 잠기지 않는다 — 등록 경로는 열려 있다
    await t.call(tok.admin, 'PUT', '/api/settings/security', { otpRequiredRoles: ['central_admin'] });
    assert.equal((await t.call(tok.admin, 'GET', '/api/users')).status, 403);
    assert.equal((await t.call(tok.admin, 'POST', '/api/auth/otp/setup', {})).status, 200);
    const audits = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.security'").get().n;
    assert.equal(audits, 2);
  } finally { await t.close(); }
});

test('웹훅 주소 — 암호화 저장, 응답은 가림, 평문 행은 기동 때 암호화, 다른 키로는 못 보냄', async () => {
  const t = await startServer();
  try {
    const { tok } = await seed(t);
    const c = (await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'A', format: 'generic', url: 'https://hooks.example.com/services/SECRET123' })).body;
    assert.equal(c.url, 'https://hooks.example.com/…');
    assert.equal(c.urlReadable, true);
    const raw = t.db.prepare('SELECT url FROM notify_channels WHERE id = ?').get(c.id).url;
    assert.ok(raw.startsWith('v1:') && !raw.includes('SECRET123'));
    // 이름만 바꾸면 주소는 그대로
    await t.call(tok.admin, 'PATCH', `/api/notify/channels/${c.id}`, { name: 'B' });
    assert.equal(t.db.prepare('SELECT url FROM notify_channels WHERE id = ?').get(c.id).url, raw);
    // 다른 채널 행으로 옮긴 암호문은 풀리지 않는다
    const d = (await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'C', format: 'generic', url: 'https://other.example.com/x' })).body;
    t.db.prepare('UPDATE notify_channels SET url = ? WHERE id = ?').run(raw, d.id);
    const list = (await t.call(tok.admin, 'GET', '/api/notify/channels')).body;
    assert.equal(list.find((x) => x.id === d.id).urlReadable, false);
    const test = (await t.call(tok.admin, 'POST', `/api/notify/channels/${d.id}/test`, {})).body;
    assert.equal(test.ok, false); assert.match(test.error, /풀 수 없음/);
  } finally { await t.close(); }

  // 이전 판 DB(평문)를 열면 암호화된다
  const db = openDb(':memory:');
  const ts = Date.now();
  db.prepare("INSERT INTO notify_channels (name, format, url, target_all, kinds, on_open, on_close, enabled, created_at, updated_at) VALUES ('old','generic','https://h.example.com/tok',1,'[]',1,1,1,?,?)").run(ts, ts);
  createApp(db, { secretKey: crypto.randomBytes(32) });
  const after = db.prepare("SELECT url FROM notify_channels WHERE name = 'old'").get().url;
  assert.ok(after.startsWith('v1:') && !after.includes('tok'));
});
