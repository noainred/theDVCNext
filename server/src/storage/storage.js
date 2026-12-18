// 스토리지 용량·상태 — 엣지가 스토리지 REST(Unity·PowerStore)로 읽은 요약(device_storage).
//   용량 사용률은 device_status.disk 로도 들어가 지표 추이·용량 예측·임계 판정을 그대로 탄다. 이 표는 풀·경보 같은 세부만 둔다.
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { numOrNull } from '../numOrNull.js';
import { now } from '../db.js';
import { policiesForCorp } from '../policy/store.js';
import { monitoringFor } from '../policy/engine.js';
import { colToTags } from '../tags.js';
import { wrap } from '../validate.js';

const KINDS = new Set(['unity', 'powerstore']);
const HEALTH = new Set(['ok', 'warning', 'critical']);
const MAX_POOLS = 64;
const MAX_BYTES = 1e18; // 1 EB
export const STALE_MS = 2 * 3600 * 1000;

const bytes = (v) => { const n = numOrNull(v); return n === null || n < 0 || n > MAX_BYTES ? null : Math.floor(n); };
const cnt = (v) => { const n = numOrNull(v); return n === null || n < 0 || n > 1e6 ? null : Math.floor(n); };
const pct = (used, total) => (used !== null && total ? Math.round((used / total) * 1000) / 10 : null);
const s64 = (v) => (typeof v === 'string' && v ? v.slice(0, 64) : null);

/** 엣지가 보낸 storage 정제 — 아는 필드만, 상한, 사용 > 전체면 그 쌍은 버린다(null). */
export function sanitizeStorage(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const pair = (u, t) => { const used = bytes(u); const total = bytes(t); return used !== null && total !== null && used > total ? [null, null] : [used, total]; };
  const [usedBytes, totalBytes] = pair(s.usedBytes, s.totalBytes);
  const pools = (Array.isArray(s.pools) ? s.pools.slice(0, MAX_POOLS) : []).filter((p) => p && typeof p === 'object').map((p) => {
    const [u, t] = pair(p.usedBytes, p.totalBytes);
    return { name: s64(p.name) || '?', usedBytes: u, totalBytes: t, health: HEALTH.has(p.health) ? p.health : null };
  });
  const a = s.alerts && typeof s.alerts === 'object' && !Array.isArray(s.alerts) ? { critical: cnt(s.alerts.critical), major: cnt(s.alerts.major), minor: cnt(s.alerts.minor) } : null;
  return { kind: KINDS.has(s.kind) ? s.kind : null, usedBytes, totalBytes, pools, alerts: a && Object.values(a).some((v) => v !== null) ? a : null };
}

/** 저장 행 → 응답(사용률 계산·오래됨 표시). 행이 없거나 깨졌으면 null. */
export function storageOut(row, at) {
  if (!row) return null;
  let d;
  try { d = JSON.parse(row.data); } catch { return null; }
  return {
    kind: d.kind, usedBytes: d.usedBytes, totalBytes: d.totalBytes, usedPct: pct(d.usedBytes, d.totalBytes),
    pools: (d.pools || []).map((p) => ({ ...p, usedPct: pct(p.usedBytes, p.totalBytes) })),
    alerts: d.alerts, observedAt: row.observed_at, stale: at - row.observed_at > STALE_MS,
  };
}

/** 법인 스토리지 용량 — 장비별 + 합계(오래된 값·못 읽은 값은 합계에 넣지 않고 따로 센다). policies 는 그 법인 감시 정책. */
export function corpStorage(db, corpId, at, policies) {
  const resolve = monitoringFor(policies);
  const rows = db.prepare(
    `SELECT s.*, d.name, d.type, d.tags, dc.code AS dc_code, h.health AS hw_health
       FROM device_storage s JOIN devices d ON d.id = s.device_id JOIN datacenters dc ON dc.id = d.datacenter_id
       LEFT JOIN device_hardware h ON h.device_id = s.device_id
      WHERE s.corp_id = ? AND d.status != 'retired' ORDER BY d.name`,
  ).all(corpId);
  const total = { usedBytes: 0, totalBytes: 0, counted: 0, excluded: 0, over: 0 };
  const items = rows.map((row) => {
    const s = storageOut(row, at);
    const diskThreshold = resolve(colToTags(row.tags)).thresholds.disk ?? null;
    if (s && !s.stale && s.usedBytes !== null && s.totalBytes !== null) {
      total.usedBytes += s.usedBytes; total.totalBytes += s.totalBytes; total.counted += 1;
      if (diskThreshold !== null && s.usedPct !== null && s.usedPct >= diskThreshold) total.over += 1;
    } else total.excluded += 1;
    return { deviceId: row.device_id, name: row.name, type: row.type, dc: row.dc_code, health: HEALTH.has(row.hw_health) ? row.hw_health : null, diskThreshold, ...(s || { error: '저장값을 읽지 못함' }) };
  });
  items.sort((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1) || a.name.localeCompare(b.name));
  return { total: { ...total, usedPct: total.counted ? pct(total.usedBytes, total.totalBytes) : null }, items };
}

export function storageRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  /** 법인 스토리지 용량. */
  r.get('/corps/:corpId/storage', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    res.json(corpStorage(db, c.id, now(), policiesForCorp(db, c.id)));
  }));

  return r;
}
