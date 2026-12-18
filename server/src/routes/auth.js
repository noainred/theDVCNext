// 로그인·로그아웃·내 정보·내 비밀번호 변경.
import express from 'express';
import { verifyPassword, hashPassword, passwordProblem } from '../auth/password.js';
import { createSession, destroySession, revokeUserSessions, COOKIE, SESSION_TTL_MS } from '../auth/session.js';
import { requireAuth } from '../auth/access.js';
import { audit } from '../audit.js';
import { wrap, bad, HttpError } from '../validate.js';
import { now } from '../db.js';

// 로그인 실패 잠금 — 같은 사용자명으로 5회 실패하면 5분 잠금(메모리. 재시작 시 초기화).
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60 * 1000;

export function authRouter(db, { secureCookie = false } = {}) {
  const r = express.Router();
  const fails = new Map();

  const cookie = (token, maxAgeMs) =>
    `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secureCookie ? '; Secure' : ''}`;

  r.post('/login', wrap((req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().slice(0, 64) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) throw bad('사용자명과 비밀번호를 입력하세요.');
    const key = username.toLowerCase();
    const f = fails.get(key);
    if (f && f.until > now()) throw new HttpError(429, 'locked', '로그인 실패가 많아 잠시 잠겼습니다. 5분 뒤 다시 시도하세요.');

    const u = db.prepare('SELECT id, username, password_hash, disabled FROM users WHERE username = ? COLLATE NOCASE').get(username);
    const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, DUMMY), false);
    if (!ok || u.disabled) {
      const prev = f && !(f.until && f.until <= now()) ? f.count : 0; // 잠금이 풀렸으면 0 부터
      const cnt = prev + 1;
      fails.set(key, { count: cnt, until: cnt >= MAX_FAILS ? now() + LOCK_MS : 0 });
      audit(db, null, 'auth.login_failed', { target: username });
      throw new HttpError(401, 'invalid_credentials', '사용자명 또는 비밀번호가 올바르지 않습니다.');
    }
    fails.delete(key);
    const token = createSession(db, u.id);
    audit(db, { id: u.id, username: u.username }, 'auth.login');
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

  return r;
}

// 존재하지 않는 사용자에도 같은 시간만큼 해시를 계산해 사용자명 존재 여부가 응답 시간으로 새지 않게 한다.
const DUMMY = hashPassword('dummy-password-0');
