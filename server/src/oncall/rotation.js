// 당번 순번 계산(순수 함수 + 조회) — 라우터와 사건 자동 지정이 함께 쓴다. 설명은 oncall.js 머리말.
import { now } from '../db.js';

export const DAY = 86400000;

const fmtCache = new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (fmtCache.size > 500) fmtCache.clear();
    fmtCache.set(tz, f);
  }
  return f;
}
/** at 의 현지 { day: 1970-01-01 기준 일수, minute: 0~1439 } */
function local(at, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { day: Math.floor(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / DAY), minute: Number(p.hour) * 60 + Number(p.minute) };
}
export const dayOfDate = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = new Date(t);
  if (back.getUTCMonth() !== Number(m[2]) - 1 || back.getUTCDate() !== Number(m[3])) return null;
  return Math.floor(t / DAY);
};
export const dateOfDay = (d) => new Date(d * DAY).toISOString().slice(0, 10);
export const mod = (a, n) => ((a % n) + n) % n;

/**
 * 순번상 at 의 차례. rot: { members:[ids], shift_days, handoff_minute, timezone, anchor_date }
 * → { index, userId, startDate, endDate(교대하는 현지 날짜), endsAt(근사 ms) }
 */
export function rotationSlot(rot, at) {
  const n = rot.members.length;
  if (!n) return null;
  const { day, minute } = local(at, rot.timezone);
  const shiftDay = day - (minute < rot.handoff_minute ? 1 : 0); // 오늘 교대 전이면 어제 차례
  const k = Math.floor((shiftDay - dayOfDate(rot.anchor_date)) / rot.shift_days);
  const startDay = dayOfDate(rot.anchor_date) + k * rot.shift_days;
  const endDay = startDay + rot.shift_days;
  const remainMin = (endDay - day) * 1440 + (rot.handoff_minute - minute);
  return { slot: k, index: mod(k, n), userId: rot.members[mod(k, n)], startDate: dateOfDay(startDay), endDate: dateOfDay(endDay), endsAt: at - (at % 60000) + remainMin * 60000 };
}

export const rowToRot = (r) => r && ({ ...r, members: r.members.split(',').map(Number).filter((x) => Number.isInteger(x) && x > 0) });
export const candidates = (db, corpId) => db.prepare(`SELECT u.id, u.username, u.display_name AS displayName, m.role FROM memberships m JOIN users u ON u.id = m.user_id
  WHERE m.corp_id = ? AND m.role IN ('corp_admin', 'corp_operator') AND u.disabled = 0 ORDER BY u.username`).all(corpId);

/** 지금 당번 — 대신 서기가 우선. 후보가 아니게 된 사람이면 valid=false. 순번도 대신 서기도 없으면 null. */
export function currentOnCall(db, corpId, at = now()) {
  const cand = new Map(candidates(db, corpId).map((u) => [u.id, u]));
  const ov = db.prepare('SELECT * FROM oncall_overrides WHERE corp_id = ? AND starts_at <= ? AND ends_at > ? ORDER BY starts_at DESC, id DESC LIMIT 1').get(corpId, at, at);
  const rot = rowToRot(db.prepare('SELECT * FROM oncall_rotations WHERE corp_id = ?').get(corpId));
  if (ov) return { userId: ov.user_id, user: cand.get(ov.user_id) || null, valid: cand.has(ov.user_id), source: 'override', until: ov.ends_at, reason: ov.reason, autoAssign: rot ? !!rot.auto_assign : false };
  if (!rot || !rot.members.length) return null;
  let s;
  try { s = rotationSlot(rot, at); } catch { return null; } // 시간대를 못 읽으면 당번 없음으로
  return { userId: s.userId, user: cand.get(s.userId) || null, valid: cand.has(s.userId), source: 'rotation', until: s.endsAt, reason: '', autoAssign: !!rot.auto_assign };
}

/** 새 사건 담당자 자동 지정에 쓸 사용자 id — 자동 지정이 꺼졌거나 당번이 유효하지 않으면 null. */
export function autoAssignee(db, corpId, at) {
  const c = currentOnCall(db, corpId, at);
  return c && c.autoAssign && c.valid ? c.userId : null;
}

