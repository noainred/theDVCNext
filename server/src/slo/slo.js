// SLO — 가용성 목표와 오류 예산. 규칙·통계만 쓴다(외부 전송 없음).
//
//   SLI(가용성) = 정상 보고 / (정상 + 장애 보고). '모름'·보고 없음은 분모에 넣지 않는다(못 읽은 값은 정상도 장애도 아니다).
//   대상 장비 = 법인 장비 중 종류·태그 범위에 맞는 것(폐기 제외). 전 법인 SLO 는 법인마다 따로 계산한다.
//   기간(window) = 최근 N일(1시간 롤업, 롤업 보관이 35일이라 최대 30일).
//   오류 예산 = (100 − 목표)% × 기간 표본 수. 남은 예산 = 1 − 장애 표본 / 허용 장애 표본.
//   소진 속도(burn rate) = 최근 1시간·6시간 장애 비율 ÷ 허용 장애 비율(5분 롤업). 1 이면 기간 끝에 예산을 딱 다 쓰는 속도다.
//   상태: breached(가용성 < 목표) · at_risk(남은 예산 < 25% 또는 6시간 소진 속도 ≥ 6) · ok · no_data(표본 없음)
//   점검 시간(1회성·반복 일정)에 걸친 롤업 칸은 그 장비의 표본에서 뺀다(slo/maint.js — 칸 통째로, 뺀 표본 수 maintSamples 를 함께 보인다).
//   운영 상태 '점검'·vCenter 유지보수 모드는 지난 기록이 없어 빼지 못한다 — 계획된 작업은 점검 시간으로 등록한다.
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { enqueueSlo } from '../notify/notify.js';
import { maintPlan } from './maint.js';

export const WINDOWS = Object.freeze([7, 14, 30]);
const DAY = 86400000;
const KST = 9 * 3600000;

/** 법인·SLO → 대상 장비 id 집합 */
export function targetDevices(db, corpId, slo) {
  const types = slo.deviceTypes || [];
  const terms = slo.tagFilter ? parseTagFilter(slo.tagFilter).terms || [] : [];
  return new Set(db.prepare("SELECT id, type, tags FROM devices WHERE corp_id = ? AND status != 'retired'").all(corpId)
    .filter((d) => (!types.length || types.includes(d.type)) && (!terms.length || matchTags(colToTags(d.tags), terms)))
    .map((d) => d.id));
}

function sums(db, corpId, res, fromMs, toMs, ids, plan = null) {
  // 장비별로 읽어 JS 에서 대상만 더한다 — 대상 목록이 길어 IN (...) 을 만들지 않는다.
  const q = db.prepare(`SELECT device_id, SUM(up_n) AS up, SUM(down_n) AS down FROM metrics_rollup
    WHERE corp_id = ? AND res = ? AND bucket >= ? AND bucket < ? GROUP BY device_id`);
  const lo = Math.floor(fromMs / 1000); const hi = Math.ceil(toMs / 1000);
  const by = new Map();
  for (const r of q.all(corpId, res, lo, hi)) if (ids.has(r.device_id)) by.set(r.device_id, { up: r.up, down: r.down });
  // 점검 칸 빼기 — 같은 칸 범위를 쓰는 장비 묶음마다 범위별로 한 번 읽는다(칸은 묶음 안에서 이미 합쳐 두어 두 번 빼지 않는다).
  let maint = 0;
  if (plan) {
    for (const g of plan.groups(res, lo, hi)) {
      for (const [b0, b1] of g.ranges) {
        for (const r of q.all(corpId, res, b0, b1)) {
          const p = g.devices.has(r.device_id) && by.get(r.device_id);
          if (!p) continue;
          p.up -= r.up; p.down -= r.down; maint += r.up + r.down;
        }
      }
    }
  }
  let up = 0; let down = 0; const per = [];
  for (const [id, p] of by) {
    up += p.up; down += p.down;
    if (p.down > 0) per.push({ deviceId: id, up: p.up, down: p.down });
  }
  return { up, down, per, maint };
}

/** 순수 함수 — 표본 수 → 지표 */
export function sloMath({ up, down }, target, burn1h, burn6h) {
  const n = up + down;
  if (!n) return { status: 'no_data', availability: null, samples: 0, budgetRemaining: null, burn1h: null, burn6h: null };
  const availability = (100 * up) / n;
  const allowed = ((100 - target) / 100) * n;
  const budgetRemaining = allowed > 0 ? 1 - down / allowed : (down ? -Infinity : 1);
  const errRate = (s) => (s && s.up + s.down ? s.down / (s.up + s.down) : null);
  const allowedRate = (100 - target) / 100;
  const burn = (s) => { const e = errRate(s); return e === null || allowedRate <= 0 ? null : e / allowedRate; };
  const b1 = burn(burn1h); const b6 = burn(burn6h);
  const status = availability < target ? 'breached' : budgetRemaining < 0.25 || (b6 !== null && b6 >= 6) ? 'at_risk' : 'ok';
  const r = (v, d = 3) => (v === null || !Number.isFinite(v) ? v : Math.round(v * 10 ** d) / 10 ** d);
  return { status, availability: r(availability), samples: n, budgetRemaining: r(Math.max(budgetRemaining, -9.99)), burn1h: r(b1, 2), burn6h: r(b6, 2) };
}

/** SLO 하나를 한 법인에서 계산한다. detail 이면 일별 가용률·장애 기여 장비까지. */
export function evaluateSlo(db, corpId, slo, { at = Date.now(), detail = false } = {}) {
  const ids = targetDevices(db, corpId, slo);
  const from = at - slo.windowDays * DAY;
  const plan = maintPlan(db, corpId, ids, from, at);
  const win = sums(db, corpId, 3600, from, at, ids, plan);
  const b1 = sums(db, corpId, 300, at - 3600000, at, ids, plan);
  const b6 = sums(db, corpId, 300, at - 6 * 3600000, at, ids, plan);
  const out = { corpId, devices: ids.size, ...sloMath(win, slo.target, b1, b6), maintSamples: win.maint, maintDevices: plan ? plan.devices : 0 };
  if (detail) {
    const names = new Map(db.prepare('SELECT id, name, type FROM devices WHERE corp_id = ?').all(corpId).map((d) => [d.id, d]));
    out.contributors = win.per.sort((a, b) => b.down - a.down).slice(0, 10).map((p) => ({
      deviceId: p.deviceId, name: names.get(p.deviceId)?.name || '?', type: names.get(p.deviceId)?.type || '',
      downSamples: p.down, availability: Math.round((100000 * p.up) / (p.up + p.down)) / 1000, shareOfErrors: win.down ? Math.round((1000 * p.down) / win.down) / 1000 : null,
    }));
    // 일별(KST) 가용률 — 기간 첫날부터
    const rows = db.prepare(`SELECT device_id, bucket, up_n, down_n FROM metrics_rollup WHERE corp_id = ? AND res = 3600 AND bucket >= ? AND bucket < ?`)
      .all(corpId, Math.floor(from / 1000), Math.ceil(at / 1000));
    const byDay = new Map();
    for (const r of rows) {
      if (!ids.has(r.device_id) || plan?.excludes(r.device_id, 3600, r.bucket)) continue;
      const day = new Date(r.bucket * 1000 + KST).toISOString().slice(0, 10);
      const d = byDay.get(day) || { up: 0, down: 0 };
      d.up += r.up_n; d.down += r.down_n; byDay.set(day, d);
    }
    out.daily = [];
    for (let t = from; t < at + DAY; t += DAY) {
      const day = new Date(t + KST).toISOString().slice(0, 10);
      if (out.daily.length && out.daily[out.daily.length - 1].day === day) continue;
      if (day > new Date(at + KST).toISOString().slice(0, 10)) break;
      const d = byDay.get(day);
      out.daily.push({ day, availability: d && d.up + d.down ? Math.round((100000 * d.up) / (d.up + d.down)) / 1000 : null });
    }
  }
  return out;
}

const SEVERITY = { no_data: -1, ok: 0, at_risk: 1, breached: 2 };

/** 순수 함수 — 이전 상태(없으면 null) → 새 상태에서 보낼 알림(open·close·null) */
export function sloTransition(prev, next) {
  if (next === 'no_data') return null;
  if (prev === null || prev === 'no_data') return next === 'ok' ? null : 'open';
  if (SEVERITY[next] > SEVERITY[prev]) return 'open';
  if (next === 'ok' && SEVERITY[prev] > 0) return 'close';
  return null; // 미달 → 위험처럼 덜 나빠진 것은 알리지 않는다(아직 나쁨)
}

/** 모든 SLO 를 다시 계산해 상태가 바뀐 것을 기록하고 알린다(주기 작업). → { evaluated, notified } */
export function refreshSloStates(db, at = Date.now()) {
  const slos = db.prepare('SELECT s.*, c.code AS corp_code FROM slos s LEFT JOIN corporations c ON c.id = s.corp_id').all();
  if (!slos.length) return { evaluated: 0, notified: 0 };
  const corps = db.prepare("SELECT id, code FROM corporations WHERE status = 'active'").all();
  const prevRows = new Map(db.prepare('SELECT * FROM slo_states').all().map((r) => [`${r.slo_id}|${r.corp_id}`, r]));
  const up = db.prepare(`INSERT INTO slo_states (slo_id, corp_id, status, since) VALUES (?, ?, ?, ?)
    ON CONFLICT (slo_id, corp_id) DO UPDATE SET status = excluded.status, since = excluded.since`);
  let evaluated = 0; let notified = 0;
  db.exec('BEGIN');
  try {
    for (const row of slos) {
      const slo = { id: row.id, name: row.name, target: row.target, windowDays: row.window_days, deviceTypes: JSON.parse(row.device_types || '[]'), tagFilter: row.tag_filter };
      for (const c of row.corp_id === null ? corps : corps.filter((x) => x.id === row.corp_id)) {
        const r = evaluateSlo(db, c.id, slo, { at });
        if (row.corp_id === null && r.devices === 0) continue;
        evaluated += 1;
        const prev = prevRows.get(`${row.id}|${c.id}`);
        if (prev && prev.status === r.status) continue;
        up.run(row.id, c.id, r.status, at);
        const phase = sloTransition(prev ? prev.status : null, r.status);
        if (phase) notified += enqueueSlo(db, c.id, phase, { ...r, sloId: row.id, name: row.name, target: row.target, windowDays: row.window_days, corpCode: c.code }, at);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { evaluated, notified };
}
