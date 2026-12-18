// 알림 본문의 포탈 바로가기 — 중앙 관리자가 정한 포탈 주소(settings 'portal')가 있을 때만 링크를 붙인다.
//
//   알림을 받는 사람이 채팅에서 바로 그 이벤트의 대응 가이드·사건·SLO 화면으로 가게 한다. 주소를 정하지 않으면 지금처럼 링크 없이 보낸다
//   (서버는 자기가 바깥에서 어떤 주소로 보이는지 모른다 — 역방향 프록시·DNS 이름은 운영자만 안다).
//   주소는 http(s) 만, 계정·질의·조각 없이, Slack 링크 문법을 깨는 문자(<>|) 와 공백 없이 받는다.

export const PORTAL_URL_MAX = 200;

/** 저장 전 검사 — 문제가 있으면 한국어 사유, 없으면 null. 빈 값은 '링크 끔' 이라 문제가 아니다. */
export function portalUrlProblem(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') return '포탈 주소는 문자열이어야 합니다.';
  const s = raw.trim();
  if (s.length > PORTAL_URL_MAX) return `포탈 주소는 ${PORTAL_URL_MAX}자 이하여야 합니다.`;
  if (/[\s<>|"'`\\]/.test(s)) return '포탈 주소에 공백이나 < > | " \' ` \\ 문자는 쓸 수 없습니다.';
  let u;
  try { u = new URL(s); } catch { return '포탈 주소 형식이 아닙니다(예: https://dvc.example.com).'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '포탈 주소는 http:// 또는 https:// 로 시작해야 합니다.';
  if (u.username || u.password) return '포탈 주소에 계정 정보를 넣을 수 없습니다.';
  if (u.search || u.hash || s.includes('?') || s.includes('#')) return '포탈 주소에는 ? 나 # 뒤 부분을 넣지 않습니다(화면 경로는 알림마다 붙입니다).';
  return null;
}

/** 검사를 통과한 주소를 저장 형태로 — 앞뒤 공백·끝 '/' 를 뗀다(선형). 빈 값은 ''. */
export function normalizePortalUrl(raw) {
  if (raw == null) return '';
  let s = String(raw).trim().slice(0, PORTAL_URL_MAX);
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** 저장된 포탈 주소 — 없거나 깨졌으면 ''(링크 없이 보낸다). */
export function getPortalBase(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'portal'").get();
  if (!row) return '';
  try {
    const v = JSON.parse(row.value);
    const base = typeof v.baseUrl === 'string' ? v.baseUrl : '';
    return portalUrlProblem(base) ? '' : normalizePortalUrl(base);
  } catch {
    console.error('[settings] portal 값을 읽지 못해 알림에 링크를 붙이지 않습니다.');
    return '';
  }
}

/** 화면 경로(#/ 뒤 부분, 예 'corps/1/events/9')를 완전한 주소로. 주소가 없으면 null. */
export function portalLink(base, route) {
  if (!base) return null;
  return `${base}/#/${String(route || '').replace(/^\/+/, '')}`;
}

/** 본문에 링크를 붙인다 — Slack 은 <주소|글>, Teams 는 마크다운 링크, 일반(JSON)은 link 필드. 링크가 없으면 그대로. */
export function withLink(format, payload, link) {
  if (!link || !payload) return payload;
  if (format === 'slack') return { ...payload, text: `${payload.text}\n<${link}|포탈에서 보기>` };
  if (format === 'teams') return { ...payload, text: `${payload.text}\n\n[포탈에서 보기](${link})` };
  return { ...payload, link };
}

/** 이벤트·사건 등 알림 대상 → 화면 경로. */
export const routes = Object.freeze({
  event: (corpId, eventId) => `corps/${corpId}/events/${eventId}`,
  incident: (corpId, incidentId) => `corps/${corpId}/incidents/${incidentId}`,
  slo: (corpId, sloId) => `slos/${sloId}?corpId=${corpId}`,
  policy: (corpId) => `corps/${corpId}/policies`,
  agents: () => 'edges',
  service: (serviceId) => `compute/services?svc=${serviceId}`,
  events: () => 'events',
  explore: (q) => `explore?${Object.entries(q).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`,
  home: () => '',
});
