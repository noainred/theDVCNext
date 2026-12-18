// 권한 모델 — 판정은 이 파일 하나에서만 한다(라우트에서 역할 문자열을 직접 비교하지 말 것).
//
// 전역 역할(users.global_role) — 중앙 조직
//   central_admin  : 사용자 관리 · 법인 등록 · 정책 발행 · 전 법인 현황 조회 · 감사 로그
//   central_viewer : 전 법인 현황 조회(읽기 전용)
//   none           : 중앙 권한 없음(법인 소속으로만 접근)
//
// 법인 역할(memberships.role) — 그 법인 안에서만 유효
//   corp_admin    : 데이터센터 · 장비 등록/수정/삭제, 정책 확인(ack)
//   corp_operator : 장비 등록/수정/삭제
//   corp_viewer   : 조회만
//
// 핵심 규칙(사용자 요구 2026-12-18):
//   1) 법인의 장비는 그 법인에 등록된 사용자만 관리(쓰기)한다 — central_admin 이라도 소속이 없으면 읽기만.
//   2) 사용자 관리(생성·수정·삭제·법인 소속 지정)는 중앙(central_admin)에서만 한다.
//   3) 중앙은 전 법인 현황을 보고 정책을 내린다.
//
// 응답 규약: 조회 범위 밖 법인 → 404(존재를 드러내지 않는다), 조회는 되나 쓰기 불가 → 403.

export const GLOBAL_ROLES = Object.freeze(['central_admin', 'central_viewer', 'none']);
export const CORP_ROLES = Object.freeze(['corp_admin', 'corp_operator', 'corp_viewer']);

export const isCentralAdmin = (u) => !!u && u.globalRole === 'central_admin';
export const isCentral = (u) => !!u && (u.globalRole === 'central_admin' || u.globalRole === 'central_viewer');

/** 사용자가 그 법인에서 가진 역할(없으면 null). */
export function corpRole(u, corpId) {
  if (!u || !u.memberships) return null;
  const m = u.memberships.find((x) => x.corpId === Number(corpId));
  return m ? m.role : null;
}

export function canReadCorp(u, corpId) {
  return isCentral(u) || corpRole(u, corpId) !== null;
}

/** 장비 등록·수정·삭제 — 법인 소속(corp_admin·corp_operator)만. 중앙 역할은 쓰기 권한을 주지 않는다. */
export function canManageDevices(u, corpId) {
  const r = corpRole(u, corpId);
  return r === 'corp_admin' || r === 'corp_operator';
}

/** 데이터센터 등록·수정·삭제, 정책 확인 — corp_admin 만. */
export function canManageCorp(u, corpId) {
  return corpRole(u, corpId) === 'corp_admin';
}

/** 전 법인(corpId null)·법인 단위 규칙(SLO·묶음 감시 등) 고치기 — 전 법인 것은 중앙 관리자, 법인 것은 그 법인 관리자. */
export function canEditScopedRule(u, corpId) {
  return corpId === null ? isCentralAdmin(u) : canManageCorp(u, corpId);
}

/** OTP 의무화 대상으로 고를 수 있는 역할. */
export const OTP_ROLES = Object.freeze(['central_admin', 'central_viewer', 'corp_admin', 'corp_operator', 'corp_viewer']);

/** 의무 역할(중앙 또는 어느 법인에서든)을 가졌는데 아직 OTP 를 켜지 않았으면 true — 등록 화면 말고는 막는다. */
export function needsOtpEnrollment(u, requiredRoles) {
  if (!u || u.otpEnabled || !requiredRoles?.length) return false;
  return requiredRoles.includes(u.globalRole) || (u.memberships || []).some((m) => requiredRoles.includes(m.role));
}

/** 조회 가능한 법인 id 목록(null = 전체). */
export function readableCorpIds(u) {
  if (isCentral(u)) return null;
  return (u?.memberships || []).map((m) => m.corpId);
}

// ── Express 미들웨어 ─────────────────────────────────────────────

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  next();
}

export function requireCentralAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  if (!isCentralAdmin(req.user)) return res.status(403).json({ error: 'forbidden', reason: 'central-admin-only' });
  next();
}

export function requireCentral(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'unauthorized' });
  if (!isCentral(req.user)) return res.status(403).json({ error: 'forbidden', reason: 'central-only' });
  next();
}
