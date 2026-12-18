// 인사이트 조회 — 이상(평소와 다름)·용량 예측. 범위: 법인 조회 규칙과 같다(범위 밖 404).
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap } from '../validate.js';

export const aOut = (r) => ({
  deviceId: r.device_id, deviceName: r.name, deviceType: r.type, corpId: r.corp_id, corpCode: r.corp_code, metric: r.metric,
  value: r.value, expected: r.expected, lower: r.lower, upper: r.upper, score: r.score, direction: r.score > 0 ? 'up' : 'down', since: r.since, updatedAt: r.updated_at,
});
export const fOut = (r) => ({
  deviceId: r.device_id, deviceName: r.name, deviceType: r.type, corpId: r.corp_id, corpCode: r.corp_code, metric: r.metric,
  current: r.current, slopePerDay: r.slope_per_day, r2: r.r2, days: r.days, threshold: r.threshold,
  daysToThreshold: r.days_to_threshold, daysToFull: r.days_to_full, updatedAt: r.updated_at,
});
export const A = `SELECT a.*, d.name, d.type, d.datacenter_id AS dc_id, d.tags AS dtags, c.code AS corp_code FROM device_anomalies a JOIN devices d ON d.id = a.device_id JOIN corporations c ON c.id = a.corp_id`;
export const F = `SELECT f.*, d.name, d.type, d.datacenter_id AS dc_id, d.tags AS dtags, c.code AS corp_code FROM device_forecasts f JOIN devices d ON d.id = f.device_id JOIN corporations c ON c.id = f.corp_id`;
// 예측은 '임계 도달까지 남은 날' 이 짧은 순(이미 넘었으면 0), 없으면 100% 도달 순.
export const F_ORDER = 'ORDER BY COALESCE(f.days_to_threshold, f.days_to_full, 1e9), f.slope_per_day DESC';

export function insightsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/insights', (req, res) => {
    const ids = readableCorpIds(req.user);
    if (ids !== null && !ids.length) return res.json({ anomalies: [], forecasts: [] });
    const where = ids === null ? '' : ` WHERE %.corp_id IN (SELECT value FROM json_each('${JSON.stringify(ids.map(Number))}'))`;
    res.json({
      anomalies: db.prepare(`${A}${where.replace('%', 'a')} ORDER BY ABS(a.score) DESC LIMIT 50`).all().map(aOut),
      forecasts: db.prepare(`${F}${where.replace('%', 'f')} ${F_ORDER} LIMIT 50`).all().map(fOut),
    });
  });

  r.get('/corps/:corpId/insights', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const dc = Number(req.query.datacenterId) || null;
    const dcWhere = dc ? ' AND d.datacenter_id = ?' : '';
    const args = dc ? [c.id, dc] : [c.id];
    res.json({
      anomalies: db.prepare(`${A} WHERE a.corp_id = ?${dcWhere} ORDER BY ABS(a.score) DESC LIMIT 200`).all(...args).map(aOut),
      forecasts: db.prepare(`${F} WHERE f.corp_id = ?${dcWhere} ${F_ORDER} LIMIT 200`).all(...args).map(fOut),
    });
  }));

  return r;
}

export function deviceInsights(db, deviceId) {
  return {
    anomalies: db.prepare(`${A} WHERE a.device_id = ?`).all(deviceId).map(aOut),
    forecasts: db.prepare(`${F} WHERE f.device_id = ?`).all(deviceId).map(fOut),
  };
}
