// syslog 요약(엣지가 보낸 것) — 장비별 심각도 수와 패턴(가변 값을 가린 문장)만 받는다. 원문은 엣지 밖으로 나오지 않는다.
//   log_hourly: 장비·시간별 심각(0~2)·오류(3)·경고(4)·그 밖(5~7) 수. log_patterns: 장비·패턴별 누적 수·처음/마지막 본 시각.
//   이벤트 'log': 이번 보고 주기에 심각(emerg·alert·crit) 로그가 있으면 열림, 로그 요약이 왔는데 0 이면 닫힘(edge/events.js).
//   30일 지난 것은 지운다.
import crypto from 'node:crypto';
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { now } from '../db.js';
import { wrap, intId, notFound } from '../validate.js';

export const RETENTION_MS = 30 * 86400000;
const HOUR = 3600000;
const SEV_BUCKET = (s) => (s <= 2 ? 'crit' : s === 3 ? 'err' : s === 4 ? 'warn' : 'other');

export function sanitizeLogs(l) {
  if (!l || typeof l !== 'object' || Array.isArray(l) || !Array.isArray(l.counts) || l.counts.length !== 8) return null;
  const counts = l.counts.map((x) => (Number.isInteger(x) && x >= 0 && x <= 1e7 ? x : 0));
  const patterns = (Array.isArray(l.patterns) ? l.patterns : []).slice(0, 20)
    .filter((p) => p && typeof p.p === 'string' && Number.isInteger(p.sev) && p.sev >= 0 && p.sev <= 7 && Number.isInteger(p.n) && p.n > 0 && p.n <= 1e7)
    .map((p) => ({ p: p.p.slice(0, 160), sev: p.sev, n: p.n }));
  return { counts, patterns, critical: counts[0] + counts[1] + counts[2] };
}

/** 보고 트랜잭션 안에서 부른다. 0건이면 아무것도 쓰지 않는다. */
export function logWriter(db) {
  const hourly = db.prepare(`INSERT INTO log_hourly (device_id, corp_id, hour, crit, err, warn, other) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, hour) DO UPDATE SET crit = crit + excluded.crit, err = err + excluded.err, warn = warn + excluded.warn, other = other + excluded.other`);
  const pat = db.prepare(`INSERT INTO log_patterns (device_id, corp_id, hash, pattern, severity, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, hash) DO UPDATE SET count = count + excluded.count, last_at = excluded.last_at`);
  return (deviceId, corpId, logs, at) => {
    const c = logs.counts;
    const total = c.reduce((a, b) => a + b, 0);
    if (!total) return;
    const b = { crit: c[0] + c[1] + c[2], err: c[3], warn: c[4], other: c[5] + c[6] + c[7] };
    hourly.run(deviceId, corpId, Math.floor(at / HOUR) * HOUR, b.crit, b.err, b.warn, b.other);
    for (const p of logs.patterns) {
      const hash = crypto.createHash('sha1').update(`${p.sev}|${p.p}`).digest('hex').slice(0, 16);
      pat.run(deviceId, corpId, hash, p.p, p.sev, p.n, at, at);
    }
  };
}

export function deviceLogs(db, deviceId, { hours = 24, at = now() } = {}) {
  const from = Math.floor((at - hours * HOUR) / HOUR) * HOUR;
  const hourly = db.prepare('SELECT hour, crit, err, warn, other FROM log_hourly WHERE device_id = ? AND hour >= ? ORDER BY hour').all(deviceId, from);
  const patterns = db.prepare('SELECT pattern, severity, count, first_at, last_at FROM log_patterns WHERE device_id = ? AND last_at >= ? ORDER BY severity, last_at DESC LIMIT 50')
    .all(deviceId, at - RETENTION_MS)
    .map((p) => ({ pattern: p.pattern, severity: p.severity, bucket: SEV_BUCKET(p.severity), count: p.count, firstAt: p.first_at, lastAt: p.last_at }));
  const sum = (k) => hourly.reduce((a, h) => a + h[k], 0);
  return { hours, hourly, totals: { crit: sum('crit'), err: sum('err'), warn: sum('warn'), other: sum('other') }, patterns };
}

export function pruneLogs(db, at = now()) {
  db.prepare('DELETE FROM log_hourly WHERE hour < ?').run(at - RETENTION_MS);
  db.prepare('DELETE FROM log_patterns WHERE last_at < ?').run(at - RETENTION_MS);
}

export function logsRouter(db) {
  const r = express.Router();
  r.get('/corps/:corpId/devices/:deviceId/logs', requireAuth, wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT id FROM devices WHERE id = ? AND corp_id = ?').get(intId(req.params.deviceId), c.id);
    if (!d) throw notFound('device');
    const hours = [24, 168, 720].includes(Number(req.query.hours)) ? Number(req.query.hours) : 24;
    res.json(deviceLogs(db, d.id, { hours }));
  }));
  return r;
}
