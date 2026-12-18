// 로그인·로그아웃·내 정보·내 비밀번호 변경·내 OTP(2단계 인증).
import express from 'express';
import { verifyPassword, hashPassword, passwordProblem } from '../auth/password.js';
import { createSession, destroySession, revokeUserSessions, COOKIE, SESSION_TTL_MS } from '../auth/session.js';
import { requireAuth, needsOtpEnrollment } from '../auth/access.js';
import { getSecurity } from '../settings.js';
import { audit } from '../audit.js';
import { wrap, bad, HttpError } from '../validate.js';
import { now } from '../db.js';
import { newSecret, base32Encode, verifyTotp, otpauthUri } from '../auth/totp.js';
import { seal, open } from '../auth/secretBox.js';

// 로그인 실패 잠금 — 같은 사용자명으로 5회 실패하면 5분 잠금(메모리. 재시작 시 초기화).
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;

export function authRouter(db, { secureCookie = false, secretKey } = {}) {
  const r = express.Router();
  const fails = new Map();
  const aad = (uid) => `totp:${uid}`;

  /** OTP 코드를 확인하고 단계를 원자적으로 기록한다(같은 코드를 두 요청이 동시에 써도 하나만 통과). */
  const checkOtp = (uid, sealed, lastStep, code) => {
    const secret = open(secretKey, sealed, aad(uid));
    if (!secret) throw new HttpError(500, 'otp_unreadable', 'OTP 비밀을 읽을 수 없습니다(서버 키가 바뀌었을 수 있습니다). 중앙 관리자에게 OTP 초기화를 요청하세요.');
    const step = verifyTotp(secret, code, now(), lastStep);
    if (step === null) return false;
    const info = db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)').run(step, uid, step);
    return info.changes === 1;
  };
  const recordFail = (key, f, username, action = 'auth.login_failed') => {
    const prev = f && !(f.until && f.until <= now()) ? f.count : 0; // 잠금이 풀렸으면 0 부터
    const cnt = prev + 1;
    fails.set(key, { count: cnt, until: cnt >= MAX_FAILS ? now() + LOCK_MS : 0 });
    audit(db, null, action, { target: username });
  };

  const cookie = (token, maxAgeMs) =>
    `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secureCookie ? '; Secure' : ''}`;

  r.post('/login', wrap((req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().slice(0, 64) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) throw bad('사용자명과 비밀번호를 입력하세요.');
    const key = username.toLowerCase();
    const f = fails.get(key);
    if (f && f.until > now()) throw new HttpError(429, 'locked', '로그인 실패가 많아 잠시 잠겼습니다. 5분 뒤 다시 시도하세요.');

    const u = db.prepare('SELECT id, username, password_hash, disabled, totp_enabled, totp_secret_enc, totp_last_step FROM users WHERE username = ? COLLATE NOCASE').get(username);
    const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, DUMMY), false);
    if (!ok || u.disabled) {
      recordFail(key, f, username);
      throw new HttpError(401, 'invalid_credentials', '사용자명 또는 비밀번호가 올바르지 않습니다.');
    }
    if (u.totp_enabled) {
      const otp = typeof req.body?.otp === 'string' ? req.body.otp : '';
      // 비밀번호가 맞으면 두 번째 단계를 요구한다(코드 없이 온 요청은 실패로 세지 않는다 — 화면이 OTP 칸을 열기 위한 응답).
      if (!otp) throw new HttpError(401, 'otp_required', '인증 앱의 6자리 코드를 입력하세요.');
      if (!checkOtp(u.id, u.totp_secret_enc, u.totp_last_step, otp)) {
        recordFail(key, f, username, 'auth.otp_failed');
        throw new HttpError(401, 'invalid_otp', 'OTP 코드가 올바르지 않거나 이미 사용됐습니다.');
      }
    }
    fails.delete(key);
    const token = createSession(db, u.id, { ip: req.ip || req.socket?.remoteAddress || '', ua: req.headers['user-agent'] || '' });
    audit(db, { id: u.id, username: u.username }, 'auth.login', u.totp_enabled ? { detail: { otp: true } } : undefined);
    res.setHeader('Set-Cookie', cookie(token, SESSION_TTL_MS));
    res.json({ ok: true, token });
  }));

  r.post('/logout', (req, res) => {
    destroySession(db, req.sessionToken);
    res.setHeader('Set-Cookie', cookie('', 0));
    res.json({ ok: true });
  });

  r.get('/me', requireAuth, (req, res) => res.json(req.user));

  r.post('/password', requireAuth, wrap((req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!verifyPassword(String(currentPassword || ''), row.password_hash)) throw bad('현재 비밀번호가 올바르지 않습니다.');
    const p = passwordProblem(newPassword);
    if (p) throw bad(p);
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), now(), req.user.id);
    revokeUserSessions(db, req.user.id);
    audit(db, req.user, 'auth.password_changed');
    res.setHeader('Set-Cookie', cookie('', 0));
    res.json({ ok: true, reloginRequired: true });
  }));

  // ── 내 OTP ───────────────────────────────────────────────
  const myRow = (id) => db.prepare('SELECT password_hash, totp_enabled, totp_secret_enc, totp_pending_enc, totp_last_step FROM users WHERE id = ?').get(id);
  const needPassword = (row, pw) => {
    if (!verifyPassword(typeof pw === 'string' ? pw : '', row.password_hash)) throw bad('현재 비밀번호가 올바르지 않습니다.');
  };
  // 같은 세션으로 비밀번호·코드를 무한히 맞혀 보지 못하게 OTP 관리 요청도 사용자별 실패 잠금을 함께 쓴다.
  const guard = (req) => {
    const key = req.user.username.toLowerCase();
    const f = fails.get(key);
    if (f && f.until > now()) throw new HttpError(429, 'locked', '실패가 많아 잠시 잠겼습니다. 5분 뒤 다시 시도하세요.');
    return { key, f };
  };

  r.get('/otp', requireAuth, (req, res) => {
    const row = myRow(req.user.id);
    res.json({ enabled: !!row.totp_enabled, pending: !row.totp_enabled && !!row.totp_pending_enc });
  });

  /** 등록 시작 — 새 비밀을 만들어 '등록 중' 으로 둔다. 코드를 확인(enable)하기 전에는 로그인에 영향이 없다. */
  r.post('/otp/setup', requireAuth, wrap((req, res) => {
    const row = myRow(req.user.id);
    if (row.totp_enabled) throw new HttpError(409, 'otp_enabled', '이미 OTP 를 쓰고 있습니다. 바꾸려면 먼저 해제하세요.');
    const secret = newSecret();
    db.prepare('UPDATE users SET totp_pending_enc = ?, updated_at = ? WHERE id = ?').run(seal(secretKey, secret, aad(req.user.id)), now(), req.user.id);
    const b32 = base32Encode(secret);
    res.json({ secret: b32, uri: otpauthUri(b32, req.user.username) });
  }));

  /** 등록 완료 — 현재 비밀번호와 인증 앱 코드를 함께 확인한다(가로챈 세션만으로 계정을 잠그지 못하게). */
  r.post('/otp/enable', requireAuth, wrap((req, res) => {
    const { key, f } = guard(req);
    const row = myRow(req.user.id);
    if (row.totp_enabled) throw new HttpError(409, 'otp_enabled', '이미 OTP 를 쓰고 있습니다.');
    if (!row.totp_pending_enc) throw bad('먼저 등록을 시작하세요.');
    try { needPassword(row, req.body?.password); } catch (e) { recordFail(key, f, req.user.username, 'auth.otp_failed'); throw e; }
    if (!checkOtp(req.user.id, row.totp_pending_enc, null, req.body?.code)) {
      recordFail(key, f, req.user.username, 'auth.otp_failed');
      throw bad('OTP 코드가 올바르지 않습니다. 인증 앱의 시각이 맞는지 확인하세요.');
    }
    db.prepare('UPDATE users SET totp_enabled = 1, totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL, updated_at = ? WHERE id = ?').run(now(), req.user.id);
    audit(db, req.user, 'auth.otp_enabled');
    res.json({ ok: true, enabled: true });
  }));

  /** 해제 — 비밀번호와 현재 코드를 모두 요구한다. 코드를 쓸 수 없으면 중앙 관리자 초기화로. */
  r.post('/otp/disable', requireAuth, wrap((req, res) => {
    const { key, f } = guard(req);
    const row = myRow(req.user.id);
    if (!row.totp_enabled) throw bad('OTP 를 쓰고 있지 않습니다.');
    if (needsOtpEnrollment({ ...req.user, otpEnabled: false }, getSecurity(db).otpRequiredRoles)) {
      throw new HttpError(409, 'otp_mandatory', '이 계정의 역할은 OTP 가 의무라 끌 수 없습니다. 인증 앱을 바꾸려면 중앙 관리자에게 초기화를 요청하세요.');
    }
    try { needPassword(row, req.body?.password); } catch (e) { recordFail(key, f, req.user.username, 'auth.otp_failed'); throw e; }
    if (!checkOtp(req.user.id, row.totp_secret_enc, row.totp_last_step, req.body?.code)) {
      recordFail(key, f, req.user.username, 'auth.otp_failed');
      throw bad('OTP 코드가 올바르지 않거나 이미 사용됐습니다.');
    }
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL, updated_at = ? WHERE id = ?').run(now(), req.user.id);
    audit(db, req.user, 'auth.otp_disabled');
    res.json({ ok: true, enabled: false });
  }));

  return r;
}

// 존재하지 않는 사용자에도 같은 시간만큼 해시를 계산해 사용자명 존재 여부가 응답 시간으로 새지 않게 한다.
const DUMMY = hashPassword('dummy-password-0');
