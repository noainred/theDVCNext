// 클러스터 여유가 바닥나는 날 — '호스트 1대가 빠져도 버티는가(N+1)' 가 100% 에 닿는 날을 하루 최고값의 직선으로 추정한다.
//
//   기록: 보고마다 cluster_daily 에 그날(KST) CPU·메모리 N+1 최고값(못 읽은 값은 덮지 않음, 120일).
//   예측: 최근 30일 중 7일 이상 있고, 하루 +0.05%p 넘게 늘며, 직선이 잘 맞는(R² ≥ 0.5) 자원만. 지금 값(직선의 오늘 값)이 100 미만일 때
//         (100 − 지금) ÷ 기울기 일. CPU·메모리 중 먼저 닿는 쪽 하나를 남긴다. 이미 100 이상이면 예측이 아니라 지금 'N+1 초과' 라 남기지 않는다.
//   데이터스토어 예측(datastore/datastores.js)과 같은 규칙·주기(인사이트 10분)이고, vCenter 장비의 예고 이벤트(forecast)에 'cl:<이름>' 으로 함께 싣는다.
import { linreg } from '../insight/insights.js';

const DAY = 86400000;
export const DAILY_KEEP_DAYS = 120;
export const FORECAST_DAYS = 30;
const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const dayNum = (s) => Date.parse(`${s}T00:00:00+09:00`) / DAY;

/** 보고 반영용 — 호출 쪽 트랜잭션 안에서(clusterWriter 와 같이). items: 정제·판정된 클러스터 */
export function clusterDailyWriter(db) {
  const up = db.prepare(`INSERT INTO cluster_daily (vcenter_id, cl_key, day, cpu_n1, mem_n1) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (vcenter_id, cl_key, day) DO UPDATE SET
      cpu_n1 = CASE WHEN excluded.cpu_n1 IS NULL THEN cpu_n1 WHEN cpu_n1 IS NULL OR excluded.cpu_n1 > cpu_n1 THEN excluded.cpu_n1 ELSE cpu_n1 END,
      mem_n1 = CASE WHEN excluded.mem_n1 IS NULL THEN mem_n1 WHEN mem_n1 IS NULL OR excluded.mem_n1 > mem_n1 THEN excluded.mem_n1 ELSE mem_n1 END`);
  const prune = db.prepare('DELETE FROM cluster_daily WHERE vcenter_id = ? AND day < ?');
  return (vcenterId, items, at) => {
    const day = ymd(at);
    for (const c of items) if (c.cpuN1 !== null || c.memN1 !== null) up.run(vcenterId, c.key, day, c.cpuN1, c.memN1);
    prune.run(vcenterId, ymd(at - DAILY_KEEP_DAYS * DAY));
  };
}

/** 순수 함수 — 점 [[일, 값]] → 예측 | null */
export function fitRunway(pts, today) {
  if (pts.length < 7) return null;
  const fit = linreg(pts);
  if (!fit || fit.slope <= 0.05 || fit.r2 < 0.5) return null;
  const current = fit.intercept + fit.slope * today;
  if (current >= 100) return null;
  return { current: Math.round(current * 10) / 10, slopePerDay: Math.round(fit.slope * 100) / 100, r2: Math.round(fit.r2 * 100) / 100, days: pts.length,
    daysToFull: Math.round(((100 - current) / fit.slope) * 10) / 10, lastDay: Math.max(...pts.map((p) => p[0])) };
}

/** 법인 하나 — 지금 있는 클러스터만(폐기된 vCenter 제외). → [{ vcenterId, key, name, resource, current, slopePerDay, r2, days, daysToFull, lastDay }] */
export function computeClusterForecasts(db, corpId, at = Date.now()) {
  const since = ymd(at - FORECAST_DAYS * DAY);
  const rows = db.prepare(`SELECT y.vcenter_id, y.cl_key, y.day, y.cpu_n1, y.mem_n1, c.name FROM cluster_daily y
    JOIN clusters c ON c.vcenter_id = y.vcenter_id AND c.cl_key = y.cl_key JOIN devices v ON v.id = y.vcenter_id
    WHERE c.corp_id = ? AND v.status != 'retired' AND y.day >= ? ORDER BY y.vcenter_id, y.cl_key, y.day`).all(corpId, since);
  const series = new Map();
  for (const r of rows) {
    const k = `${r.vcenter_id}|${r.cl_key}`;
    if (!series.has(k)) series.set(k, { vcenterId: r.vcenter_id, key: r.cl_key, name: r.name, cpu: [], mem: [] });
    const s = series.get(k);
    if (r.cpu_n1 !== null) s.cpu.push([dayNum(r.day), r.cpu_n1]);
    if (r.mem_n1 !== null) s.mem.push([dayNum(r.day), r.mem_n1]);
  }
  const today = at / DAY;
  const out = [];
  for (const s of series.values()) {
    const best = [['cpu', fitRunway(s.cpu, today)], ['mem', fitRunway(s.mem, today)]].filter(([, f]) => f).sort((a, b) => a[1].daysToFull - b[1].daysToFull)[0];
    if (best) out.push({ vcenterId: s.vcenterId, key: s.key, name: s.name, resource: best[0], ...best[1] });
  }
  return out;
}

/** 저장 — 법인 하나를 통째 바꾼다(호출 쪽 트랜잭션 안에서). */
export function storeClusterForecasts(db, corpId, list, at = Date.now()) {
  db.prepare('DELETE FROM cluster_forecasts WHERE corp_id = ?').run(corpId);
  const ins = db.prepare(`INSERT INTO cluster_forecasts (vcenter_id, cl_key, corp_id, resource, current, slope_per_day, r2, days, days_to_full, last_day, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const f of list) ins.run(f.vcenterId, f.key, corpId, f.resource, f.current, f.slopePerDay, f.r2, f.days, f.daysToFull, f.lastDay, at);
}

/** 예고 이벤트용 — vCenter 장비의 예측 항목. metric 'cl:<이름>' 은 내용에 '클러스터 <이름> N+1' 로 나온다. */
export const asClusterDeviceForecasts = (list) => list.map((f) => ({ deviceId: f.vcenterId, metric: `cl:${f.name}`, resource: f.resource, current: f.current, slopePerDay: f.slopePerDay, daysToFull: f.daysToFull, lastDay: f.lastDay }));

/** 응답용 — 저장된 예측 행 → { resource, current, slopePerDay, daysToFull } | null */
export const forecastOut = (r) => (r.fc_days == null ? null : { resource: r.fc_resource, current: r.fc_current, slopePerDay: r.fc_slope, daysToFull: r.fc_days });

export const TREND_DAYS = [30, 90];
const PROJ_MAX_DAYS = 60;

/**
 * 클러스터 하나의 N+1 하루 최고값 추이 — [오늘−days+1, 오늘] 하루 한 점(없는 날은 null) + 예측이 있으면 그 자원의 추정선(오늘부터 100 을 조금 넘는 날까지, 최대 60일).
 * → { days, points:[{ t, cpuN1, memN1, cpuProj?, memProj? }], forecast, threshold: 100 } | null(클러스터 없음)
 */
export function clusterTrend(db, vcenterId, clKey, days, at = Date.now()) {
  const c = db.prepare('SELECT name FROM clusters WHERE vcenter_id = ? AND cl_key = ?').get(vcenterId, clKey);
  if (!c) return null;
  const rows = new Map(db.prepare('SELECT day, cpu_n1, mem_n1 FROM cluster_daily WHERE vcenter_id = ? AND cl_key = ? AND day >= ?')
    .all(vcenterId, clKey, ymd(at - (days - 1) * DAY)).map((r) => [r.day, r]));
  const f = db.prepare('SELECT resource, current, slope_per_day, days_to_full FROM cluster_forecasts WHERE vcenter_id = ? AND cl_key = ?').get(vcenterId, clKey);
  const forecast = f ? { resource: f.resource, current: f.current, slopePerDay: f.slope_per_day, daysToFull: f.days_to_full } : null;
  const points = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = ymd(at - i * DAY);
    const r = rows.get(day);
    points.push({ t: Date.parse(`${day}T00:00:00+09:00`), cpuN1: r?.cpu_n1 ?? null, memN1: r?.mem_n1 ?? null });
  }
  if (forecast) {
    const k = `${forecast.resource}Proj`;
    points[points.length - 1][k] = forecast.current;
    const ahead = Math.min(PROJ_MAX_DAYS, Math.ceil(forecast.daysToFull) + 2);
    const today = points[points.length - 1].t;
    for (let i = 1; i <= ahead; i += 1) {
      points.push({ t: today + i * DAY, cpuN1: null, memN1: null, [k]: Math.round((forecast.current + forecast.slopePerDay * i) * 10) / 10 });
    }
  }
  return { name: c.name, days, points, forecast, threshold: 100 };
}
