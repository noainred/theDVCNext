// 장비 의존 관계(상위 장비) — 하위 장비 알림 억제.
// 장비마다 '상위 장비' 하나(같은 법인)를 둘 수 있다(예: ESXi 호스트 → ToR 스위치 → 코어 스위치).
// 상위 장비가 장애(down)·보고 끊김(stale) 상태일 때 새로 열린 하위 장비의 장애·보고 끊김·서비스 점검 실패는
//   기록·사건 묶기는 그대로 하고 알림만 보내지 않는다(events.suppressed_by = 상위 장비의 열린 이벤트 id).
//   그 이벤트가 닫힐 때의 복구 알림도 보내지 않는다(발생 알림을 안 보냈으므로).
// 이미 열려 있던 하위 장비 이벤트는 건드리지 않는다(이미 알림이 나갔다).

export const ROOT_KINDS = ['down', 'stale'];
export const CHILD_KINDS = new Set(['down', 'stale', 'check']);
export const MAX_DEPTH = 8;

/** 상위 장비를 따라 올라간 id 목록(가까운 순, 자기 자신 제외). 고리가 있으면 거기서 멈춘다. */
export function ancestors(db, deviceId, max = MAX_DEPTH) {
  const q = db.prepare('SELECT upstream_id FROM devices WHERE id = ?');
  const out = [];
  const seen = new Set([deviceId]);
  let cur = deviceId;
  for (let i = 0; i < max; i += 1) {
    const r = q.get(cur);
    const up = r && r.upstream_id;
    if (!up || seen.has(up)) break;
    out.push(up);
    seen.add(up);
    cur = up;
  }
  return out;
}

/**
 * 상위 장비 지정 검증 — 같은 법인 · 자기 자신 아님 · 고리 없음 · 깊이 MAX_DEPTH 이하.
 * 문제가 있으면 오류 문장, 괜찮으면 null.
 */
export function upstreamError(db, corpId, deviceId, upstreamId) {
  if (upstreamId === null) return null;
  if (deviceId !== null && upstreamId === deviceId) return '자기 자신을 상위 장비로 둘 수 없습니다.';
  const up = db.prepare('SELECT id FROM devices WHERE id = ? AND corp_id = ?').get(upstreamId, corpId);
  if (!up) return '상위 장비는 같은 법인의 장비여야 합니다.';
  const chain = ancestors(db, upstreamId, MAX_DEPTH + 1);
  if (deviceId !== null && chain.includes(deviceId)) return '상위 장비 관계가 고리가 됩니다.';
  if (chain.length >= MAX_DEPTH) return `상위 장비는 ${MAX_DEPTH}단계까지만 이을 수 있습니다.`;
  return null;
}

/**
 * 방금 연 이벤트들(changes 의 phase 'open') 중 억제할 것을 표시한다 — 호출 쪽 트랜잭션 안에서, 같은 보고의 이벤트를 모두 넣은 뒤에 부른다
 * (상위·하위가 같은 보고에서 함께 열려도 순서와 상관없이 판정되게).
 * 상위 장비 중 가장 가까운, 열린 down·stale 이벤트가 있는 장비를 원인으로 삼는다. 억제한 change 에는 suppressed = true.
 */
export function markSuppressed(db, changes) {
  const opens = changes.filter((c) => c.phase === 'open');
  if (!opens.length) return 0;
  const ev = db.prepare('SELECT device_id, kind FROM events WHERE id = ?');
  const rootQ = db.prepare(`SELECT id FROM events WHERE device_id = ? AND ended_at IS NULL AND kind IN (${ROOT_KINDS.map(() => '?').join(',')}) ORDER BY started_at LIMIT 1`);
  const set = db.prepare('UPDATE events SET suppressed_by = ? WHERE id = ?');
  let n = 0;
  for (const c of opens) {
    const e = ev.get(c.eventId);
    if (!e || !CHILD_KINDS.has(e.kind)) continue;
    for (const up of ancestors(db, e.device_id)) {
      const root = rootQ.get(up, ...ROOT_KINDS);
      if (root) { set.run(root.id, c.eventId); c.suppressed = true; n += 1; break; }
    }
  }
  return n;
}

/** 장비 상세용 — 상위 장비 사슬(가까운 순)과 바로 아래 하위 장비. */
export function dependencyOf(db, device) {
  const name = db.prepare('SELECT id, name, type FROM devices WHERE id = ?');
  const chain = ancestors(db, device.id).map((id) => name.get(id)).filter(Boolean);
  const children = db.prepare('SELECT id, name, type FROM devices WHERE upstream_id = ? ORDER BY name LIMIT 200').all(device.id);
  const childCount = db.prepare('SELECT COUNT(*) AS n FROM devices WHERE upstream_id = ?').get(device.id).n;
  return { upstream: chain, downstream: children, downstreamCount: childCount };
}
