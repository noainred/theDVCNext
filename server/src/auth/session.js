// 세션 — 무작위 토큰(32B)을 발급하고 DB 에는 SHA-256 해시만 저장한다.
// 전달: httpOnly·SameSite=Strict 쿠키(웹) 또는 Authorization: Bearer(스크립트·API).
import crypto from 'node:crypto';
import { now } from '../db.js';

export const COOKIE = 'dvc_session';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

/** 세션 화면에 보일 식별자 — 토큰 해시 앞 16자(해시로는 로그인할 수 없다). */
export const sessionIdOf = (hash) => String(hash).slice(0, 16);
export const SEEN_EVERY_MS = 60000;
const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

export function createSession(db, userId, { ip = '', ua = '' } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sha(token), userId, t, t + SESSION_TTL_MS, t, clean(ip, 64), clean(ua, 200));
  return token;
}

export function destroySession(db, token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
}

/** 사용자의 모든 세션을 끊는다(비활성화·비밀번호 변경·역할 변경 시). */
export function revokeUserSessions(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function pruneSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
}

function readToken(req) {
  const h = req.headers.authorization;
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice(7).trim();
  const c = req.headers.cookie;
  if (typeof c !== 'string') return null;
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** 요청 문맥 사용자 — 매 요청 DB 에서 다시 읽는다(역할·소속 변경이 즉시 반영되게). */
export function loadUser(db, userId) {
  const u = db.prepare('SELECT id, username, display_name, global_role, disabled, totp_enabled FROM users WHERE id = ?').get(userId);
  if (!u || u.disabled) return null;
  const memberships = db.prepare(
    `SELECT m.corp_id AS corpId, m.role, c.code AS corpCode, c.name AS corpName
       FROM memberships m JOIN corporations c ON c.id = m.corp_id
      WHERE m.user_id = ? ORDER BY c.code`,
  ).all(userId).map((m) => ({ ...m }));
  return { id: u.id, username: u.username, displayName: u.display_name, globalRole: u.global_role, otpEnabled: !!u.totp_enabled, memberships };
}

export function sessionMiddleware(db) {
  return (req, _res, next) => {
    req.user = null;
    const token = readToken(req);
    req.sessionToken = token;
    if (token) {
      const h = sha(token);
      const s = db.prepare('SELECT user_id, expires_at, last_seen_at FROM sessions WHERE token_hash = ?').get(h);
      const t = now();
      if (s && s.expires_at > t) {
        req.user = loadUser(db, s.user_id);
        req.sessionHash = h;
        // 마지막 사용 시각 — 요청마다 쓰지 않고 1분에 한 번만
        if (req.user && (!s.last_seen_at || t - s.last_seen_at >= SEEN_EVERY_MS)) db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(t, h);
      }
    }
    next();
  };
}
