// 장비 활동 타임라인 — 이벤트(발생·확인·복구) · 구성 변경 · 조치 기록 · 사람의 변경(감사 기록)을 시각순 한 줄로.
// 범위: 장비가 지금 속한 법인 기준. 감사 기록은 그 법인 것만 보여 준다(이관 전 다른 법인의 작업 기록은 보이지 않는다).
// 감사 기록은 장비 id 가 아니라 이름(target)으로 남아 있어 이름을 바꾸기 전 기록은 이전 이름으로는 이어지지 않는다(일괄 수정만 id 로 찾는다).
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { now } from '../db.js';
import { wrap, intId, notFound } from '../validate.js';
import { KIND_LABEL } from '../edge/events.js';
import { CONFIG_FIELDS } from '../inventory/inventory.js';

const DAY = 86400000;
export const TYPES = Object.freeze(['event', 'config', 'note', 'change']);
const MAX_ITEMS = 500;
// 이벤트 확인·조치 기록은 이벤트·조치 표에서 이미 나오므로 감사 기록에서는 뺀다.
const AUDIT_PREFIXES = ['device.', 'check.', 'downtime.', 'transfer.'];

const clip = (s, n = 300) => (s == null ? '' : String(s).slice(0, n));

function parseDetail(s) {
  if (!s || s[0] !== '{') return null;
  try { return JSON.parse(s); } catch { return null; }
}

/** 감사 기록 detail 을 짧은 문장으로 — 알려진 모양만, 나머지는 비운다(원문 JSON 을 그대로 노출하지 않는다). */
function auditSummary(action, detail) {
  const d = parseDetail(detail);
  if (!d) return '';
  if (action === 'device.bulk_update') {
    const parts = [];
    for (const [k, v] of Object.entries(d.set || {})) parts.push(`${k}=${v}`);
    if (d.addTags?.length) parts.push(`태그 추가 ${d.addTags.join(', ')}`);
    if (d.removeTags?.length) parts.push(`태그 제거 ${d.removeTags.join(', ')}`);
    return parts.join(' · ');
  }
  if (action.startsWith('check.')) return [d.name, d.url].filter(Boolean).join(' · ');
  if (action === 'device.fix_applied' && d.changes) return Object.keys(d.changes).join(', ');
  if (action.startsWith('transfer.')) return d.to ? `→ ${d.to}` : d.from ? `${d.from} →` : '';
  if (d.via === 'csv') return 'CSV 가져오기';
  if (d.reason) return clip(d.reason, 120);
  if (d.text) return clip(d.text, 120);
  return '';
}

/**
 * 한 장비의 타임라인(최신순). types 는 TYPES 의 부분집합, days 는 1~365.
 * 반환: { items: [{ ts, type, title, detail, user, eventId, incidentId, muted }], truncated }
 */
export function deviceTimeline(db, corpId, device, { days = 30, types = TYPES, at = now() } = {}) {
  const since = at - days * DAY;
  const want = new Set(types);
  const items = [];
  const push = (x) => items.push({ user: null, detail: '', eventId: null, incidentId: null, muted: false, ...x });

  if (want.has('event')) {
    const rows = db.prepare(`SELECT e.*, u.username AS acked_name FROM events e LEFT JOIN users u ON u.id = e.acked_by
      WHERE e.device_id = ? AND (e.started_at >= ? OR e.ended_at >= ? OR e.acked_at >= ?)`).all(device.id, since, since, since);
    for (const e of rows) {
      const label = KIND_LABEL[e.kind] || e.kind;
      const base = { type: 'event', eventId: e.id, incidentId: e.incident_id ?? null, muted: !!e.muted, kind: e.kind };
      if (e.started_at >= since) push({ ...base, ts: e.started_at, phase: 'open', title: `${label} 발생`, detail: clip(e.detail) });
      if (e.acked_at != null && e.acked_at >= since) push({ ...base, ts: e.acked_at, phase: 'ack', title: `${label} 확인`, user: e.acked_name || null });
      if (e.ended_at != null && e.ended_at >= since) push({ ...base, ts: e.ended_at, phase: 'close', title: `${label} 복구`, durationMs: e.ended_at - e.started_at });
    }
  }
  if (want.has('config')) {
    const rows = db.prepare('SELECT id, ts, field, old_value, new_value FROM config_changes WHERE device_id = ? AND corp_id = ? AND ts >= ? ORDER BY ts DESC LIMIT ?')
      .all(device.id, corpId, since, MAX_ITEMS);
    for (const c of rows) {
      push({ ts: c.ts, type: 'config', title: `${CONFIG_FIELDS[c.field] || c.field} 변경`, detail: `${clip(c.old_value, 140) || '—'} → ${clip(c.new_value, 140) || '—'}` });
    }
  }
  if (want.has('note')) {
    const rows = db.prepare('SELECT event_id, kind, text, username, created_at FROM event_notes WHERE device_id = ? AND corp_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT ?')
      .all(device.id, corpId, since, MAX_ITEMS);
    for (const n of rows) {
      push({ ts: n.created_at, type: 'note', title: `조치 기록 · ${KIND_LABEL[n.kind] || n.kind}`, detail: clip(n.text, 500), user: n.username || null, eventId: n.event_id ?? null });
    }
  }
  if (want.has('change')) {
    const like = AUDIT_PREFIXES.map(() => 'action LIKE ?').join(' OR ');
    const rows = db.prepare(`SELECT ts, username, action, detail FROM audit_log
      WHERE corp_id = ? AND target = ? AND ts >= ? AND (${like}) ORDER BY ts DESC LIMIT ?`)
      .all(corpId, device.name, since, ...AUDIT_PREFIXES.map((p) => `${p}%`), MAX_ITEMS);
    // 일괄 수정은 target 이 'N대' 라 이름으로 못 찾는다 — detail 의 ids 로 찾는다(일괄 수정은 드물어 기간 안 것만 읽는다).
    // 감사 detail 은 2000자에서 잘리므로 아주 큰 일괄 수정은 앞쪽 장비만 찾힌다(한계).
    const bulk = db.prepare("SELECT ts, username, action, detail FROM audit_log WHERE corp_id = ? AND action = 'device.bulk_update' AND ts >= ? ORDER BY ts DESC LIMIT 2000")
      .all(corpId, since).filter((a) => (parseDetail(a.detail)?.ids || []).includes(device.id));
    for (const a of [...rows, ...bulk]) {
      push({ ts: a.ts, type: 'change', action: a.action, title: a.action, detail: auditSummary(a.action, a.detail), user: a.username || null });
    }
  }
  items.sort((a, b) => b.ts - a.ts);
  return { items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS };
}

export function timelineRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  /** GET /corps/:corpId/devices/:id/timeline?days=30&types=event,config — 조회 권한이면 누구나. */
  r.get('/corps/:corpId/devices/:id(\\d+)/timeline', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT id, name FROM devices WHERE id = ? AND corp_id = ?').get(intId(req.params.id), c.id);
    if (!d) throw notFound('device');
    const days = Math.min(Math.max(Math.trunc(Number(req.query.days)) || 30, 1), 365);
    const asked = String(req.query.types || '').split(',').map((s) => s.trim()).filter((s) => TYPES.includes(s));
    const types = asked.length ? asked : TYPES;
    const t = now();
    res.json({ days, types, at: t, ...deviceTimeline(db, c.id, d, { days, types, at: t }) });
  }));
  return r;
}
