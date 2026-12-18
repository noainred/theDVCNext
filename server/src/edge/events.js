// 장애 이벤트 — 엣지 보고로 상태가 바뀔 때 발생·복구를 남긴다.
//
//   down         : 엣지가 down 을 보고 → 열림, up 을 보고 → 닫힘. unknown 이면 판단하지 않고 그대로 둔다.
//   breach:<m>   : 지표가 임계치 이상 → 열림(값 갱신), 미만 → 닫힘. 값이 없으면(null) 그대로 둔다. 임계치가 없어지면 닫힘.
//   stale        : 보고가 '수집 주기 × 3' 넘게 없으면 주기 점검(sweepStale)이 연다. 다음 보고가 오면 닫힌다.
// '판단할 수 없음' 은 열지도 닫지도 않는다 — 못 읽은 값을 정상으로도 장애로도 세지 않는다.
import { METRICS, staleAfterMs } from './health.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { enqueueEvents } from '../notify/notify.js';

export const EVENT_RETENTION_MS = 90 * 24 * 3600 * 1000;

/**
 * 순수 함수 — 보고 1건과 열린 이벤트 종류로 열 것·닫을 것·갱신할 것을 정한다.
 * @returns {{ open: [{kind,value,threshold,detail}], close: [kind], update: [{kind,value}] }}
 */
export function diffConditions(report, thresholds, openKinds) {
  const open = []; const close = []; const update = [];
  const has = (k) => openKinds.has(k);
  if (report.state === 'down') { if (!has('down')) open.push({ kind: 'down', value: null, threshold: null, detail: report.detail || '' }); }
  else if (report.state === 'up' && has('down')) close.push('down');
  if (has('stale')) close.push('stale');
  for (const m of METRICS) {
    const k = `breach:${m}`;
    const th = thresholds?.[m];
    const v = report[m];
    if (th == null) { if (has(k)) close.push(k); continue; }
    if (v === null || v === undefined) continue;
    if (v >= th) { if (has(k)) update.push({ kind: k, value: v }); else open.push({ kind: k, value: v, threshold: th, detail: '' }); }
    else if (has(k)) close.push(k);
  }
  return { open, close, update };
}

/** 보고 반영 — 호출 쪽 트랜잭션 안에서 부른다. items: Map(name → 정제된 보고), ids: Map(name → deviceId). */
export function applyEvents(db, corpId, items, ids, monitoring, at) {
  const openRows = db.prepare('SELECT id, device_id, kind FROM events WHERE corp_id = ? AND ended_at IS NULL').all(corpId);
  const byDevice = new Map();
  for (const r of openRows) {
    if (!byDevice.has(r.device_id)) byDevice.set(r.device_id, new Map());
    byDevice.get(r.device_id).set(r.kind, r.id);
  }
  const ins = db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, value, threshold, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const end = db.prepare('UPDATE events SET ended_at = ? WHERE id = ?');
  const upd = db.prepare('UPDATE events SET value = MAX(COALESCE(value, ?), ?) WHERE id = ?');
  let opened = 0; let closed = 0;
  const changes = [];
  for (const [name, rep] of items) {
    const deviceId = ids.get(name);
    const cur = byDevice.get(deviceId) || new Map();
    const d = diffConditions(rep, monitoring.thresholds, new Set(cur.keys()));
    for (const o of d.open) {
      const info = ins.run(corpId, deviceId, o.kind, at, o.value, o.threshold, String(o.detail).slice(0, 200));
      changes.push({ eventId: Number(info.lastInsertRowid), phase: 'open' });
      opened += 1;
    }
    for (const k of d.close) { end.run(at, cur.get(k)); changes.push({ eventId: cur.get(k), phase: 'close' }); closed += 1; }
    for (const u of d.update) upd.run(u.value, u.value, cur.get(u.kind));
  }
  const queued = enqueueEvents(db, changes, at);
  return { opened, closed, queued };
}

/** 보고가 끊긴 장비에 stale 이벤트를 연다(엣지가 한 번이라도 보고한 장비만). 주기적으로 부른다. */
export function sweepStale(db, at = Date.now()) {
  const all = listPolicies(db);
  const corps = db.prepare('SELECT DISTINCT corp_id FROM device_status').all().map((r) => r.corp_id);
  const ins = db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail) VALUES (?, ?, 'stale', ?, ?)");
  let opened = 0;
  db.exec('BEGIN');
  try {
    for (const corpId of corps) {
      const limit = at - staleAfterMs(effectiveMonitoring(policiesForCorp(db, corpId, all)));
      const rows = db.prepare(
        `SELECT s.device_id, s.observed_at FROM device_status s
          WHERE s.corp_id = ? AND s.observed_at < ?
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.device_id = s.device_id AND e.kind = 'stale' AND e.ended_at IS NULL)`,
      ).all(corpId, limit);
      const changes = [];
      for (const r of rows) {
        changes.push({ eventId: Number(ins.run(corpId, r.device_id, r.observed_at, '엣지 보고가 끊김').lastInsertRowid), phase: 'open' });
        opened += 1;
      }
      enqueueEvents(db, changes, at);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return opened;
}

/** 오래 전에 닫힌 이벤트 정리 — 한 번에 최대 5,000건(긴 블로킹 방지). */
export function pruneEvents(db, at = Date.now()) {
  return db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ended_at IS NOT NULL AND ended_at < ? LIMIT 5000)')
    .run(at - EVENT_RETENTION_MS).changes;
}

export const KIND_LABEL = { down: '장애', stale: '보고 끊김', 'breach:cpu': 'CPU 임계 초과', 'breach:memory': '메모리 임계 초과', 'breach:disk': '디스크 임계 초과' };
