// 사건 타임라인 — 사건 열림·복구 · 이벤트 발생·확인·복구 · 조치 기록(이벤트 메모) · 사건 메모 · 담당자 지정(감사 기록)을 시각순 한 줄로.
// 사람의 기록(메모·조치·담당자)은 항상 싣고, 이벤트 기록이 많으면 이른 것부터 상한까지만 싣는다(나머지 수는 omitted).
// 같은 사람이 같은 시각에 확인한 이벤트 여럿(사건 전체 확인·여러 행 확인)은 한 줄로 묶는다.
import { KIND_LABEL } from '../edge/events.js';

export const NOTE_MAX = 2000; // 메모 한 건 글자 수
export const NOTES_PER_INCIDENT = 500; // 사건 하나에 남길 수 있는 메모 수
export const TIMELINE_MAX = 400; // 이벤트 기록 줄 상한(사람의 기록은 따로)
const ACTIONS = ['incident.assign', 'incident.note_delete'];
// 같은 시각이면 이 순서로 — 사건 열림 → 발생 → 확인 → 메모 → 복구 → 사건 복구.
const RANK = { 'incident-open': 0, 'event-open': 1, 'event-ack': 2, action: 3, enote: 4, note: 4, 'event-close': 5, 'incident-close': 6 };
const rankOf = (it) => RANK[it.phase ? `${it.type}-${it.phase}` : it.type] ?? 3;

function parseDetail(s) {
  if (!s || s[0] !== '{') return null;
  try { return JSON.parse(s); } catch { return null; }
}

/**
 * @param canDelete (note row) => boolean — 이 사람이 그 사건 메모를 지울 수 있는지(라우트가 권한으로 정한다).
 * 반환: { items: [{ ts, type, phase, title, detail, user, eventId, deviceId, noteId, canDelete, muted, durationMs }], omitted }
 *   type: incident(phase open|close) · event(phase open|ack|close) · enote(조치 기록) · note(사건 메모) · action(담당자 지정 등)
 */
export function incidentTimeline(db, inc, { canDelete = () => false } = {}) {
  const base = { phase: null, detail: '', user: null, eventId: null, deviceId: null, noteId: null, canDelete: false, muted: false, durationMs: null };
  const people = [];
  const events = [];
  const fixed = [];

  fixed.push({ ...base, ts: inc.opened_at, type: 'incident', phase: 'open', title: '사건 열림' });
  if (inc.closed_at != null) fixed.push({ ...base, ts: inc.closed_at, type: 'incident', phase: 'close', title: '사건 복구 — 묶인 이벤트가 모두 닫힘' });

  const evs = db.prepare(`SELECT e.id, e.device_id, e.kind, e.started_at, e.ended_at, e.acked_at, e.acked_by, e.detail, e.muted, e.suppressed_by,
      d.name AS device_name, u.username AS acked_name
    FROM events e JOIN devices d ON d.id = e.device_id LEFT JOIN users u ON u.id = e.acked_by
    WHERE e.incident_id = ? ORDER BY e.started_at, e.id`).all(inc.id);
  const acks = new Map(); // `${acked_at}:${acked_by}` → [event]
  for (const e of evs) {
    const what = `${e.device_name} ${KIND_LABEL[e.kind] || e.kind}`;
    const ev = { ...base, eventId: e.id, deviceId: e.device_id };
    events.push({ ...ev, ts: e.started_at, type: 'event', phase: 'open', title: `${what} 발생`, detail: e.detail || '',
      muted: !!e.muted, suppressed: e.suppressed_by != null });
    if (e.acked_at != null) {
      const k = `${e.acked_at}:${e.acked_by ?? ''}`;
      if (!acks.has(k)) acks.set(k, []);
      acks.get(k).push({ e, what });
    }
    if (e.ended_at != null) events.push({ ...ev, ts: e.ended_at, type: 'event', phase: 'close', title: `${what} 복구`, durationMs: e.ended_at - e.started_at });
  }
  for (const list of acks.values()) {
    const { e, what } = list[0];
    const user = e.acked_name || (e.acked_by == null ? null : '(삭제된 사용자)');
    if (list.length === 1) events.push({ ...base, ts: e.acked_at, type: 'event', phase: 'ack', title: `${what} 확인`, user, eventId: e.id, deviceId: e.device_id });
    else {
      const names = list.slice(0, 5).map((x) => x.what).join(', ') + (list.length > 5 ? ` 외 ${list.length - 5}건` : '');
      events.push({ ...base, ts: e.acked_at, type: 'event', phase: 'ack', title: `이벤트 ${list.length}건 한꺼번에 확인`, detail: names, user });
    }
  }

  if (evs.length) {
    const notes = db.prepare(`SELECT id, event_id, device_id, device_name, text, username, created_at FROM event_notes
      WHERE corp_id = ? AND event_id IN (SELECT value FROM json_each(?)) ORDER BY created_at LIMIT ?`)
      .all(inc.corp_id, JSON.stringify(evs.map((e) => e.id)), NOTES_PER_INCIDENT);
    for (const n of notes) {
      people.push({ ...base, ts: n.created_at, type: 'enote', title: `조치 기록 · ${n.device_name}`, detail: n.text, user: n.username, eventId: n.event_id, deviceId: n.device_id });
    }
  }
  for (const n of db.prepare('SELECT * FROM incident_notes WHERE incident_id = ? ORDER BY created_at, id LIMIT ?').all(inc.id, NOTES_PER_INCIDENT)) {
    people.push({ ...base, ts: n.created_at, type: 'note', title: '사건 메모', detail: n.text, user: n.username, noteId: n.id, canDelete: !!canDelete(n) });
  }
  const audits = db.prepare(`SELECT ts, username, action, detail FROM audit_log WHERE corp_id = ? AND target = ? AND action IN (SELECT value FROM json_each(?))
    ORDER BY ts LIMIT 200`).all(inc.corp_id, `사건 #${inc.id}`, JSON.stringify(ACTIONS));
  for (const a of audits) {
    const d = parseDetail(a.detail) || {};
    const title = a.action === 'incident.assign' ? (d.assignee ? `담당자 지정 → ${d.assignee}` : '담당자 해제') : '사건 메모 삭제';
    people.push({ ...base, ts: a.ts, type: 'action', title, user: a.username || null });
  }

  events.sort((x, y) => x.ts - y.ts || rankOf(x) - rankOf(y));
  const kept = events.slice(0, TIMELINE_MAX);
  const items = [...fixed, ...people, ...kept].sort((x, y) => x.ts - y.ts || rankOf(x) - rankOf(y));
  return { items, omitted: events.length - kept.length };
}
