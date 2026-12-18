// 장애 이벤트 조회·확인. 범위: 중앙은 전 법인, 법인 사용자는 소속 법인. 확인(ack)은 그 법인 관리자·운영자만.
import express from 'express';
import { requireAuth, readableCorpIds, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from './corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, intId, notFound, forbidden, conflict } from '../validate.js';
import { KIND_LABEL } from '../edge/events.js';

const SELECT = `SELECT e.*, d.name AS device_name, d.type AS device_type, c.code AS corp_code, u.username AS acked_by_name, sd.name AS suppressed_by_name
  FROM events e JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id LEFT JOIN users u ON u.id = e.acked_by
  LEFT JOIN events se ON se.id = e.suppressed_by LEFT JOIN devices sd ON sd.id = se.device_id`;

export const eventOut = (e) => ({
  id: e.id, corpId: e.corp_id, corpCode: e.corp_code, deviceId: e.device_id, deviceName: e.device_name, deviceType: e.device_type,
  kind: e.kind, kindLabel: KIND_LABEL[e.kind] || e.kind, startedAt: e.started_at, endedAt: e.ended_at, open: e.ended_at === null,
  value: e.value, threshold: e.threshold, detail: e.detail, ackedAt: e.acked_at, ackedBy: e.acked_by_name || null, muted: !!e.muted, flapping: !!e.flapping, incidentId: e.incident_id ?? null,
  suppressedBy: e.suppressed_by ? { eventId: e.suppressed_by, deviceName: e.suppressed_by_name || null } : null,
});

const limitOf = (q) => Math.min(Math.max(Number(q) || 200, 1), 1000);

export function eventsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/events', (req, res) => {
    const ids = readableCorpIds(req.user);
    const where = [];
    const args = [];
    if (ids !== null) {
      if (!ids.length) return res.json([]);
      where.push(`e.corp_id IN (${ids.map(() => '?').join(',')})`);
      args.push(...ids);
    }
    if (req.query.open === '1') where.push('e.ended_at IS NULL');
    const sql = `${SELECT}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY e.started_at DESC LIMIT ?`;
    res.json(db.prepare(sql).all(...args, limitOf(req.query.limit)).map(eventOut));
  });

  r.get('/corps/:corpId/events', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const open = req.query.open === '1' ? ' AND e.ended_at IS NULL' : '';
    res.json(db.prepare(`${SELECT} WHERE e.corp_id = ?${open} ORDER BY e.started_at DESC LIMIT ?`).all(c.id, limitOf(req.query.limit)).map(eventOut));
  }));

  r.post('/corps/:corpId/events/:id/ack', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const e = db.prepare(`${SELECT} WHERE e.id = ? AND e.corp_id = ?`).get(intId(req.params.id), c.id);
    if (!e) throw notFound('event');
    if (!canManageDevices(req.user, c.id)) throw forbidden('법인 소속 관리자·운영자만 이벤트를 확인할 수 있습니다.');
    if (e.acked_at) throw conflict('이미 확인한 이벤트입니다.');
    db.prepare('UPDATE events SET acked_by = ?, acked_at = ? WHERE id = ?').run(req.user.id, now(), e.id);
    audit(db, req.user, 'event.ack', { corpId: c.id, target: e.device_name, detail: { kind: e.kind, eventId: e.id } });
    res.json({ ok: true });
  }));

  return r;
}

export function deviceEvents(db, deviceId, limit = 50) {
  return db.prepare(`${SELECT} WHERE e.device_id = ? ORDER BY e.started_at DESC LIMIT ?`).all(deviceId, limit).map(eventOut);
}
