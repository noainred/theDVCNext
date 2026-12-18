// 전사 설정 — 중앙 관리자만 바꾼다. 지금은 보안 설정(OTP 의무 역할) 하나.
import express from 'express';
import { requireCentral, requireCentralAdmin, OTP_ROLES } from './auth/access.js';
import { audit } from './audit.js';
import { now } from './db.js';
import { wrap, bad } from './validate.js';

const DEFAULT_SECURITY = Object.freeze({ otpRequiredRoles: [] });

/** 저장값이 깨졌으면 기본값(의무 없음) — 대신 콘솔에 남긴다. 알 수 없는 역할은 버린다. */
export function getSecurity(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'security'").get();
  if (!row) return { ...DEFAULT_SECURITY };
  try {
    const v = JSON.parse(row.value);
    return { otpRequiredRoles: Array.isArray(v.otpRequiredRoles) ? v.otpRequiredRoles.filter((r) => OTP_ROLES.includes(r)) : [] };
  } catch {
    console.error('[settings] security 값을 읽지 못해 기본값을 씁니다.');
    return { ...DEFAULT_SECURITY };
  }
}

export function settingsRouter(db) {
  const r = express.Router();
  r.get('/settings/security', requireCentral, (_req, res) => {
    const v = getSecurity(db);
    // 의무 대상인데 아직 OTP 를 켜지 않은 사용자 수(관리자가 영향 범위를 보고 정하게)
    const users = db.prepare('SELECT id, global_role, totp_enabled FROM users WHERE disabled = 0').all();
    const mem = db.prepare('SELECT user_id, role FROM memberships').all();
    const rolesOf = new Map();
    for (const m of mem) { if (!rolesOf.has(m.user_id)) rolesOf.set(m.user_id, []); rolesOf.get(m.user_id).push(m.role); }
    const covered = users.filter((u) => v.otpRequiredRoles.includes(u.global_role) || (rolesOf.get(u.id) || []).some((x) => v.otpRequiredRoles.includes(x)));
    res.json({ ...v, roles: OTP_ROLES, coveredUsers: covered.length, notEnrolled: covered.filter((u) => !u.totp_enabled).length });
  });
  r.put('/settings/security', requireCentralAdmin, wrap((req, res) => {
    const roles = req.body?.otpRequiredRoles;
    if (!Array.isArray(roles)) throw bad('otpRequiredRoles 는 배열이어야 합니다.');
    const unknown = roles.filter((x) => !OTP_ROLES.includes(x));
    if (unknown.length) throw bad(`알 수 없는 역할: ${unknown.join(', ')}`);
    const value = { otpRequiredRoles: [...new Set(roles)] };
    db.prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('security', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(JSON.stringify(value), now(), req.user.id);
    audit(db, req.user, 'settings.security', { detail: value });
    res.json(value);
  }));
  return r;
}
