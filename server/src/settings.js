// 전사 설정 — 중앙 관리자만 바꾼다. 보안(OTP 의무 역할) · 알림(플래핑 억제).
import express from 'express';
import { requireCentral, requireCentralAdmin, OTP_ROLES } from './auth/access.js';
import { audit } from './audit.js';
import { now } from './db.js';
import { wrap, bad } from './validate.js';
import { warrantySettingsOut, saveWarrantySettings, runWarrantyLookups } from './warranty/warranty.js';
import { portalUrlProblem, normalizePortalUrl, getPortalBase } from './notify/portalLink.js';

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

// 플래핑 — 같은 장비·같은 종류의 이벤트가 window 분 안에 count 번 열리면 그 뒤로는 알림을 한 번만 보내고 멈춘다. count 0 = 끔.
// vCenter 유지보수 모드 — vcMaintMute 면 유지보수 모드인 ESXi 호스트의 알림을 보내지 않는다(이벤트는 남긴다).
//   maintLongDays 일 넘게 유지보수 모드인 호스트는 '오래됨' 으로 용량 화면·아침 요약에 보인다.
export const DEFAULT_ALERTING = Object.freeze({ flapCount: 4, flapWindowMin: 60, vcMaintMute: true, maintLongDays: 3 });
const okFlapCount = (c) => Number.isInteger(c) && (c === 0 || (c >= 3 && c <= 20));
const okFlapWindow = (w) => Number.isInteger(w) && w >= 10 && w <= 1440;
const okLongDays = (d) => Number.isInteger(d) && d >= 1 && d <= 90;
export function getAlerting(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'alerting'").get();
  if (!row) return { ...DEFAULT_ALERTING };
  try {
    const v = JSON.parse(row.value);
    const c = Number(v.flapCount); const w = Number(v.flapWindowMin); const d = Number(v.maintLongDays);
    return {
      flapCount: okFlapCount(c) ? c : DEFAULT_ALERTING.flapCount,
      flapWindowMin: okFlapWindow(w) ? w : DEFAULT_ALERTING.flapWindowMin,
      vcMaintMute: typeof v.vcMaintMute === 'boolean' ? v.vcMaintMute : DEFAULT_ALERTING.vcMaintMute,
      maintLongDays: okLongDays(d) ? d : DEFAULT_ALERTING.maintLongDays,
    };
  } catch {
    console.error('[settings] alerting 값을 읽지 못해 기본값을 씁니다.');
    return { ...DEFAULT_ALERTING };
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
  r.get('/settings/alerting', requireCentral, (_req, res) => res.json({ ...getAlerting(db), defaults: DEFAULT_ALERTING }));
  // 보낸 칸만 바꾼다(나머지는 지금 값 유지) — 플래핑 카드와 유지보수 모드 카드가 따로 저장한다.
  r.put('/settings/alerting', requireCentralAdmin, wrap((req, res) => {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const value = getAlerting(db);
    if (b.flapCount !== undefined) { if (!okFlapCount(b.flapCount)) throw bad('플래핑 횟수는 0(끔) 또는 3~20 입니다.'); value.flapCount = b.flapCount; }
    if (b.flapWindowMin !== undefined) { if (!okFlapWindow(b.flapWindowMin)) throw bad('플래핑 판정 시간은 10~1440분입니다.'); value.flapWindowMin = b.flapWindowMin; }
    if (b.vcMaintMute !== undefined) { if (typeof b.vcMaintMute !== 'boolean') throw bad('vcMaintMute 는 참/거짓입니다.'); value.vcMaintMute = b.vcMaintMute; }
    if (b.maintLongDays !== undefined) { if (!okLongDays(b.maintLongDays)) throw bad('유지보수 모드 오래됨 기준은 1~90일입니다.'); value.maintLongDays = b.maintLongDays; }
    db.prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('alerting', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(JSON.stringify(value), now(), req.user.id);
    audit(db, req.user, 'settings.alerting', { detail: value });
    res.json(value);
  }));
  // 포탈 주소 — 알림 본문의 '포탈에서 보기' 링크에 쓴다. 비우면 링크 없이 보낸다.
  r.get('/settings/portal', requireCentral, (_req, res) => res.json({ baseUrl: getPortalBase(db) }));
  r.put('/settings/portal', requireCentralAdmin, wrap((req, res) => {
    const raw = req.body?.baseUrl ?? '';
    const problem = portalUrlProblem(raw);
    if (problem) throw bad(problem);
    const value = { baseUrl: normalizePortalUrl(raw) };
    db.prepare(
      `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('portal', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(JSON.stringify(value), now(), req.user.id);
    audit(db, req.user, 'settings.portal', { detail: value });
    res.json(value);
  }));
  // 벤더 보증 자동 조회 — 켜면 장비 시리얼이 벤더 API 로 나간다. 켜고 끄기·자격증명은 중앙 관리자만, 비밀은 응답에 싣지 않는다.
  r.get('/settings/warranty', requireCentral, (_req, res) => res.json(warrantySettingsOut(db)));
  r.put('/settings/warranty', requireCentralAdmin, wrap((req, res) => {
    let summary;
    try { summary = saveWarrantySettings(db, req.body || {}); } catch (e) { throw bad(e.message); }
    audit(db, req.user, 'settings.warranty', { detail: summary });
    res.json(warrantySettingsOut(db));
  }));
  r.post('/settings/warranty/run', requireCentralAdmin, wrap(async (req, res) => {
    const result = await runWarrantyLookups(db, { force: req.body?.force === true });
    if (result.skipped === 'disabled') throw bad('보증 자동 조회가 꺼져 있습니다.');
    if (result.skipped === 'running') return res.status(409).json({ error: 'conflict', message: '이미 조회 중입니다.' });
    audit(db, req.user, 'settings.warranty_run', { detail: { checked: result.checked, found: result.found, errors: result.errors } });
    res.json(result);
  }));
  return r;
}
