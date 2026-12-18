// 서비스 SLO — 서비스 상태 기록(service_status_seg, #109)으로 가용성·오류 예산을 낸다.
// 수식은 slo/slo.js 의 sloMath 하나를 같이 쓴다(장비 SLO 와 판정 코어가 같다).
//
//   가용 = 정상·주의(서비스는 돌아가는 중) · 불가 = 문제.
//   기록 없음(포탈 멈춤·수집 공백)은 분모에 넣지 않는다 — 못 읽은 시간은 정상도 장애도 아니다.
//   표본 = 1분. 기간 = 최근 7·14·30일(상태 기록 보관이 30일). 소진 속도 = 최근 1시간·6시간 문제 비율 ÷ 허용 비율.
//   coverage = 기록이 있는 시간 ÷ 기간 — 새로 만든 서비스는 기록이 짧아 가용성이 쉽게 출렁인다(화면에 함께 보인다).
//   점검 시간(구간 maint = 1, maint.js)은 가용·불가 어느 쪽에도 넣지 않는다 — maintMinutes 로 따로 보인다(기록은 있으므로 coverage 에는 든다).
//   장비 SLO(slo/slo.js)는 아직 점검 시간도 그대로 센다.
import { sloMath, sloTransition } from '../slo/slo.js';
import { enqueueSlo } from '../notify/notify.js';
import { tx } from '../db.js';

export const SLO_DAYS = Object.freeze([7, 14, 30]);
const DAY = 86400000;
const HOUR = 3600000;
const MIN = 60000;
const KST = 9 * HOUR;

export const sloDaysOf = (r) => (SLO_DAYS.includes(r.slo_days) ? r.slo_days : 30);

/** 구간 목록 → [from, to) 안 가용·불가·점검 ms(점검 구간은 상태와 관계없이 maint 에만) */
export function msIn(segs, from, to) {
  const m = { good: 0, bad: 0, maint: 0 };
  for (const g of segs) {
    const a = Math.max(g.s, from);
    const b = Math.min(g.e, to);
    if (b <= a) continue;
    if (g.maint) m.maint += b - a;
    else if (g.status === 'bad') m.bad += b - a; else m.good += b - a;
  }
  return m;
}
const toSamples = (m) => ({ up: Math.round(m.good / MIN), down: Math.round(m.bad / MIN) });

/** 일별(KST) 가용률 — 기간 첫날부터 오늘까지. 기록이 없는 날은 null. */
function dailyOf(segs, from, at) {
  const out = [];
  const dayStart = (ms) => Math.floor((ms + KST) / DAY) * DAY - KST;
  for (let d = dayStart(from); d < at; d += DAY) {
    const m = msIn(segs, Math.max(d, from), Math.min(d + DAY, at));
    const n = m.good + m.bad;
    out.push({ day: new Date(d + KST).toISOString().slice(0, 10), availability: n ? Math.round((100000 * m.good) / n) / 1000 : null });
  }
  return out;
}

/**
 * rows: services 행(id, slo_target, slo_days). 목표가 없는 서비스는 건너뛴다.
 * → Map(id → { target, days, status, availability, budgetRemaining, burn1h, burn6h, minutes, badMinutes, allowedMinutes, coverage, daily? })
 */
export function serviceSlos(db, rows, at = Date.now(), { daily = false } = {}) {
  const out = new Map();
  const list = rows.filter((r) => r.slo_target !== null && r.slo_target !== undefined);
  if (!list.length) return out;
  const maxDays = Math.max(...list.map(sloDaysOf));
  const segs = new Map(list.map((r) => [r.id, []]));
  const q = db.prepare(`SELECT service_id AS id, status, maint, start_at AS s, end_at AS e FROM service_status_seg
    WHERE service_id IN (SELECT value FROM json_each(?)) AND end_at >= ? AND start_at <= ? ORDER BY start_at`);
  for (const g of q.all(JSON.stringify(list.map((r) => r.id)), at - maxDays * DAY, at)) segs.get(g.id).push(g);
  for (const r of list) {
    const days = sloDaysOf(r);
    const from = at - days * DAY;
    const s = segs.get(r.id);
    const win = msIn(s, from, at);
    const n = toSamples(win);
    const { samples, ...m } = sloMath(n, r.slo_target, toSamples(msIn(s, at - HOUR, at)), toSamples(msIn(s, at - 6 * HOUR, at)));
    const res = {
      target: r.slo_target, days, ...m,
      minutes: samples, badMinutes: n.down, maintMinutes: Math.round(win.maint / MIN),
      allowedMinutes: Math.round(((100 - r.slo_target) / 100) * samples),
      coverage: Math.round((1000 * (win.good + win.bad + win.maint)) / (days * DAY)) / 1000,
    };
    if (daily) res.daily = dailyOf(s, from, at);
    out.set(r.id, res);
  }
  return out;
}

/** 입력 — null·'' = 목표 없음. 90 이상 100 미만, 소수 셋째 자리까지(장비 SLO 와 같은 규칙, 하한만 서비스에 맞게 90). */
export function sloTargetOf(v, bad) {
  if (v === null || v === '') return null;
  const t = Number(v);
  if (typeof v === 'boolean' || !Number.isFinite(t) || t < 90 || t >= 100) throw bad('가용성 목표(sloTarget)는 90 이상 100 미만(%)이거나 비워 둡니다. 예: 99.9');
  if (Math.round(t * 1000) !== t * 1000) throw bad('가용성 목표는 소수 셋째 자리까지입니다.');
  return t;
}
export function sloDaysInput(v, bad) {
  const n = Number(v);
  if (!SLO_DAYS.includes(n)) throw bad('SLO 기간(sloDays)은 7·14·30 중 하나입니다.');
  return n;
}

/**
 * 서비스 SLO 상태 알림 — 주기 작업(장비 SLO 와 같은 5분 틱). 판정이 바뀌면 services.slo_status·slo_since 에 적고,
 * 나빠짐/회복을 장비 SLO 와 같은 규칙(sloTransition)·같은 알림 종류(slo)로 보낸다. 링크는 서비스 상세.
 * 목표·기간을 바꾸면 PATCH 가 slo_status 를 비워 다음 판정을 '처음' 으로 본다(이미 나쁘면 한 번 알림).
 */
export function refreshServiceSloStates(db, at = Date.now()) {
  const rows = db.prepare(`SELECT s.id, s.corp_id, s.name, s.slo_target, s.slo_days, s.slo_status, c.code AS corp_code FROM services s
    JOIN corporations c ON c.id = s.corp_id WHERE s.slo_target IS NOT NULL AND c.status = 'active'`).all();
  if (!rows.length) return { evaluated: 0, notified: 0 };
  const res = serviceSlos(db, rows, at);
  const set = db.prepare('UPDATE services SET slo_status = ?, slo_since = ? WHERE id = ?');
  let notified = 0;
  tx(db, () => {
    for (const r of rows) {
      const x = res.get(r.id);
      if (!x || r.slo_status === x.status) continue;
      set.run(x.status, at, r.id);
      const phase = sloTransition(r.slo_status ?? null, x.status);
      if (phase) notified += enqueueSlo(db, r.corp_id, phase, { ...x, serviceId: r.id, name: `서비스 ${r.name}`, windowDays: x.days, corpCode: r.corp_code }, at);
    }
  });
  return { evaluated: rows.length, notified };
}

/**
 * 기간 [from, to) 서비스별 가용성(주간 리포트용) — 같은 규칙(정상·주의 = 가용, 문제 = 불가, 기록 없음·점검 시간 뺌).
 * ids → Map(id → { availability|null, badMinutes, maintMinutes, coverage }). 상태 기록 보관(30일)을 넘는 기간은 기록이 없어 null.
 */
export function serviceAvailabilityIn(db, ids, from, to) {
  const out = new Map(ids.map((id) => [id, []]));
  if (!ids.length || to <= from) return new Map(ids.map((id) => [id, { availability: null, badMinutes: 0, maintMinutes: 0, coverage: 0 }]));
  for (const g of db.prepare(`SELECT service_id AS id, status, maint, start_at AS s, end_at AS e FROM service_status_seg
      WHERE service_id IN (SELECT value FROM json_each(?)) AND end_at >= ? AND start_at <= ?`).all(JSON.stringify(ids), from, to)) out.get(g.id).push(g);
  return new Map(ids.map((id) => {
    const m = msIn(out.get(id), from, to);
    const n = m.good + m.bad;
    return [id, { availability: n ? Math.round((100000 * m.good) / n) / 1000 : null, badMinutes: Math.round(m.bad / MIN), maintMinutes: Math.round(m.maint / MIN), coverage: Math.round((1000 * (n + m.maint)) / (to - from)) / 1000 }];
  }));
}
