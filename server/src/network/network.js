// 네트워크 스위치 포트 현황 — 엣지가 Arista eAPI · Cisco NX-API 로 읽은 요약(device_network).
//   CPU·메모리는 device_status 로, 환경(팬·전원·온도)·모델·시리얼은 device_hardware 로, OS 버전은 구성 변경 추적으로 간다. 이 표는 포트·오류만 둔다.
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { numOrNull } from '../numOrNull.js';
import { now } from '../db.js';
import { wrap } from '../validate.js';

export const STALE_MS = 2 * 3600 * 1000;
const MAX_LIST = 20;
const cnt = (v, hi = 1e6) => { const n = numOrNull(v); return n === null || n < 0 || n > hi ? null : Math.floor(n); };
const s64 = (v) => (typeof v === 'string' && v ? v.slice(0, 64) : null);

/** 엣지가 보낸 network 정제 — 아는 필드만, 개수 상한, 음수·범위 밖은 null. */
export function sanitizeNetwork(n) {
  if (!n || typeof n !== 'object' || Array.isArray(n)) return null;
  const p = n.ports && typeof n.ports === 'object' && !Array.isArray(n.ports) ? n.ports : null;
  const ports = p ? { up: cnt(p.up), down: cnt(p.down), adminDown: cnt(p.adminDown), errDisabled: cnt(p.errDisabled) } : null;
  return {
    ports: ports && Object.values(ports).some((v) => v !== null) ? ports : null,
    errDisabled: (Array.isArray(n.errDisabled) ? n.errDisabled : []).map(s64).filter(Boolean).slice(0, MAX_LIST),
    errorsDelta: cnt(n.errorsDelta, 1e15),
    topErrors: (Array.isArray(n.topErrors) ? n.topErrors : []).slice(0, 10).filter((e) => e && typeof e === 'object' && s64(e.name))
      .map((e) => ({ name: s64(e.name), delta: cnt(e.delta, 1e15) })).filter((e) => e.delta !== null),
  };
}

export function networkOut(row, at) {
  if (!row) return null;
  let d;
  try { d = JSON.parse(row.data); } catch { return null; }
  return { ...d, observedAt: row.observed_at, stale: at - row.observed_at > STALE_MS };
}

/** 법인 스위치 포트 현황 — err-disabled·오류 증가 많은 순. */
export function corpNetwork(db, corpId, at) {
  const rows = db.prepare(
    `SELECT n.*, d.name, d.type, dc.code AS dc_code, h.health AS hw_health, s.cpu, s.memory
       FROM device_network n JOIN devices d ON d.id = n.device_id JOIN datacenters dc ON dc.id = d.datacenter_id
       LEFT JOIN device_hardware h ON h.device_id = n.device_id LEFT JOIN device_status s ON s.device_id = n.device_id
      WHERE n.corp_id = ? AND d.status != 'retired'`,
  ).all(corpId);
  const total = { up: 0, down: 0, adminDown: 0, errDisabled: 0, switches: rows.length, stale: 0, errorsDelta: null };
  const items = rows.map((row) => {
    const n = networkOut(row, at);
    if (!n || n.stale) total.stale += 1;
    else {
      if (n.ports) for (const k of ['up', 'down', 'adminDown', 'errDisabled']) total[k] += n.ports[k] || 0;
      if (n.errorsDelta != null) total.errorsDelta = (total.errorsDelta || 0) + n.errorsDelta;
    }
    return { deviceId: row.device_id, name: row.name, type: row.type, dc: row.dc_code, health: row.hw_health ?? null, cpu: row.cpu, memory: row.memory, ...(n || { error: '저장값을 읽지 못함' }) };
  });
  items.sort((a, b) => (b.ports?.errDisabled || 0) - (a.ports?.errDisabled || 0) || (b.errorsDelta || 0) - (a.errorsDelta || 0) || a.name.localeCompare(b.name));
  return { total, items };
}

export function networkRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  /** 법인 스위치 포트 현황. */
  r.get('/corps/:corpId/network', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    res.json(corpNetwork(db, c.id, now()));
  }));

  return r;
}
