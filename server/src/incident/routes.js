// 사건 조회 — 범위는 이벤트와 같다(중앙은 전 법인, 법인 사용자는 소속 법인. 범위 밖 법인은 404).
import express from 'express';
import { requireAuth, readableCorpIds, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { eventOut } from '../routes/events.js';
import { KIND_LABEL } from '../edge/events.js';
import { wrap, notFound } from '../validate.js';
import { analyzeIncident } from './incidents.js';

const limitOf = (q) => Math.min(Math.max(Number(q) || 100, 1), 500);

export function listIncidents(db, where, args, limit) {
  const rows = db.prepare(`SELECT i.*, c.code AS corp_code, d.code AS dc_code FROM incidents i JOIN corporations c ON c.id = i.corp_id
    LEFT JOIN datacenters d ON d.id = i.datacenter_id WHERE ${where.join(' AND ') || '1'} ORDER BY (i.closed_at IS NOT NULL), i.last_event_at DESC LIMIT ?`).all(...args, limit);
  if (!rows.length) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const stats = new Map(db.prepare(`SELECT incident_id, COUNT(DISTINCT device_id) AS devices, SUM(ended_at IS NULL) AS open_events, SUM(muted) AS muted
    FROM events WHERE incident_id IN (SELECT value FROM json_each(?)) GROUP BY incident_id`).all(ids).map((r) => [r.incident_id, r]));
  return rows.map((r) => {
    const st = stats.get(r.id) || { devices: 0, open_events: 0, muted: 0 };
    // 열린 사건은 첫 번째 원인 후보를 제목으로 함께 보인다(닫힌 사건은 목록 비용을 줄이려고 상세에서만).
    const head = r.closed_at === null ? analyzeIncident(db, r).hypotheses[0] || null : null;
    return {
      id: r.id, corpId: r.corp_id, corpCode: r.corp_code, datacenterId: r.datacenter_id, datacenterCode: r.dc_code,
      openedAt: r.opened_at, lastEventAt: r.last_event_at, closedAt: r.closed_at, open: r.closed_at === null,
      eventCount: r.event_count, deviceCount: st.devices, openEvents: st.open_events, allMuted: st.muted === r.event_count && r.event_count > 0,
      headline: head ? { title: head.title, confidence: head.confidence } : null,
    };
  });
}

export function incidentsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/incidents', (req, res) => {
    const ids = readableCorpIds(req.user);
    const where = []; const args = [];
    if (ids !== null) {
      if (!ids.length) return res.json([]);
      where.push(`i.corp_id IN (SELECT value FROM json_each(?))`); args.push(JSON.stringify(ids));
    }
    if (req.query.open === '1') where.push('i.closed_at IS NULL');
    res.json(listIncidents(db, where, args, limitOf(req.query.limit)));
  });

  r.get('/corps/:corpId/incidents', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const where = ['i.corp_id = ?']; const args = [c.id];
    if (req.query.open === '1') where.push('i.closed_at IS NULL');
    res.json(listIncidents(db, where, args, limitOf(req.query.limit)));
  }));

  r.get('/corps/:corpId/incidents/:id(\\d+)', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!inc) throw notFound('incident');
    const a = analyzeIncident(db, inc);
    const evs = db.prepare(`SELECT e.*, d.name AS device_name, d.type AS device_type, c.code AS corp_code, u.username AS acked_by_name
      FROM events e JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id LEFT JOIN users u ON u.id = e.acked_by
      WHERE e.incident_id = ? ORDER BY e.started_at, e.id`).all(inc.id).map(eventOut);
    res.json({
      id: inc.id, corpId: c.id, corpCode: c.code, corpName: c.name, openedAt: inc.opened_at, lastEventAt: inc.last_event_at, closedAt: inc.closed_at,
      open: inc.closed_at === null, eventCount: inc.event_count, datacenter: a.datacenter, summary: a.summary, hypotheses: a.hypotheses,
      byKind: Object.entries(a.byKind).map(([k, n]) => ({ kind: k, label: KIND_LABEL[k] || k, count: n })), devices: a.devices, events: evs,
      canManage: canManageDevices(req.user, c.id),
    });
  }));

  return r;
}
