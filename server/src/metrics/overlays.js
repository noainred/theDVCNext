// 추이 그래프 위에 겹쳐 보일 것 — 그 기간의 이벤트(발생~복구 구간) · 구성 변경 · 조치 기록.
// '그때 무슨 일이 있었나' 를 그래프에서 바로 보게 한다(장비 활동 타임라인과 같은 원천, 기간만 그래프에 맞춤).
// 범위: 장비가 지금 속한 법인(corpId) — 구성 변경·조치 기록은 그 법인 것만(이관 전 다른 법인 기록은 타임라인처럼 보이지 않음).
import { KIND_LABEL } from '../edge/events.js';
import { CONFIG_FIELDS } from '../inventory/inventory.js';

export const MAX_OVERLAYS = 300;
const clip = (s, n) => (s == null ? '' : String(s).slice(0, n));

/**
 * fromMs ~ toMs 와 겹치는 것들(가까운 것 먼저 MAX_OVERLAYS 개, 그 뒤 시각순).
 * 반환 { items: [{ type: 'event'|'config'|'note', at, end?, label, detail, muted?, eventId? }], truncated }
 *   event 의 end 는 복구 시각(아직 열려 있으면 null). at 이 기간 앞이면 그대로 둔다(그래프는 왼쪽 끝에 붙여 그린다).
 */
export function deviceOverlays(db, corpId, deviceId, fromMs, toMs) {
  const items = [];
  for (const e of db.prepare(`SELECT id, kind, started_at, ended_at, detail, muted FROM events
      WHERE device_id = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at DESC LIMIT ?`).all(deviceId, toMs, fromMs, MAX_OVERLAYS + 1)) {
    items.push({ type: 'event', at: e.started_at, end: e.ended_at ?? null, label: KIND_LABEL[e.kind] || e.kind, detail: clip(e.detail, 160), muted: !!e.muted, eventId: e.id });
  }
  for (const c of db.prepare(`SELECT ts, field, old_value, new_value FROM config_changes
      WHERE device_id = ? AND corp_id = ? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT ?`).all(deviceId, corpId, fromMs, toMs, MAX_OVERLAYS + 1)) {
    items.push({ type: 'config', at: c.ts, label: `${CONFIG_FIELDS[c.field] || c.field} 변경`, detail: `${clip(c.old_value, 80) || '—'} → ${clip(c.new_value, 80) || '—'}` });
  }
  for (const n of db.prepare(`SELECT event_id, kind, text, username, created_at FROM event_notes
      WHERE device_id = ? AND corp_id = ? AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT ?`).all(deviceId, corpId, fromMs, toMs, MAX_OVERLAYS + 1)) {
    items.push({ type: 'note', at: n.created_at, label: `조치 기록 · ${KIND_LABEL[n.kind] || n.kind}`, detail: `${n.username ? `${n.username}: ` : ''}${clip(n.text, 160)}`, eventId: n.event_id ?? null });
  }
  // 가까운 것(늦게 시작한 것) 먼저 상한까지 — 그 뒤 시각순
  items.sort((a, b) => b.at - a.at);
  const truncated = items.length > MAX_OVERLAYS;
  return { items: items.slice(0, MAX_OVERLAYS).sort((a, b) => a.at - b.at), truncated };
}
