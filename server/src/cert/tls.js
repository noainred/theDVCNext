// 인증서 저장 행 해석 — 장비 상세(routes/corps.js)와 인증서 현황(cert/certs.js)이 함께 쓴다.
import { now } from '../db.js';

const DAY = 86400000;

/** 저장 행 → 응답(깨진 JSON 이면 null — 원문을 싣지 않는다). */
export function tlsOut(row, at = now()) {
  if (!row) return null;
  let d;
  try { d = JSON.parse(row.data); } catch { return null; }
  const daysLeft = row.not_after == null ? null : Math.floor(((row.not_after - at) / DAY) * 10) / 10;
  return { ...d, daysLeft, checkedAt: row.observed_at };
}

/** 상태 분류 — expired · expiring(경고 날수 이하) · ok · error(못 읽음) */
export function certState(t, warnDays) {
  if (!t || t.error || t.daysLeft == null) return 'error';
  if (t.daysLeft < 0) return 'expired';
  if (warnDays > 0 && t.daysLeft <= warnDays) return 'expiring';
  return 'ok';
}

