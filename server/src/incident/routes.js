// 사건 조회 — 범위는 이벤트와 같다(중앙은 전 법인, 법인 사용자는 소속 법인. 범위 밖 법인은 404).
// 사건 담당자 지정·사건 단위 확인 — 그 법인 소속 관리자·운영자만(중앙 역할은 읽기만). 담당자도 그 법인의 관리자·운영자 중에서만 고른다.
import express from 'express';
import { servicesForDevices } from '../service/impact.js';
import { requireAuth, readableCorpIds, canManageDevices, canManageCorp } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { eventOut } from '../routes/events.js';
import { KIND_LABEL } from '../edge/events.js';
import { wrap, notFound, forbidden, bad, conflict, intId, reqStr } from '../validate.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { analyzeIncident } from './incidents.js';
import { postmortemMarkdown } from './postmortem.js';
import { validTz } from '../monitor/schedule.js';
import { incidentMetrics, defaultMetric, INCIDENT_METRICS } from './metrics.js';
import { incidentTimeline, NOTE_MAX, NOTES_PER_INCIDENT } from './timeline.js';

const limitOf = (q) => Math.min(Math.max(Number(q) || 100, 1), 500);

export function listIncidents(db, where, args, limit) {
  const rows = db.prepare(`SELECT i.*, c.code AS corp_code, d.code AS dc_code, u.username AS assignee_name FROM incidents i JOIN corporations c ON c.id = i.corp_id
    LEFT JOIN datacenters d ON d.id = i.datacenter_id LEFT JOIN users u ON u.id = i.assignee_id WHERE ${where.join(' AND ') || '1'} ORDER BY (i.closed_at IS NOT NULL), i.last_event_at DESC LIMIT ?`).all(...args, limit);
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
      assignee: r.assignee_id ? { id: r.assignee_id, username: r.assignee_name || '(삭제된 사용자)' } : null,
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
    if (req.query.mine === '1') { where.push('i.assignee_id = ?'); args.push(req.user.id); }
    res.json(listIncidents(db, where, args, limitOf(req.query.limit)));
  });

  r.get('/corps/:corpId/incidents', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const where = ['i.corp_id = ?']; const args = [c.id];
    if (req.query.open === '1') where.push('i.closed_at IS NULL');
    res.json(listIncidents(db, where, args, limitOf(req.query.limit)));
  }));

  /** 회고 초안(마크다운) — ?tz=IANA(기본 Asia/Seoul). 조회 권한이면 누구나. */
  r.get('/corps/:corpId/incidents/:id(\\d+)/postmortem', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!inc) throw notFound('incident');
    const tz = typeof req.query.tz === 'string' && validTz(req.query.tz) ? req.query.tz : 'Asia/Seoul';
    res.json({ markdown: postmortemMarkdown(db, inc, { tz }), tz, filename: `incident-${inc.id}-postmortem.md` });
  }));

  /** 사건 전후 지표 — ?metric=(기본: 사건의 주된 이벤트 종류로). 조회 권한이면 누구나. */
  r.get('/corps/:corpId/incidents/:id(\\d+)/metrics', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!inc) throw notFound('incident');
    const a = analyzeIncident(db, inc);
    const fallback = defaultMetric(a.byKind);
    const metric = req.query.metric === undefined || req.query.metric === '' ? fallback : String(req.query.metric);
    if (!INCIDENT_METRICS.includes(metric)) throw bad(`metric 은 ${INCIDENT_METRICS.join(', ')} 중 하나입니다.`);
    res.json({ ...incidentMetrics(db, inc, a.devices, metric), defaultMetric: fallback, metrics: INCIDENT_METRICS });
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
      byKind: Object.entries(a.byKind).map(([k, n]) => ({ kind: k, label: KIND_LABEL[k] || k, count: n })), devices: a.devices, recentChanges: a.recentChanges, events: evs,
      canManage: canManageDevices(req.user, c.id),
      assignee: inc.assignee_id ? { id: inc.assignee_id, username: db.prepare('SELECT username FROM users WHERE id = ?').get(inc.assignee_id)?.username || '(삭제된 사용자)', at: inc.assigned_at } : null,
      assignable: canManageDevices(req.user, c.id) ? assignable(c.id) : [],
      timeline: incidentTimeline(db, inc, { canDelete: (n) => canDeleteNote(req.user, c, n) }),
      services: servicesForDevices(db, c.id, [...new Set(evs.map((e) => e.deviceId))]),
    });
  }));

  /** 담당자로 고를 수 있는 사람 — 그 법인 관리자·운영자(사용 중인 계정). */
  const assignable = (corpId) => db.prepare(`SELECT u.id, u.username, u.display_name, m.role FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.corp_id = ? AND m.role IN ('corp_admin', 'corp_operator') AND u.disabled = 0 ORDER BY u.username`).all(corpId)
    .map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, role: u.role }));
  const incOr404 = (c, raw) => {
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ? AND corp_id = ?').get(intId(raw), c.id);
    if (!inc) throw notFound('incident');
    return inc;
  };
  const mustManage = (u, c) => { if (!canManageDevices(u, c.id)) throw forbidden('법인 소속 관리자·운영자만 사건을 처리할 수 있습니다.'); };
  // 사건 메모 지우기 — 쓴 사람 본인(지금도 관리자·운영자일 때) 또는 그 법인 관리자.
  const canDeleteNote = (u, c, n) => canManageDevices(u, c.id) && (n.user_id === u.id || canManageCorp(u, c.id));

  /** 담당자 지정·해제 — body { userId: number | null } */
  r.put('/corps/:corpId/incidents/:id(\\d+)/assignee', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = incOr404(c, req.params.id);
    mustManage(req.user, c);
    const raw = req.body?.userId;
    let uid = null;
    if (raw !== null) {
      if (typeof raw !== 'number') throw bad('userId 는 사용자 id(수) 또는 null 입니다.');
      uid = intId(raw, 'userId');
      if (!assignable(c.id).some((u) => u.id === uid)) throw bad('이 법인의 관리자·운영자만 담당자로 지정할 수 있습니다.');
    }
    db.prepare('UPDATE incidents SET assignee_id = ?, assigned_at = ? WHERE id = ?').run(uid, uid ? now() : null, inc.id);
    const name = uid ? db.prepare('SELECT username FROM users WHERE id = ?').get(uid).username : null;
    audit(db, req.user, 'incident.assign', { corpId: c.id, target: `사건 #${inc.id}`, detail: { assignee: name } });
    res.json({ assignee: uid ? { id: uid, username: name } : null });
  }));

  /** 사건 단위 확인 — 사건에 묶인 열린·미확인 이벤트를 한 번에 확인한다(미확인 재알림이 멈춘다). */
  r.post('/corps/:corpId/incidents/:id(\\d+)/ack', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = incOr404(c, req.params.id);
    mustManage(req.user, c);
    const t = now();
    const n = tx(db, () => db.prepare('UPDATE events SET acked_by = ?, acked_at = ? WHERE incident_id = ? AND ended_at IS NULL AND acked_at IS NULL').run(req.user.id, t, inc.id).changes);
    if (n) audit(db, req.user, 'incident.ack', { corpId: c.id, target: `사건 #${inc.id}`, detail: { events: n } });
    res.json({ acked: n });
  }));

  /** 사건 메모 남기기 — body { text } (1~2000자). 닫힌 사건에도 남길 수 있다(회고 정리). */
  r.post('/corps/:corpId/incidents/:id(\\d+)/notes', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = incOr404(c, req.params.id);
    mustManage(req.user, c);
    const text = reqStr(req.body?.text, NOTE_MAX, 'text');
    const id = tx(db, () => {
      const n = db.prepare('SELECT COUNT(*) AS n FROM incident_notes WHERE incident_id = ?').get(inc.id).n;
      if (n >= NOTES_PER_INCIDENT) throw conflict(`사건 하나에 메모는 ${NOTES_PER_INCIDENT}건까지 남길 수 있습니다.`);
      return Number(db.prepare('INSERT INTO incident_notes (incident_id, corp_id, text, user_id, username, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(inc.id, c.id, text, req.user.id, req.user.username, now()).lastInsertRowid);
    });
    audit(db, req.user, 'incident.note', { corpId: c.id, target: `사건 #${inc.id}`, detail: { noteId: id } });
    const n = db.prepare('SELECT * FROM incident_notes WHERE id = ?').get(id);
    res.status(201).json({ id: n.id, text: n.text, username: n.username, createdAt: n.created_at });
  }));

  /** 사건 메모 지우기 — 쓴 사람 본인 또는 법인 관리자. 지운 사실은 타임라인에 남는다. */
  r.delete('/corps/:corpId/incidents/:id(\\d+)/notes/:noteId', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const inc = incOr404(c, req.params.id);
    const n = db.prepare('SELECT * FROM incident_notes WHERE id = ? AND incident_id = ?').get(intId(req.params.noteId, 'noteId'), inc.id);
    if (!n) throw notFound('note');
    mustManage(req.user, c);
    if (!canDeleteNote(req.user, c, n)) throw forbidden('메모는 쓴 사람이나 법인 관리자만 지울 수 있습니다.');
    db.prepare('DELETE FROM incident_notes WHERE id = ?').run(n.id);
    audit(db, req.user, 'incident.note_delete', { corpId: c.id, target: `사건 #${inc.id}`, detail: { noteId: n.id, author: n.username } });
    res.status(204).end();
  }));

  return r;
}
