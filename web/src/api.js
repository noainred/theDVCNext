// API 호출 — 세션은 httpOnly 쿠키로 오간다(토큰을 브라우저 저장소에 두지 않는다).
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.message || body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

export const get = (u) => api('GET', u);
export const post = (u, b = {}) => api('POST', u, b);
export const patch = (u, b) => api('PATCH', u, b);
export const put = (u, b) => api('PUT', u, b);
export const del = (u) => api('DELETE', u);

export const LABEL = {
  central_admin: '중앙 관리자', central_viewer: '중앙 조회자', none: '법인 사용자',
  corp_admin: '법인 관리자', corp_operator: '법인 운영자', corp_viewer: '법인 조회자',
  vcenter: 'vCenter', esxi_host: 'ESXi 호스트', server: '서버', storage: '스토리지', network: '네트워크', san_switch: 'SAN 스위치', other: '기타',
  naming: '이름 규칙', required_fields: '필수 항목', monitoring: '감시 설정',
  enforce: '강제(등록 거부)', audit: '감사(위반 집계)',
  active: '운영', maintenance: '점검', retired: '폐기', inactive: '비활성',
};
export const label = (k) => LABEL[k] || k;
export const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR') : '—');
