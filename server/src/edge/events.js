// 장애 이벤트 — 엣지 보고로 상태가 바뀔 때 발생·복구를 남긴다.
//
//   down         : 엣지가 down 을 보고 → 열림, up 을 보고 → 닫힘. unknown 이면 판단하지 않고 그대로 둔다.
//   breach:<m>   : 지표가 임계치 이상 → 열림(값 갱신), 미만 → 닫힘. 값이 없으면(null) 그대로 둔다. 임계치가 없어지면 닫힘.
//   hardware     : 엣지가 보낸 Redfish 전체 상태가 warning·critical → 열림(내용 = 이상 부속), ok → 닫힘. 하드웨어 값이 없으면 그대로.
//   stale        : 보고가 '수집 주기 × 3' 넘게 없으면 주기 점검(sweepStale)이 연다. 다음 보고가 오면 닫힌다.
// '판단할 수 없음' 은 열지도 닫지도 않는다 — 못 읽은 값을 정상으로도 장애로도 세지 않는다.
//
// 지속 시간(forMinutes > 0): down·breach 는 조건이 처음 보인 시각을 pending_conditions 에 적어 두고, 그 뒤 보고에서도
//   이어지며 forMinutes 가 지나야 이벤트를 연다(발생 시각 = 처음 보인 시각). 중간에 조건이 풀리면 대기를 지운다.
// 무음(점검 시간·운영 상태 '점검'): 이벤트는 열고 닫되 muted 로 표시하고 알림은 보내지 않는다.
import { COND_METRICS, condValue, staleAfterMs } from './health.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { enqueueEvents } from '../notify/notify.js';
import { mutedMap } from '../monitor/downtime.js';
import { assignIncident, closeIncidentIfDone } from '../incident/incidents.js';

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
  const hw = report.hardware?.health ?? null;
  if (hw === 'warning' || hw === 'critical') {
    if (!has('hardware')) open.push({ kind: 'hardware', value: null, threshold: null, detail: hardwareDetail(report.hardware) });
  } else if (hw === 'ok' && has('hardware')) close.push('hardware');
  for (const m of COND_METRICS) {
    const k = `breach:${m}`;
    const th = thresholds?.[m];
    const v = condValue(report, m);
    if (th == null) { if (has(k)) close.push(k); continue; }
    if (v === null || v === undefined) continue;
    if (v >= th) { if (has(k)) update.push({ kind: k, value: v }); else open.push({ kind: k, value: v, threshold: th, detail: '' }); }
    else if (has(k)) close.push(k);
  }
  return { open, close, update };
}

/** 조건이 '확실히 아님' 인 종류 — 대기(pending)를 지울 근거. 값이 없거나 상태가 unknown 이면 넣지 않는다. */
const KIND_KO = { temp: '온도', fan: '팬', psu: '전원공급장치', drive: '디스크', controller: '컨트롤러', cpu: '프로세서', memory: '메모리' };
export function hardwareDetail(hw) {
  const bad = (hw.components || []).filter((c) => c.health === 'warning' || c.health === 'critical');
  const head = hw.health === 'critical' ? '심각' : '경고';
  return `${head}: ${bad.length ? bad.slice(0, 6).map((c) => `${KIND_KO[c.kind] || c.kind} ${c.name}`).join(', ') + (bad.length > 6 ? ` 외 ${bad.length - 6}` : '') : '시스템 상태'}`;
}

export function falseKinds(report, thresholds) {
  const out = [];
  if (report.state === 'up') out.push('down');
  if (report.hardware?.health === 'ok') out.push('hardware');
  for (const m of COND_METRICS) {
    const th = thresholds?.[m];
    const v = condValue(report, m);
    if (th == null || (v !== null && v !== undefined && v < th)) out.push(`breach:${m}`);
  }
  return out;
}

/**
 * 보고 반영 — 호출 쪽 트랜잭션 안에서 부른다.
 * items: Map(name → 정제된 보고) · devices: Map(name → { id, tags[], status }) · resolve: (tags) → 감시 설정
 */
export function applyEvents(db, corpId, items, devices, resolve, at) {
  const openRows = db.prepare('SELECT id, device_id, kind, muted, incident_id FROM events WHERE corp_id = ? AND ended_at IS NULL').all(corpId);
  const byDevice = new Map();
  for (const r of openRows) {
    if (!byDevice.has(r.device_id)) byDevice.set(r.device_id, new Map());
    byDevice.get(r.device_id).set(r.kind, r);
  }
  const pendingRows = db.prepare('SELECT p.* FROM pending_conditions p JOIN devices d ON d.id = p.device_id WHERE d.corp_id = ?').all(corpId);
  const pending = new Map(pendingRows.map((p) => [`${p.device_id}|${p.kind}`, p]));
  const muted = mutedMap(db, corpId, at);
  const ins = db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, value, threshold, detail, muted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const end = db.prepare('UPDATE events SET ended_at = ? WHERE id = ?');
  const upd = db.prepare('UPDATE events SET value = MAX(COALESCE(value, ?), ?) WHERE id = ?');
  const pIns = db.prepare('INSERT INTO pending_conditions (device_id, kind, since, value) VALUES (?, ?, ?, ?)');
  const pUpd = db.prepare('UPDATE pending_conditions SET value = ? WHERE device_id = ? AND kind = ?');
  const pDel = db.prepare('DELETE FROM pending_conditions WHERE device_id = ? AND kind = ?');
  let opened = 0; let closed = 0; let held = 0;
  const changes = [];
  for (const [name, rep] of items) {
    const dev = devices.get(name);
    const deviceId = dev.id;
    const mon = resolve(dev.tags);
    const forMs = (mon.forMinutes || 0) * 60000;
    const isMuted = muted.has(deviceId);
    const cur = byDevice.get(deviceId) || new Map();
    const d = diffConditions(rep, mon.thresholds, new Set(cur.keys()));
    for (const k of falseKinds(rep, mon.thresholds)) {
      if (pending.has(`${deviceId}|${k}`)) { pDel.run(deviceId, k); pending.delete(`${deviceId}|${k}`); }
    }
    for (const o of d.open) {
      let startedAt = at;
      let value = o.value;
      if (forMs > 0) {
        const key = `${deviceId}|${o.kind}`;
        const p = pending.get(key);
        if (!p) { pIns.run(deviceId, o.kind, at, o.value); pending.set(key, { since: at, value: o.value }); held += 1; continue; }
        const v = p.value === null ? o.value : o.value === null ? p.value : Math.max(p.value, o.value);
        if (at - p.since < forMs) { pUpd.run(v, deviceId, o.kind); held += 1; continue; }
        pDel.run(deviceId, o.kind);
        pending.delete(key);
        startedAt = p.since;
        value = v;
      }
      const info = ins.run(corpId, deviceId, o.kind, startedAt, value, o.threshold, String(o.detail).slice(0, 200), isMuted ? 1 : 0);
      const eventId = Number(info.lastInsertRowid);
      changes.push({ eventId, phase: 'open', muted: isMuted, incident: assignIncident(db, eventId, corpId, deviceId, at) });
      opened += 1;
    }
    for (const k of d.close) {
      const e = cur.get(k);
      end.run(at, e.id);
      changes.push({ eventId: e.id, phase: 'close', muted: isMuted || !!e.muted, incidentClosed: closeIncidentIfDone(db, e.incident_id, at) });
      closed += 1;
    }
    for (const u of d.update) upd.run(u.value, u.value, cur.get(u.kind).id);
  }
  const queued = enqueueEvents(db, changes.filter((c) => !c.muted), at);
  return { opened, closed, held, queued, mutedChanges: changes.filter((c) => c.muted).length };
}

/** 보고가 끊긴 장비에 stale 이벤트를 연다(엣지가 한 번이라도 보고한 장비만). 주기적으로 부른다. */
export function sweepStale(db, at = Date.now()) {
  const all = listPolicies(db);
  const corps = db.prepare('SELECT DISTINCT corp_id FROM device_status').all().map((r) => r.corp_id);
  const ins = db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail, muted) VALUES (?, ?, 'stale', ?, ?, ?)");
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
      if (!rows.length) continue;
      const muted = mutedMap(db, corpId, at);
      const changes = [];
      for (const r of rows) {
        const m = muted.has(r.device_id);
        const eventId = Number(ins.run(corpId, r.device_id, r.observed_at, '엣지 보고가 끊김', m ? 1 : 0).lastInsertRowid);
        changes.push({ eventId, phase: 'open', muted: m, incident: assignIncident(db, eventId, corpId, r.device_id, at) });
        opened += 1;
      }
      enqueueEvents(db, changes.filter((c) => !c.muted), at);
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

export const KIND_LABEL = { down: '장애', stale: '보고 끊김', 'breach:cpu': 'CPU 임계 초과', 'breach:memory': '메모리 임계 초과', 'breach:disk': '디스크 임계 초과', 'breach:ready': 'CPU 준비율 임계 초과', 'breach:latency': '디스크 지연 임계 초과', hardware: '하드웨어 이상' };
