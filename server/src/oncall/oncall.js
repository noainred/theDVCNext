// 당번(on-call) — 법인마다 순번 하나 + 대신 서기(override). 지금 당번을 사건 담당자로 자동 지정할 수 있다.
//
// 순번 계산은 '현지 달력' 기준: anchor_date(현지 날짜)의 handoff 시각에 members[0] 이 시작하고 shift_days 마다 다음 사람으로 넘긴다.
//   현지 날짜 차이로 세므로 서머타임이 바뀌어도 교대 시각은 현지 시계로 같다(남은 시간 표시는 그날 한 시간 어긋날 수 있다 — 근사).
// 당번 후보는 그 법인의 관리자·운영자(비활성 제외). 순번에 있던 사람이 소속에서 빠지면 그 차례는 '비어 있음' 으로 보이고 자동 지정하지 않는다.
// 권한: 순번 정하기 = 법인 관리자(canManageCorp), 대신 서기 추가·삭제 = 법인 관리자·운영자(canManageDevices), 조회 = 조회 권한 전부.
import express from 'express';
import { requireAuth, canManageDevices, canManageCorp } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, forbidden, optStr, intId } from '../validate.js';
import { validTz, DEFAULT_TZ } from '../monitor/schedule.js';
import { DAY, dayOfDate, dateOfDay, mod, rowToRot, rotationSlot, candidates, currentOnCall } from './rotation.js';

export const MAX_MEMBERS = 30;
export const MAX_OVERRIDE_DAYS = 31;
const UPCOMING = 8;

function view(db, corpId, user, at) {
  const cand = candidates(db, corpId);
  const byId = new Map(cand.map((u) => [u.id, u]));
  const userName = db.prepare('SELECT username FROM users WHERE id = ?');
  const nameOf = (id) => byId.get(id)?.username ?? userName.get(id)?.username ?? null; // 후보에서 빠진 사람도 이름은 보여 준다(valid=false)
  const rot = rowToRot(db.prepare('SELECT * FROM oncall_rotations WHERE corp_id = ?').get(corpId));
  let upcoming = [];
  if (rot && rot.members.length) {
    try {
      const s0 = rotationSlot(rot, at);
      const a0 = dayOfDate(rot.anchor_date);
      upcoming = Array.from({ length: Math.min(UPCOMING, Math.max(rot.members.length, 4)) }, (_, i) => {
        const k = s0.slot + i;
        const uid = rot.members[mod(k, rot.members.length)];
        return { startDate: dateOfDay(a0 + k * rot.shift_days), endDate: dateOfDay(a0 + (k + 1) * rot.shift_days), userId: uid, username: nameOf(uid), valid: byId.has(uid), current: i === 0 };
      });
    } catch { upcoming = []; }
  }
  const cur = currentOnCall(db, corpId, at);
  const overrides = db.prepare('SELECT * FROM oncall_overrides WHERE corp_id = ? AND ends_at > ? ORDER BY starts_at LIMIT 50').all(corpId, at).map((o) => ({
    id: o.id, userId: o.user_id, username: nameOf(o.user_id),
    valid: byId.has(o.user_id), startsAt: o.starts_at, endsAt: o.ends_at, reason: o.reason, createdBy: o.created_by, active: o.starts_at <= at,
  }));
  return {
    rotation: rot ? {
      members: rot.members.map((id) => ({ id, username: nameOf(id), valid: byId.has(id) })), shiftDays: rot.shift_days,
      handoffTime: `${String(Math.floor(rot.handoff_minute / 60)).padStart(2, '0')}:${String(rot.handoff_minute % 60).padStart(2, '0')}`,
      timezone: rot.timezone, anchorDate: rot.anchor_date, autoAssign: !!rot.auto_assign, updatedBy: rot.updated_by, updatedAt: rot.updated_at,
    } : null,
    current: cur ? { userId: cur.userId, username: cur.user?.username ?? nameOf(cur.userId), valid: cur.valid, source: cur.source, until: cur.until, reason: cur.reason } : null,
    upcoming, overrides,
    candidates: canManageDevices(user, corpId) ? cand : [],
    canEditRotation: canManageCorp(user, corpId), canOverride: canManageDevices(user, corpId),
  };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function oncallRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/corps/:corpId/oncall', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    res.json(view(db, c.id, req.user, now()));
  }));

  /** 순번 정하기 — body { members:[userId], shiftDays 1~14, handoffTime 'HH:MM', timezone, anchorDate 'YYYY-MM-DD', autoAssign } · members 가 빈 배열이면 순번을 지운다. */
  r.put('/corps/:corpId/oncall/rotation', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    if (!canManageCorp(req.user, c.id)) throw forbidden('당번 순번은 이 법인의 관리자만 정할 수 있습니다.');
    const b = req.body || {};
    if (!Array.isArray(b.members)) throw bad('members 는 사용자 id 배열입니다.');
    if (!b.members.length) {
      db.prepare('DELETE FROM oncall_rotations WHERE corp_id = ?').run(c.id);
      audit(db, req.user, 'oncall.rotation', { corpId: c.id, target: '당번 순번', detail: { cleared: true } });
      return res.json(view(db, c.id, req.user, now()));
    }
    if (b.members.length > MAX_MEMBERS) throw bad(`순번은 ${MAX_MEMBERS}명까지입니다.`);
    const ids = b.members.map((x) => intId(x, 'members'));
    if (new Set(ids).size !== ids.length) throw bad('같은 사람을 순번에 두 번 넣을 수 없습니다.');
    const cand = new Set(candidates(db, c.id).map((u) => u.id));
    if (!ids.every((id) => cand.has(id))) throw bad('당번은 이 법인의 관리자·운영자(활성)만 될 수 있습니다.');
    const shift = Number(b.shiftDays);
    if (!Number.isInteger(shift) || shift < 1 || shift > 14) throw bad('교대 주기는 1~14일입니다.');
    const hm = HHMM.exec(String(b.handoffTime || ''));
    if (!hm) throw bad('교대 시각은 HH:MM 입니다.');
    const tz = b.timezone === undefined || b.timezone === '' ? DEFAULT_TZ : String(b.timezone);
    if (!validTz(tz)) throw bad('시간대(IANA 이름)를 읽을 수 없습니다. 예: Asia/Seoul');
    if (dayOfDate(b.anchorDate) === null) throw bad('시작 날짜는 YYYY-MM-DD 입니다.');
    if (b.autoAssign !== undefined && typeof b.autoAssign !== 'boolean') throw bad('autoAssign 은 true/false 입니다.');
    const auto = b.autoAssign === undefined ? 1 : b.autoAssign ? 1 : 0;
    db.prepare(`INSERT INTO oncall_rotations (corp_id, members, shift_days, handoff_minute, timezone, anchor_date, auto_assign, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(corp_id) DO UPDATE SET members = excluded.members, shift_days = excluded.shift_days,
      handoff_minute = excluded.handoff_minute, timezone = excluded.timezone, anchor_date = excluded.anchor_date, auto_assign = excluded.auto_assign,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(c.id, ids.join(','), shift, Number(hm[1]) * 60 + Number(hm[2]), tz, b.anchorDate, auto, req.user.username, now());
    audit(db, req.user, 'oncall.rotation', { corpId: c.id, target: '당번 순번', detail: { members: ids.length, shiftDays: shift, handoff: b.handoffTime, tz, autoAssign: !!auto } });
    res.json(view(db, c.id, req.user, now()));
  }));

  /** 대신 서기 — body { userId, startsAt, endsAt(ms), reason } · 최대 31일, 끝이 지금보다 뒤. */
  r.post('/corps/:corpId/oncall/overrides', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    if (!canManageDevices(req.user, c.id)) throw forbidden('대신 서기는 이 법인의 관리자·운영자만 정할 수 있습니다.');
    const b = req.body || {};
    const uid = intId(b.userId, 'userId');
    if (!candidates(db, c.id).some((u) => u.id === uid)) throw bad('당번은 이 법인의 관리자·운영자(활성)만 될 수 있습니다.');
    const s = Number(b.startsAt); const e = Number(b.endsAt);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw bad('시작·끝 시각이 올바르지 않습니다.');
    if (e - s > MAX_OVERRIDE_DAYS * DAY) throw bad(`대신 서기는 한 번에 ${MAX_OVERRIDE_DAYS}일까지입니다.`);
    const t = now();
    if (e <= t) throw bad('이미 지난 기간입니다.');
    if (s > t + 365 * DAY) throw bad('1년 안의 기간만 정할 수 있습니다.');
    const reason = optStr(b.reason, 200, 'reason') || '';
    const id = db.prepare('INSERT INTO oncall_overrides (corp_id, user_id, starts_at, ends_at, reason, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, uid, Math.trunc(s), Math.trunc(e), reason, req.user.username, t).lastInsertRowid;
    const name = db.prepare('SELECT username FROM users WHERE id = ?').get(uid).username;
    audit(db, req.user, 'oncall.override', { corpId: c.id, target: name, detail: { id: Number(id), startsAt: s, endsAt: e, reason } });
    res.status(201).json(view(db, c.id, req.user, now()));
  }));

  r.delete('/corps/:corpId/oncall/overrides/:id(\\d+)', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const o = db.prepare('SELECT * FROM oncall_overrides WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!o) throw notFound('override');
    if (!canManageDevices(req.user, c.id)) throw forbidden('대신 서기는 이 법인의 관리자·운영자만 정할 수 있습니다.');
    db.prepare('DELETE FROM oncall_overrides WHERE id = ?').run(o.id);
    audit(db, req.user, 'oncall.override_delete', { corpId: c.id, target: db.prepare('SELECT username FROM users WHERE id = ?').get(o.user_id)?.username || String(o.user_id), detail: { id: o.id } });
    res.json(view(db, c.id, req.user, now()));
  }));
  return r;
}
