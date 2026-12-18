// 사용자 관리 — 중앙(central_admin) 전용. 법인 사용자는 이 라우터에 접근할 수 없다.
// 법인 소속(memberships)도 여기서만 지정한다(법인 관리자가 스스로 사용자를 늘릴 수 없다).
import express from 'express';
import { requireCentralAdmin, GLOBAL_ROLES, CORP_ROLES } from '../auth/access.js';
import { hashPassword, passwordProblem } from '../auth/password.js';
import { revokeUserSessions } from '../auth/session.js';
import { audit } from '../audit.js';
import { tx, now } from '../db.js';
import { wrap, bad, notFound, conflict, reqStr, optStr, oneOf, intId, mapUnique } from '../validate.js';

const USERNAME_RE = /^[A-Za-z0-9._-]{3,64}$/;

function listUsers(db) {
  const users = db.prepare('SELECT id, username, display_name, global_role, disabled, totp_enabled, created_at, updated_at FROM users ORDER BY username').all();
  const mem = db.prepare(
    `SELECT m.user_id, m.corp_id AS corpId, m.role, c.code AS corpCode, c.name AS corpName
       FROM memberships m JOIN corporations c ON c.id = m.corp_id ORDER BY c.code`,
  ).all();
  const byUser = new Map();
  for (const m of mem) {
    if (!byUser.has(m.user_id)) byUser.set(m.user_id, []);
    byUser.get(m.user_id).push({ corpId: m.corpId, role: m.role, corpCode: m.corpCode, corpName: m.corpName });
  }
  return users.map((u) => ({
    id: u.id, username: u.username, displayName: u.display_name, globalRole: u.global_role,
    disabled: !!u.disabled, otpEnabled: !!u.totp_enabled, createdAt: u.created_at, updatedAt: u.updated_at, memberships: byUser.get(u.id) || [],
  }));
}

/** 활성 central_admin 수(본인 강등·비활성·삭제로 0 이 되지 않게). */
const activeCentralAdmins = (db) =>
  db.prepare("SELECT COUNT(*) AS n FROM users WHERE global_role = 'central_admin' AND disabled = 0").get().n;

function normalizeMemberships(db, list) {
  if (!Array.isArray(list)) throw bad('memberships 는 배열이어야 합니다.');
  const seen = new Set();
  return list.map((m) => {
    const corpId = intId(m?.corpId, 'corpId');
    if (seen.has(corpId)) throw bad('같은 법인이 두 번 지정됐습니다.');
    seen.add(corpId);
    if (!db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(corpId)) throw bad(`법인 ${corpId} 가 없습니다.`);
    return { corpId, role: oneOf(m?.role, CORP_ROLES, 'role') };
  });
}

function replaceMemberships(db, userId, list) {
  db.prepare('DELETE FROM memberships WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO memberships (user_id, corp_id, role) VALUES (?, ?, ?)');
  for (const m of list) ins.run(userId, m.corpId, m.role);
}

export function usersRouter(db) {
  const r = express.Router();
  r.use(requireCentralAdmin);

  r.get('/', (_req, res) => res.json(listUsers(db)));

  r.post('/', wrap((req, res) => {
    const b = req.body || {};
    const username = reqStr(b.username, 64, 'username');
    if (!USERNAME_RE.test(username)) throw bad('사용자명은 영문·숫자·. _ - 3~64자입니다.');
    const p = passwordProblem(b.password);
    if (p) throw bad(p);
    const globalRole = oneOf(b.globalRole, GLOBAL_ROLES, 'globalRole', 'none');
    const memberships = normalizeMemberships(db, b.memberships || []);
    const displayName = optStr(b.displayName, 100, 'displayName') || '';
    const t = now();
    let id;
    try {
      id = tx(db, () => {
        const info = db.prepare(
          'INSERT INTO users (username, display_name, password_hash, global_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(username, displayName, hashPassword(b.password), globalRole, t, t);
        const uid = Number(info.lastInsertRowid);
        replaceMemberships(db, uid, memberships);
        return uid;
      });
    } catch (e) { mapUnique(e, '이미 있는 사용자명입니다.'); }
    audit(db, req.user, 'user.create', { target: username, detail: { globalRole, memberships } });
    res.status(201).json(listUsers(db).find((u) => u.id === id));
  }));

  r.patch('/:id', wrap((req, res) => {
    const id = intId(req.params.id);
    const cur = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!cur) throw notFound('user');
    const b = req.body || {};
    const displayName = optStr(b.displayName, 100, 'displayName');
    const globalRole = b.globalRole === undefined ? cur.global_role : oneOf(b.globalRole, GLOBAL_ROLES, 'globalRole');
    const disabled = b.disabled === undefined ? !!cur.disabled : b.disabled === true;
    let passwordHash = null;
    if (b.password !== undefined) {
      const p = passwordProblem(b.password);
      if (p) throw bad(p);
      passwordHash = hashPassword(b.password);
    }
    const losingAdmin = cur.global_role === 'central_admin' && !cur.disabled && (globalRole !== 'central_admin' || disabled);
    if (losingAdmin && activeCentralAdmins(db) <= 1) throw conflict('마지막 중앙 관리자는 강등·비활성화할 수 없습니다.');
    db.prepare('UPDATE users SET display_name = ?, global_role = ?, disabled = ?, password_hash = COALESCE(?, password_hash), updated_at = ? WHERE id = ?')
      .run(displayName ?? cur.display_name, globalRole, disabled ? 1 : 0, passwordHash, now(), id);
    // 권한이 줄거나 비밀번호가 바뀌면 기존 세션을 끊는다.
    if (disabled || passwordHash || globalRole !== cur.global_role) revokeUserSessions(db, id);
    audit(db, req.user, 'user.update', {
      target: cur.username,
      detail: { globalRole, disabled, passwordReset: !!passwordHash, displayName: displayName ?? undefined },
    });
    res.json(listUsers(db).find((u) => u.id === id));
  }));

  r.put('/:id/memberships', wrap((req, res) => {
    const id = intId(req.params.id);
    const cur = db.prepare('SELECT username FROM users WHERE id = ?').get(id);
    if (!cur) throw notFound('user');
    const list = normalizeMemberships(db, req.body?.memberships);
    tx(db, () => replaceMemberships(db, id, list));
    audit(db, req.user, 'user.memberships', { target: cur.username, detail: list });
    res.json(listUsers(db).find((u) => u.id === id));
  }));

  /** OTP 초기화 — 인증 앱을 잃은 사용자를 위해. 다음 로그인부터 비밀번호만으로 들어오고, 다시 등록할 수 있다. */
  r.post('/:id/otp/reset', wrap((req, res) => {
    const id = intId(req.params.id);
    const cur = db.prepare('SELECT username, totp_enabled FROM users WHERE id = ?').get(id);
    if (!cur) throw notFound('user');
    db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL, updated_at = ? WHERE id = ?').run(now(), id);
    revokeUserSessions(db, id); // 인증 앱 분실·탈취가 이유일 수 있으므로 기존 세션도 끊는다
    audit(db, req.user, 'user.otp_reset', { target: cur.username, detail: { wasEnabled: !!cur.totp_enabled } });
    res.json(listUsers(db).find((u) => u.id === id));
  }));

  r.delete('/:id', wrap((req, res) => {
    const id = intId(req.params.id);
    if (id === req.user.id) throw bad('자기 자신은 삭제할 수 없습니다.');
    const cur = db.prepare('SELECT username, global_role, disabled FROM users WHERE id = ?').get(id);
    if (!cur) throw notFound('user');
    if (cur.global_role === 'central_admin' && !cur.disabled && activeCentralAdmins(db) <= 1) {
      throw conflict('마지막 중앙 관리자는 삭제할 수 없습니다.');
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    audit(db, req.user, 'user.delete', { target: cur.username });
    res.json({ ok: true });
  }));

  return r;
}

