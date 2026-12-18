// 로그인 세션 관리 — 내 세션 목록(언제·어디서·마지막 사용)과 끊기, 중앙 관리자의 사용자 세션 끊기.
//   GET    /api/auth/sessions                 내 세션(현재 세션 표시)
//   DELETE /api/auth/sessions/:sid            내 세션 하나 끊기(sid = 토큰 해시 앞 16자)
//   POST   /api/auth/sessions/revoke-others   지금 쓰는 세션만 남기고 끊기
//   GET    /api/users/:id/sessions            (중앙 관리자) 그 사용자의 세션
//   POST   /api/users/:id/sessions/revoke     (중앙 관리자) 그 사용자의 세션 전부 끊기
//   토큰·해시 전체는 내려보내지 않는다. API 키 사용자(id 없음)는 세션이 없다.
import express from 'express';
import { requireAuth, requireCentralAdmin } from './access.js';
import { sessionIdOf, revokeUserSessions } from './session.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, intId } from '../validate.js';

const SID_RE = /^[0-9a-f]{16}$/;

/** User-Agent → 짧은 설명(브라우저·OS). 모르면 앞부분. */
export function describeUa(ua) {
  const s = String(ua || '');
  if (!s) return '알 수 없음';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari'
    : /curl\//i.test(s) ? 'curl' : /node|undici/i.test(s) ? '스크립트(Node)' : /python/i.test(s) ? '스크립트(Python)' : null;
  const os = /Windows/.test(s) ? 'Windows' : /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : null;
  return [browser, os].filter(Boolean).join(' · ') || s.slice(0, 40);
}

const out = (r, current) => ({
  id: sessionIdOf(r.token_hash), createdAt: r.created_at, lastSeenAt: r.last_seen_at ?? r.created_at, expiresAt: r.expires_at,
  ip: r.ip || '', client: describeUa(r.ua), current: r.token_hash === current,
});

export function sessionsRouter(db) {
  const r = express.Router();
  const mine = (req) => { if (!req.user?.id) throw bad('사람 계정만 세션이 있습니다.'); return req.user.id; };
  const list = (userId, current = null) => db.prepare('SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY COALESCE(last_seen_at, created_at) DESC')
    .all(userId, now()).map((x) => out(x, current));

  r.get('/auth/sessions', requireAuth, wrap((req, res) => res.json(list(mine(req), req.sessionHash))));
  r.delete('/auth/sessions/:sid', requireAuth, wrap((req, res) => {
    const uid = mine(req);
    const sid = String(req.params.sid);
    if (!SID_RE.test(sid)) throw bad('세션 id 형식이 올바르지 않습니다.');
    const row = db.prepare("SELECT token_hash FROM sessions WHERE user_id = ? AND substr(token_hash, 1, 16) = ?").get(uid, sid);
    if (!row) throw notFound('session');
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
    audit(db, req.user, 'session.revoke', { detail: { current: row.token_hash === req.sessionHash } });
    res.json({ ok: true, current: row.token_hash === req.sessionHash });
  }));
  r.post('/auth/sessions/revoke-others', requireAuth, wrap((req, res) => {
    const uid = mine(req);
    const n = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(uid, req.sessionHash || '').changes;
    audit(db, req.user, 'session.revoke_others', { detail: { count: n } });
    res.json({ ok: true, revoked: n });
  }));

  r.get('/users/:id/sessions', requireCentralAdmin, wrap((req, res) => {
    const u = db.prepare('SELECT id FROM users WHERE id = ?').get(intId(req.params.id));
    if (!u) throw notFound('user');
    res.json(list(u.id, req.sessionHash));
  }));
  r.post('/users/:id/sessions/revoke', requireCentralAdmin, wrap((req, res) => {
    const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(intId(req.params.id));
    if (!u) throw notFound('user');
    const n = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(u.id).n;
    revokeUserSessions(db, u.id);
    audit(db, req.user, 'session.revoke_user', { target: u.username, detail: { count: n } });
    res.json({ ok: true, revoked: n });
  }));
  return r;
}
