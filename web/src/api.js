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
/** 이벤트 값의 단위 — 서버 notify.valueUnit 과 같다. */
export const valueUnit = (kind) => (kind === 'breach:latency' ? 'ms' : kind === 'cert' || kind === 'forecast' ? '일' : kind === 'port' || kind === 'check' || kind === 'appliance' ? '개' : kind === 'port_errors' || kind === 'log' || kind === 'vcalarm' || kind === 'bmclog' ? '건' : '%');
/** 이벤트 값 표기 — 인증서는 '남은 N일 / 경고 M일'. */
export function eventValueText(e) {
  if (e.value == null) return e.kind === 'datastore' ? '접근 불가' : '—';
  const u = valueUnit(e.kind);
  const v = Math.round(e.value * 10) / 10;
  if (e.kind === 'cert') return v < 0 ? `${-v}일 지남` : `${v}일 남음${e.threshold != null ? ` / 경고 ${e.threshold}일` : ''}`;
  if (e.kind === 'forecast') return `${v}일 뒤 가득 참${e.threshold != null ? ` / 예고 ${e.threshold}일` : ''}`;
  return `${v}${u}${e.threshold != null ? ` / ${e.threshold}${u}` : ''}`;
}
export const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('ko-KR') : '—');

export const ACTIONS = {
  'auth.login': '로그인', 'auth.login_failed': '로그인 실패', 'auth.password_changed': '비밀번호 변경', 'auth.otp_enabled': 'OTP 등록', 'auth.otp_disabled': 'OTP 해제', 'auth.otp_failed': 'OTP 실패', 'session.revoke': '세션 끊기', 'session.revoke_others': '다른 세션 모두 끊기', 'session.revoke_user': '사용자 세션 끊기', 'user.otp_reset': 'OTP 초기화', 'settings.security': '보안 설정 변경', 'settings.alerting': '플래핑 억제 설정', 'settings.portal': '알림 포탈 주소', 'settings.warranty': '보증 자동 조회 설정', 'settings.warranty_run': '보증 조회 실행', 'settings.backup': '백업 설정', 'backup.create': 'DB 백업', 'device.conn_test': '연결 시험 요청', 'apikey.create': 'API 키 발급', 'apikey.revoke': 'API 키 폐기', 'slo.create': 'SLO 생성', 'baseline.create': '버전 기준선 생성', 'baseline.update': '버전 기준선 수정', 'baseline.delete': '버전 기준선 삭제', 'slo.update': 'SLO 수정', 'slo.delete': 'SLO 삭제',
  'user.create': '사용자 생성', 'user.update': '사용자 수정', 'user.memberships': '법인 소속 변경', 'user.delete': '사용자 삭제',
  'check.create': '서비스 점검 추가', 'check.update': '서비스 점검 수정', 'check.delete': '서비스 점검 삭제', 'corp.create': '법인 등록', 'corp.update': '법인 수정', 'corp.delete': '법인 삭제',
  'datacenter.create': '데이터센터 등록', 'datacenter.update': '데이터센터 수정', 'datacenter.delete': '데이터센터 삭제',
  'device.create': '장비 등록', 'device.bulk_update': '장비 일괄 수정', 'incident.assign': '사건 담당자 지정', 'oncall.rotation': '당번 순번 변경', 'oncall.override': '당번 대신 서기', 'oncall.override_delete': '당번 대신 서기 삭제', 'downtime.schedule_create': '반복 점검 시간 추가', 'downtime.schedule_update': '반복 점검 시간 켜기·끄기', 'downtime.schedule_delete': '반복 점검 시간 삭제', 'incident.ack': '사건 확인', 'incident.note': '사건 메모', 'incident.note_delete': '사건 메모 삭제', 'device.update': '장비 수정', 'device.delete': '장비 삭제', 'device.import': 'CSV 가져오기', 'device.fix_applied': '수정 제안 적용',
  'transfer.request': '장비 이관 요청', 'transfer.accept': '장비 이관 수락', 'transfer.reject': '장비 이관 거절', 'transfer.cancel': '장비 이관 취소',
  'policy.create': '정책 발행', 'policy.update': '정책 수정', 'policy.delete': '정책 삭제', 'policy.ack': '정책 확인',
  'agent.create': '엣지 토큰 발급', 'event.ack': '이벤트 확인', 'event.note': '조치 기록', 'runbook.create': '대응 가이드 등록', 'runbook.update': '대응 가이드 수정', 'runbook.delete': '대응 가이드 삭제', 'downtime.create': '점검 시간 지정', 'downtime.cancel': '점검 시간 취소', 'notify.create': '알림 채널 생성', 'notify.update': '알림 채널 수정', 'notify.delete': '알림 채널 삭제', 'notify.test': '알림 시험 발송', 'agent.revoke': '엣지 토큰 폐기',
};
export const actionLabel = (a) => ACTIONS[a] || a;
