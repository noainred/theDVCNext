// 운영 일정 — 앞으로 N일(기본 14, 최대 31) 동안 법인에 '예정된 일' 을 한 목록으로:
//   점검 시간(1회) · 반복 점검 창(현지 시간대로 펼침) · 당번 교대 · 인증서 만료 · 용량 예측 임계 도달(추정) · 보증 만료·EOL(장비 수명 주기).
// 날짜만 있는 항목(보증·EOL)은 그날 12:00 UTC 로 둔다 — 대부분 시간대에서 같은 날짜로 보이게.
// 모두 이미 있는 표를 읽어 펼치기만 한다(새 저장 없음). 시각은 UTC ms 로 돌려주고 화면이 브라우저 시간대로 보인다.
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { now } from '../db.js';
import { wrap } from '../validate.js';
import { WEEKDAY_KO } from '../monitor/schedule.js';
import { rowToRot, rotationSlot, candidates, dayOfDate, DAY } from '../oncall/rotation.js';
import { effectiveWarrantySql } from '../warranty/warranty.js';

const MAX_ITEMS = 400;
const METRIC_KO = { cpu: 'CPU', memory: '메모리', disk: '디스크' };

const fmtCache = new Map();
function parts(at, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short' });
    if (fmtCache.size > 500) fmtCache.clear();
    fmtCache.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
}
/** 시간대 tz 의 at 시점 UTC 오프셋(ms) */
function offsetAt(at, tz) {
  const p = parts(at, tz);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - (at - (at % 1000));
}
/** 현지 날짜(일수) + 분 → UTC ms. 서머타임 경계의 없는 시각은 한 시간 앞뒤로 밀릴 수 있다(근사). */
export function zonedToUtc(day, minute, tz) {
  const naive = day * DAY + minute * 60000;
  const o1 = offsetAt(naive, tz);
  const o2 = offsetAt(naive - o1, tz);
  return naive - o2;
}
const WD = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const localDay = (at, tz) => { const p = parts(at, tz); return { day: Math.floor(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) / DAY), wd: WD[p.weekday] }; };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** → [{ at, endsAt?, type, title, detail, deviceId?, deviceName? }] 시각순 */
export function corpCalendar(db, corpId, { from = now(), days = 14 } = {}) {
  const to = from + days * DAY;
  const items = [];
  const devName = new Map(db.prepare('SELECT id, name FROM devices WHERE corp_id = ?').all(corpId).map((d) => [d.id, d.name]));
  const scopeText = (deviceId, tag) => (deviceId ? devName.get(deviceId) || `장비 #${deviceId}` : tag || '법인 전체');

  for (const d of db.prepare('SELECT * FROM downtimes WHERE corp_id = ? AND ends_at > ? AND starts_at < ?').all(corpId, from, to)) {
    items.push({ at: Math.max(d.starts_at, from), endsAt: d.ends_at, type: 'downtime', title: `점검 시간 — ${scopeText(d.device_id, d.tag_filter)}`, detail: d.reason || '', deviceId: d.device_id ?? null, ongoing: d.starts_at <= from });
  }
  for (const s of db.prepare('SELECT * FROM downtime_schedules WHERE corp_id = ? AND enabled = 1').all(corpId)) {
    const wds = s.weekdays.split(',').map(Number);
    try {
      const start = localDay(from, s.timezone).day - 1; // 전날 시작해 자정을 넘는 창까지
      for (let dd = start; dd <= start + days + 1; dd++) {
        const wd = ((dd + 3) % 7) + 1; // 1970-01-01 = 목(4)
        if (!wds.includes(wd)) continue;
        const a = zonedToUtc(dd, s.start_minute, s.timezone);
        const e = a + s.duration_minutes * 60000;
        if (e <= from || a >= to) continue;
        items.push({ at: Math.max(a, from), endsAt: e, type: 'schedule', title: `반복 점검 — ${scopeText(s.device_id, s.tag_filter)}`,
          detail: `${WEEKDAY_KO[wd]} ${hhmm(s.start_minute)} ${s.duration_minutes}분(${s.timezone})${s.reason ? ` · ${s.reason}` : ''}`, deviceId: s.device_id ?? null, ongoing: a <= from });
      }
    } catch { /* 시간대를 못 읽으면 건너뛴다 */ }
  }
  const rot = rowToRot(db.prepare('SELECT * FROM oncall_rotations WHERE corp_id = ?').get(corpId));
  if (rot && rot.members.length) {
    try {
      const names = new Map(candidates(db, corpId).map((u) => [u.id, u.username]));
      const anchor = dayOfDate(rot.anchor_date);
      let k = rotationSlot(rot, from).slot + 1;
      for (let guard = 0; guard < 40; guard++, k++) {
        const a = zonedToUtc(anchor + k * rot.shift_days, rot.handoff_minute, rot.timezone);
        if (a >= to) break;
        const uid = rot.members[((k % rot.members.length) + rot.members.length) % rot.members.length];
        items.push({ at: a, type: 'oncall', title: `당번 교대 → ${names.get(uid) || '(후보 아님)'}`, detail: `${rot.shift_days}일 순번 · ${hhmm(rot.handoff_minute)} ${rot.timezone}` });
      }
    } catch { /* 무시 */ }
  }
  for (const o of db.prepare('SELECT o.*, u.username FROM oncall_overrides o LEFT JOIN users u ON u.id = o.user_id WHERE o.corp_id = ? AND o.starts_at >= ? AND o.starts_at < ?').all(corpId, from, to)) {
    items.push({ at: o.starts_at, endsAt: o.ends_at, type: 'oncall', title: `대신 서기 — ${o.username || '?'}`, detail: o.reason || '' });
  }
  for (const c of db.prepare('SELECT device_id, not_after FROM device_tls WHERE corp_id = ? AND not_after IS NOT NULL AND not_after >= ? AND not_after < ?').all(corpId, from, to)) {
    items.push({ at: c.not_after, type: 'cert', title: `인증서 만료 — ${devName.get(c.device_id) || c.device_id}`, detail: '', deviceId: c.device_id });
  }
  for (const f of db.prepare('SELECT device_id, metric, threshold, days_to_threshold, updated_at FROM device_forecasts WHERE corp_id = ? AND days_to_threshold IS NOT NULL').all(corpId)) {
    const at = f.updated_at + f.days_to_threshold * DAY;
    if (at < from || at >= to) continue;
    items.push({ at, type: 'forecast', title: `${METRIC_KO[f.metric] || f.metric} ${f.threshold}% 도달 예상 — ${devName.get(f.device_id) || f.device_id}`, detail: '30일 추세 직선 추정', deviceId: f.device_id });
  }
  const fromDay = new Date(from).toISOString().slice(0, 10);
  const toDay = new Date(to).toISOString().slice(0, 10);
  for (const d of db.prepare(`SELECT id, name, warranty_until, eol_date FROM (SELECT v.id, v.name, ${effectiveWarrantySql('v')} AS warranty_until, v.eol_date FROM devices v WHERE v.corp_id = ?)
      WHERE warranty_until BETWEEN ? AND ? OR eol_date BETWEEN ? AND ?`).all(corpId, fromDay, toDay, fromDay, toDay)) {
    const noon = (s) => Date.parse(`${s}T12:00:00Z`);
    if (d.warranty_until && d.warranty_until >= fromDay && d.warranty_until <= toDay) items.push({ at: noon(d.warranty_until), type: 'lifecycle', title: `보증 만료 — ${d.name}`, detail: d.warranty_until, deviceId: d.id, dateOnly: true });
    if (d.eol_date && d.eol_date >= fromDay && d.eol_date <= toDay) items.push({ at: noon(d.eol_date), type: 'lifecycle', title: `EOL(지원 종료) — ${d.name}`, detail: d.eol_date, deviceId: d.id, dateOnly: true });
  }
  for (const it of items) if (it.deviceId) it.deviceName = devName.get(it.deviceId) || null;
  items.sort((a, b) => a.at - b.at);
  return { items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS };
}

/** 수명 주기 요약 — 보증 만료(지남·90일 안) · EOL(지남·180일 안) 장비 수. 날짜를 모르는 장비는 따로 센다. */
export function lifecycleSummary(db, corpId, at = now()) {
  const today = new Date(at).toISOString().slice(0, 10);
  const plus = (days) => new Date(at + days * DAY).toISOString().slice(0, 10);
  // 보증은 법인이 적은 날짜, 없으면 벤더 조회값(warranty/warranty.js).
  const q = (sql, ...a) => db.prepare(`SELECT COUNT(*) AS n FROM (SELECT ${effectiveWarrantySql('v')} AS warranty_until, v.eol_date FROM devices v WHERE v.corp_id = ?) WHERE ${sql}`).get(corpId, ...a).n;
  return {
    warrantyExpired: q("warranty_until != '' AND warranty_until < ?", today),
    warrantySoon: q("warranty_until >= ? AND warranty_until <= ?", today, plus(90)),
    warrantyUnknown: q("warranty_until = ''"),
    eolPassed: q("eol_date != '' AND eol_date < ?", today),
    eolSoon: q("eol_date >= ? AND eol_date <= ?", today, plus(180)),
  };
}

export function calendarRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.get('/corps/:corpId/calendar', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const days = Math.min(Math.max(Math.trunc(Number(req.query.days)) || 14, 1), 31);
    const t = now();
    res.json({ from: t, days, ...corpCalendar(db, c.id, { from: t, days }), lifecycle: lifecycleSummary(db, c.id, t) });
  }));
  return r;
}
