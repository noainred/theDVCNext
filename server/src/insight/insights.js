// 인사이트 — 외부 전송 없이 롤업 지표만으로 계산한다(2026-12-18 사용자 결정: 통계만).
//
// 이상 탐지(anomaly)
//   기준: 지난 14일 1시간 칸 중 '같은 시각(UTC 시)' 의 평균값들 → 중앙값과 MAD(중앙값 절대 편차). 하루 주기 패턴을 따라간다.
//   현재: 최근 1시간 5분 칸 표본 가중 평균. 점수 = (현재 − 중앙값) / max(1.4826·MAD, 바닥값).
//   |점수| ≥ 4 이고 차이가 지표별 최소폭(% 지표 10%p · 온도 8°C · 흡기 4°C · 전력 25%) 이상이면 이상. 같은 시각 표본이 5개 미만이면 판정하지 않는다.
//   이상은 이벤트·알림을 만들지 않는다(고정 임계치 알림과 겹쳐 소음이 되지 않게) — 화면에 '평소와 다름' 으로만 보인다.
// 용량 예측(forecast)
//   최근 30일 1시간 칸의 하루 평균으로 최소제곱 직선. 7일 이상·증가 추세·R² ≥ 0.5 일 때만 임계치·100% 도달 일수를 낸다.
//   100% 도달이 감시 설정 fullDays(기본 7일) 안이면 'forecast' 이벤트를 연다(forecastEvents.js — 알림 대상).
import { monitoringFor } from '../policy/engine.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { colToTags } from '../tags.js';
import { tx } from '../db.js';
import { applyForecastEvents } from './forecastEvents.js';
import { computeDatastoreForecasts, storeDatastoreForecasts, asDeviceForecasts } from '../datastore/datastores.js';
import { computeClusterForecasts, storeClusterForecasts, asClusterDeviceForecasts } from '../cluster/forecast.js';

export const BASELINE_DAYS = 14;
export const MIN_SAMPLES = 5;
export const Z = 4;
const COL = { cpu: 'cpu', memory: 'mem', disk: 'disk', temp: 'temp', power: 'power', inlet: 'inlet' };
const PCT = new Set(['cpu', 'memory', 'disk']);
const FLOOR = { cpu: 2, memory: 2, disk: 1, temp: 1.5, power: null, inlet: 0.5 }; // 전력 바닥은 중앙값의 5%
// 흡기 온도는 평소 1°C 안팎으로 고르다 — 4°C 벗어나면 냉각(공조·통로) 문제일 수 있다.
const MIN_DIFF = (m, med) => (PCT.has(m) ? 10 : m === 'temp' ? 8 : m === 'inlet' ? 4 : Math.max(20, med * 0.25));
const FORECAST_DAYS = 30;
const FORECAST_METRICS = ['disk', 'memory'];

export function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** 기준 밴드 — values(같은 시각 평균들) → { expected, lower, upper, spread } 또는 null */
export function band(metric, values) {
  if (values.length < MIN_SAMPLES) return null;
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  const floor = FLOOR[metric] ?? Math.max(5, med * 0.05);
  const spread = Math.max(1.4826 * mad, floor);
  return { expected: med, lower: med - Z * spread, upper: med + Z * spread, spread };
}

/** 판정 — 현재값과 밴드 → { score } 또는 null(정상) */
export function judge(metric, cur, b) {
  if (cur === null || !b) return null;
  const score = (cur - b.expected) / b.spread;
  if (Math.abs(score) < Z || Math.abs(cur - b.expected) < MIN_DIFF(metric, b.expected)) return null;
  return { score };
}

/** 최소제곱 직선 — points [[x(일), y]] → { slope, intercept, r2 } */
export function linreg(points) {
  const n = points.length;
  if (n < 2) return null;
  let sx = 0; let sy = 0; let sxx = 0; let sxy = 0; let syy = 0;
  for (const [x, y] of points) { sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; }
  const den = n * sxx - sx * sx;
  if (den === 0) return null;
  const slope = (n * sxy - sx * sy) / den;
  const intercept = (sy - slope * sx) / n;
  const ssTot = syy - (sy * sy) / n;
  const ssRes = points.reduce((a, [x, y]) => a + (y - (intercept + slope * x)) ** 2, 0);
  return { slope, intercept, r2: ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0 };
}

const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);

/** 법인 하나 계산 → { anomalies:[...], forecasts:[...] } (DB 읽기만). */
export function computeCorp(db, corpId, at = Date.now(), all = listPolicies(db)) {
  const nowSec = Math.floor(at / 1000);
  const hourNow = Math.floor(nowSec / 3600) * 3600;
  const resolve = monitoringFor(policiesForCorp(db, corpId, all));
  const devs = new Map(db.prepare('SELECT id, tags FROM devices WHERE corp_id = ?').all(corpId).map((d) => [d.id, colToTags(d.tags)]));
  const metrics = Object.keys(COL);
  const sel = metrics.map((m) => `${COL[m]}_sum, ${COL[m]}_n`).join(', ');
  // 최근 1시간(5분 칸) 현재값
  const curRows = db.prepare(`SELECT device_id, ${metrics.map((m) => `SUM(${COL[m]}_sum) ${m}_s, SUM(${COL[m]}_n) ${m}_n`).join(', ')}
    FROM metrics_rollup WHERE corp_id = ? AND res = 300 AND bucket >= ? GROUP BY device_id`).all(corpId, nowSec - 3600);
  const current = new Map(curRows.map((r) => [r.device_id, Object.fromEntries(metrics.map((m) => [m, r[`${m}_n`] ? r[`${m}_s`] / r[`${m}_n`] : null]))]));
  // 기준: 같은 UTC 시(시각) 의 지난 14일
  const hod = (hourNow / 3600) % 24;
  const baseRows = db.prepare(`SELECT device_id, bucket, ${sel} FROM metrics_rollup
    WHERE corp_id = ? AND res = 3600 AND bucket >= ? AND bucket < ? AND ((bucket / 3600) % 24) = ?`).all(corpId, hourNow - BASELINE_DAYS * 86400, hourNow - 3600, hod);
  const base = new Map();
  for (const r of baseRows) {
    if (!base.has(r.device_id)) base.set(r.device_id, Object.fromEntries(metrics.map((m) => [m, []])));
    const b = base.get(r.device_id);
    for (const m of metrics) if (r[`${COL[m]}_n`]) b[m].push(r[`${COL[m]}_sum`] / r[`${COL[m]}_n`]);
  }
  const anomalies = [];
  for (const [deviceId, cur] of current) {
    const b = base.get(deviceId);
    if (!b || !devs.has(deviceId)) continue;
    for (const m of metrics) {
      const bd = band(m, b[m]);
      const j = judge(m, cur[m], bd);
      if (j) anomalies.push({ deviceId, metric: m, value: r1(cur[m]), expected: r1(bd.expected), lower: r1(bd.lower), upper: r1(bd.upper), score: r1(j.score) });
    }
  }
  // 용량 예측 — 하루 평균
  const fRows = db.prepare(`SELECT device_id, bucket / 86400 AS day, ${FORECAST_METRICS.map((m) => `SUM(${COL[m]}_sum) ${m}_s, SUM(${COL[m]}_n) ${m}_n`).join(', ')}
    FROM metrics_rollup WHERE corp_id = ? AND res = 3600 AND bucket >= ? GROUP BY device_id, day`).all(corpId, hourNow - FORECAST_DAYS * 86400);
  const series = new Map();
  for (const r of fRows) {
    if (!series.has(r.device_id)) series.set(r.device_id, Object.fromEntries(FORECAST_METRICS.map((m) => [m, []])));
    for (const m of FORECAST_METRICS) if (r[`${m}_n`]) series.get(r.device_id)[m].push([r.day, r[`${m}_s`] / r[`${m}_n`]]);
  }
  const forecasts = [];
  const today = nowSec / 86400;
  for (const [deviceId, s] of series) {
    if (!devs.has(deviceId)) continue;
    const th = resolve(devs.get(deviceId)).thresholds;
    for (const m of FORECAST_METRICS) {
      const pts = s[m];
      if (pts.length < 7) continue;
      const fit = linreg(pts);
      if (!fit || fit.slope <= 0.05 || fit.r2 < 0.5) continue; // 하루 0.05%p 미만 증가는 '평탄' 으로 본다
      const current = fit.intercept + fit.slope * today;
      const until = (target) => (target === null || target === undefined ? null : current >= target ? 0 : (target - current) / fit.slope);
      forecasts.push({
        deviceId, metric: m, current: r1(current), slopePerDay: Math.round(fit.slope * 100) / 100, r2: Math.round(fit.r2 * 100) / 100, days: pts.length,
        threshold: th[m] ?? null, daysToThreshold: r1(until(th[m] ?? null)), daysToFull: r1(until(100)),
        lastDay: Math.max(...pts.map((p) => p[0])), // 마지막 하루 평균의 날(일 단위 epoch) — 보고가 끊긴 장비의 옛 추세를 걸러 내는 데 쓴다
      });
    }
  }
  return { anomalies, forecasts };
}

/** 저장 — 법인 하나의 스냅숏을 바꾼다. 이어지는 이상은 처음 본 시각(since)을 유지한다. */
export function storeCorp(db, corpId, res, at = Date.now()) {
  const prev = new Map(db.prepare('SELECT device_id, metric, since FROM device_anomalies WHERE corp_id = ?').all(corpId).map((r) => [`${r.device_id}|${r.metric}`, r.since]));
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM device_anomalies WHERE corp_id = ?').run(corpId);
    db.prepare('DELETE FROM device_forecasts WHERE corp_id = ?').run(corpId);
    const ia = db.prepare('INSERT INTO device_anomalies (device_id, metric, corp_id, value, expected, lower, upper, score, since, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const a of res.anomalies) ia.run(a.deviceId, a.metric, corpId, a.value, a.expected, a.lower, a.upper, a.score, prev.get(`${a.deviceId}|${a.metric}`) ?? at, at);
    const ifc = db.prepare('INSERT INTO device_forecasts (device_id, metric, corp_id, current, slope_per_day, r2, days, threshold, days_to_threshold, days_to_full, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const f of res.forecasts) ifc.run(f.deviceId, f.metric, corpId, f.current, f.slopePerDay, f.r2, f.days, f.threshold, f.daysToThreshold, f.daysToFull, at);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** 주기 작업 — 법인마다 계산하고 사이사이 이벤트 루프에 양보한다. 재진입하지 않는다. */
let running = false;
export async function refreshInsights(db, at = Date.now()) {
  if (running) return { skipped: true };
  running = true;
  try {
    const all = listPolicies(db);
    const corps = db.prepare('SELECT id FROM corporations').all();
    for (const c of corps) {
      const res = computeCorp(db, c.id, at, all);
      storeCorp(db, c.id, res, at);
      // 용량 가득 참 예고 이벤트(forecast) — 예측 저장과 따로 묶는다(이벤트 반영이 실패해도 예측 화면은 갱신되게).
      // 데이터스토어 가득 참 예측 — vCenter 장비의 예고 이벤트에 함께 싣는다.
      let dsf = [];
      try { dsf = computeDatastoreForecasts(db, c.id, at); tx(db, () => storeDatastoreForecasts(db, c.id, dsf, at)); } catch (e) { console.error('[insight] 데이터스토어 예측 실패:', e.message); dsf = []; }
      // 클러스터 여유(N+1 100%) 예측 — 같은 vCenter 장비의 예고 이벤트에 'cl:<이름>' 으로 함께 싣는다.
      let clf = [];
      try { clf = computeClusterForecasts(db, c.id, at); tx(db, () => storeClusterForecasts(db, c.id, clf, at)); } catch (e) { console.error('[insight] 클러스터 예측 실패:', e.message); clf = []; }
      try { tx(db, () => applyForecastEvents(db, c.id, [...res.forecasts, ...asDeviceForecasts(db, dsf), ...asClusterDeviceForecasts(clf)], at, all)); } catch (e) { console.error('[insight] 예고 이벤트 반영 실패:', e.message); }
      await new Promise((r) => setImmediate(r));
    }
    return { corps: corps.length };
  } finally { running = false; }
}

/** 장비 하나의 기준 밴드 — 칸 시각(초) → { lower, upper, expected }. 추이 그래프의 '평소 범위' 띠. */
export function deviceBaseline(db, deviceId, metrics, at = Date.now()) {
  const nowSec = Math.floor(at / 1000);
  const rows = db.prepare(`SELECT bucket, ${metrics.map((m) => `${COL[m]}_sum, ${COL[m]}_n`).join(', ')} FROM metrics_rollup
    WHERE device_id = ? AND res = 3600 AND bucket >= ?`).all(deviceId, nowSec - (BASELINE_DAYS + 1) * 86400);
  const byHod = new Map();
  for (const r of rows) {
    const h = (r.bucket / 3600) % 24;
    if (!byHod.has(h)) byHod.set(h, Object.fromEntries(metrics.map((m) => [m, []])));
    for (const m of metrics) if (r[`${COL[m]}_n`]) byHod.get(h)[m].push(r[`${COL[m]}_sum`] / r[`${COL[m]}_n`]);
  }
  const out = new Map();
  for (const [h, v] of byHod) out.set(h, Object.fromEntries(metrics.map((m) => [m, band(m, v[m])])));
  return out;
}
