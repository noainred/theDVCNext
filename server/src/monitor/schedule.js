// 반복 점검 시간 — '매주 화·목 02:00부터 120분(법인 현지 시간대)' 같은 정기 작업 창. 그 시간 동안 범위 장비는 무음(이벤트는 남고 알림만 안 감).
//
// 시간대는 일정마다 IANA 이름(기본 Asia/Seoul) — 법인이 세계에 흩어져 있어 현지 시각으로 정한다. 판정은 '지금' 의 현지 요일·시각만 본다:
//   현지 요일이 고른 요일이고 시작 ≤ 지금 < 시작+길이 → 진행 중. 길이가 자정을 넘으면 전날 요일의 창이 이어진 것으로 본다(길이는 최대 24시간).
//   서머타임이 바뀌는 날에는 창이 한 시간 길거나 짧을 수 있다(현지 시계 기준).
// 범위: 장비 하나 · 태그 범위 · 법인 전체(1회성 점검 시간과 같다). 만들기·끄기·지우기는 그 법인 관리자·운영자.
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, forbidden, conflict, optStr, intId } from '../validate.js';
import { parseTagFilter } from '../tags.js';

export const MAX_SCHEDULES = 50;
export const DEFAULT_TZ = 'Asia/Seoul';
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
export const WEEKDAY_KO = ['', '월', '화', '수', '목', '금', '토', '일'];

const fmtCache = new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (fmtCache.size > 500) fmtCache.clear();
    fmtCache.set(tz, f);
  }
  return f;
}
export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { fmt(tz); return true; } catch { return false; }
}
/** at 의 현지 { weekday 1~7, minute 0~1439 } */
export function localParts(at, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { weekday: WD[p.weekday], minute: Number(p.hour) * 60 + Number(p.minute) };
}

/** 지금 진행 중인 창이면 { endsAt }(대략 — 분 단위), 아니면 null. s: { weekdays:[1..7], start_minute, duration_minutes, timezone } */
export function windowAt(s, at) {
  const { weekday, minute } = localParts(at, s.timezone);
  const days = s.weekdays;
  const end = s.start_minute + s.duration_minutes;
  const base = at - (at % 60000); // 그 분의 시작
  if (days.includes(weekday) && minute >= s.start_minute && minute < end) return { endsAt: base + (end - minute) * 60000 };
  const prev = weekday === 1 ? 7 : weekday - 1;
  if (end > 1440 && days.includes(prev) && minute < end - 1440) return { endsAt: base + (end - 1440 - minute) * 60000 };
  return null;
}

const parseDays = (col) => col.split(',').map(Number).filter((n) => n >= 1 && n <= 7);
/** 법인의 사용 중인 일정 중 지금 진행 중인 것 → activeDowntimes 와 같은 모양(가짜 id 's<id>'). */
export function activeScheduleWindows(db, corpId, at) {
  const out = [];
  for (const s of db.prepare('SELECT * FROM downtime_schedules WHERE corp_id = ? AND enabled = 1').all(corpId)) {
    const sch = { ...s, weekdays: parseDays(s.weekdays) };
    let w = null;
    try { w = windowAt(sch, at); } catch { w = null; } // 시간대를 못 읽으면(런타임 ICU 차이) 무음으로 치지 않는다
    if (w) out.push({ id: `s${s.id}`, corp_id: s.corp_id, device_id: s.device_id, include_downstream: s.include_downstream, tag_filter: s.tag_filter, starts_at: at, ends_at: w.endsAt, reason: `${s.reason || '반복 점검'} (반복)` });
  }
  return out;
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export function scheduleText(s) {
  return `매주 ${s.weekdays.map((d) => WEEKDAY_KO[d]).join('·')} ${hhmm(s.start_minute)}부터 ${s.duration_minutes}분 (${s.timezone})`;
}
const out = (s, devName, at) => {
  const sch = { ...s, weekdays: parseDays(s.weekdays) };
  let active = false;
  try { active = !!(s.enabled && windowAt(sch, at)); } catch { active = false; }
  return {
    id: s.id, deviceId: s.device_id, deviceName: devName || null, includeDownstream: !!s.include_downstream, tagFilter: s.tag_filter, scope: s.device_id ? 'device' : s.tag_filter ? 'tags' : 'corp',
    weekdays: sch.weekdays, startMinute: s.start_minute, startTime: hhmm(s.start_minute), durationMinutes: s.duration_minutes, timezone: s.timezone,
    reason: s.reason, enabled: s.enabled === 1, active, text: scheduleText(sch), createdBy: s.created_by_name, createdAt: s.created_at,
  };
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function scheduleRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  const must = (u, c) => { if (!canManageDevices(u, c.id)) throw forbidden('반복 점검 시간은 이 법인의 관리자·운영자만 바꿀 수 있습니다.'); };
  const names = (corpId) => new Map(db.prepare('SELECT d.id, d.name FROM devices d JOIN downtime_schedules s ON s.device_id = d.id WHERE s.corp_id = ?').all(corpId).map((x) => [x.id, x.name]));

  r.get('/corps/:corpId/downtime-schedules', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const at = now(); const n = names(c.id);
    res.json({ items: db.prepare('SELECT * FROM downtime_schedules WHERE corp_id = ? ORDER BY id').all(c.id).map((s) => out(s, n.get(s.device_id), at)), canManage: canManageDevices(req.user, c.id) });
  }));

  r.post('/corps/:corpId/downtime-schedules', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    must(req.user, c);
    const b = req.body || {};
    if (!Array.isArray(b.weekdays) || !b.weekdays.length) throw bad('weekdays 는 요일 번호(1=월 … 7=일) 배열입니다.');
    const days = [...new Set(b.weekdays.map((x) => intId(x, 'weekdays')))].sort();
    if (days.some((d) => d > 7)) throw bad('weekdays 는 1(월)~7(일)입니다.');
    const m = typeof b.startTime === 'string' ? b.startTime.match(TIME_RE) : null;
    if (!m) throw bad('startTime 은 HH:MM(24시간) 형식입니다.');
    const dur = b.durationMinutes;
    if (typeof dur !== 'number' || !Number.isInteger(dur) || dur < 1 || dur > 1440) throw bad('durationMinutes 는 1~1440 정수입니다.');
    const tz = b.timezone === undefined || b.timezone === '' ? DEFAULT_TZ : b.timezone;
    if (!validTz(tz)) throw bad('timezone 은 IANA 시간대 이름입니다(예: Asia/Seoul, Europe/Warsaw, America/New_York).');
    let deviceId = null;
    if (b.deviceName !== undefined && b.deviceName !== null && b.deviceName !== '') {
      const d = db.prepare('SELECT id FROM devices WHERE corp_id = ? AND name = ?').get(c.id, String(b.deviceName).slice(0, 128));
      if (!d) throw bad('이 법인에 그 이름의 장비가 없습니다.');
      deviceId = d.id;
    }
    let tagFilter = '';
    if (typeof b.tagFilter === 'string' && b.tagFilter.trim()) {
      if (deviceId) throw bad('장비와 태그 범위는 함께 지정할 수 없습니다.');
      if (b.tagFilter.length > 200) throw bad('태그 범위는 200자까지입니다.');
      const tf = parseTagFilter(b.tagFilter.trim());
      if (tf.error) throw bad(tf.error);
      tagFilter = b.tagFilter.trim().replace(/\s+/g, ' ');
    }
    const inc = b.includeDownstream === true;
    if (inc && !deviceId) throw bad('하위 장비 포함은 장비 하나를 고를 때만 쓸 수 있습니다.');
    const reason = optStr(b.reason, 200, 'reason') || '';
    if (db.prepare('SELECT COUNT(*) AS n FROM downtime_schedules WHERE corp_id = ?').get(c.id).n >= MAX_SCHEDULES) throw conflict(`반복 점검 시간은 법인당 ${MAX_SCHEDULES}개까지입니다.`);
    const at = now();
    const info = db.prepare(`INSERT INTO downtime_schedules (corp_id, device_id, tag_filter, weekdays, start_minute, duration_minutes, timezone, reason, enabled, created_by, created_by_name, created_at, include_downstream)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(c.id, deviceId, tagFilter, days.join(','), Number(m[1]) * 60 + Number(m[2]), dur, tz, reason, req.user.id, req.user.username, at, inc ? 1 : 0);
    const row = db.prepare('SELECT * FROM downtime_schedules WHERE id = ?').get(info.lastInsertRowid);
    const o = out(row, b.deviceName, at);
    audit(db, req.user, 'downtime.schedule_create', { corpId: c.id, target: b.deviceName || tagFilter || '법인 전체', detail: { text: o.text, reason } });
    res.status(201).json(o);
  }));

  r.patch('/corps/:corpId/downtime-schedules/:id(\\d+)', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const s = db.prepare('SELECT * FROM downtime_schedules WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!s) throw notFound('schedule');
    must(req.user, c);
    if (typeof req.body?.enabled !== 'boolean') throw bad('enabled 는 true/false 입니다.');
    db.prepare('UPDATE downtime_schedules SET enabled = ? WHERE id = ?').run(req.body.enabled ? 1 : 0, s.id);
    audit(db, req.user, 'downtime.schedule_update', { corpId: c.id, target: `반복 #${s.id}`, detail: { enabled: req.body.enabled } });
    res.json(out(db.prepare('SELECT * FROM downtime_schedules WHERE id = ?').get(s.id), names(c.id).get(s.device_id), now()));
  }));

  r.delete('/corps/:corpId/downtime-schedules/:id(\\d+)', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const s = db.prepare('SELECT * FROM downtime_schedules WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!s) throw notFound('schedule');
    must(req.user, c);
    db.prepare('DELETE FROM downtime_schedules WHERE id = ?').run(s.id);
    audit(db, req.user, 'downtime.schedule_delete', { corpId: c.id, target: `반복 #${s.id}` });
    res.status(204).end();
  }));

  return r;
}
