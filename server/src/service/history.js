// 서비스 상태 기록 — 5분마다 모든 서비스의 상태(문제·주의·정상)를 판정해 구간(service_status_seg)으로 남긴다.
//   같은 상태가 이어지면 마지막 구간의 끝만 늘리고, 바뀌면 새 구간을 앞 판정 시각에서 시작한다(바뀐 시각은 앞 판정과 이번 판정 사이 어딘가 —
//   그 사이는 새 상태로 칠한다). 포탈이 멈춰 GAP 넘게 판정이 없었으면 새 구간은 지금 시작하고, 빈 틈은 '기록 없음' 으로 보인다.
//   판정은 화면과 같은 buildServices 하나(판정 코어 복제 금지). 법인 사이에서 이벤트 루프에 양보하고, 법인마다 쓰기는 tx 하나.
import { tx } from '../db.js';
import { buildServices } from './services.js';

export const STEP_MS = 5 * 60000;
export const GAP_MS = 12 * 60000; // 판정을 두 번 넘게 놓치면 끊긴 것으로
export const KEEP_DAYS = 30;
const DAY = 86400000;
const RANK = { ok: 0, warn: 1, bad: 2 };
const MAX_REASON = 200;

/** 구간의 사유 — 문제·주의 중 가장 급한 살펴볼 것 한 줄(정상이면 없음). */
export function reasonOf(svc) {
  const top = svc.insights.find((x) => x.level === 'bad' || x.level === 'warn');
  return svc.status === 'ok' || !top ? null : top.text.slice(0, MAX_REASON);
}

/** 한 법인의 판정 결과를 구간으로 적는다. 이미 그 시각 이후를 적었으면(시계가 되돌아감) 건너뛴다. */
export function recordStates(db, corpId, services, at) {
  const last = db.prepare('SELECT id, status, end_at FROM service_status_seg WHERE service_id = ? ORDER BY start_at DESC LIMIT 1');
  const extend = db.prepare('UPDATE service_status_seg SET end_at = ? WHERE id = ?');
  const insert = db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason) VALUES (?, ?, ?, ?, ?, ?)');
  let changed = 0;
  tx(db, () => {
    for (const s of services) {
      const l = last.get(s.id);
      if (l && at <= l.end_at) continue;
      const fresh = l && at - l.end_at <= GAP_MS;
      if (fresh && l.status === s.status) { extend.run(at, l.id); continue; }
      insert.run(s.id, corpId, s.status, fresh ? l.end_at : at, at, reasonOf(s));
      changed += 1;
    }
  });
  return changed;
}

let running = false;
/** 서비스가 있는 법인마다 판정해 적는다. 재진입하지 않는다(앞 판정이 길어지면 이번 차례는 건너뜀). */
export async function refreshServiceStates(db, at = Date.now()) {
  if (running) return { skipped: true };
  running = true;
  let corps = 0;
  try {
    const list = db.prepare('SELECT c.id, c.code, c.name FROM corporations c WHERE EXISTS (SELECT 1 FROM services s WHERE s.corp_id = c.id) ORDER BY c.id').all();
    for (const c of list) {
      recordStates(db, c.id, buildServices(db, [c], at).services, at);
      corps += 1;
      await new Promise((r) => setImmediate(r));
    }
  } finally { running = false; }
  return { corps };
}

export function pruneServiceHistory(db, at = Date.now()) {
  return db.prepare('DELETE FROM service_status_seg WHERE end_at < ?').run(at - KEEP_DAYS * DAY).changes;
}

const worse = (a, b) => (a === null || RANK[b] > RANK[a] ? b : a);

/** 카드용 띠 — 지난 hours 시간을 slots 칸으로 나눠 칸마다 가장 나쁜 상태(기록이 없으면 null). */
export function stripsFor(db, serviceIds, at = Date.now(), { hours = 24, slots = 48 } = {}) {
  const out = new Map(serviceIds.map((id) => [id, new Array(slots).fill(null)]));
  if (!serviceIds.length) return out;
  const since = at - hours * 3600000;
  const w = (at - since) / slots;
  const rows = db.prepare(`SELECT service_id AS id, status, start_at AS s, end_at AS e FROM service_status_seg
    WHERE service_id IN (SELECT value FROM json_each(?)) AND end_at >= ? AND start_at <= ?`).all(JSON.stringify(serviceIds), since, at);
  for (const r of rows) {
    const cells = out.get(r.id);
    const from = Math.max(0, Math.floor((Math.max(r.s, since) - since) / w));
    const to = Math.min(slots - 1, Math.floor((Math.min(r.e, at) - since) / w));
    for (let i = from; i <= to; i += 1) cells[i] = worse(cells[i], r.status);
  }
  return out;
}

/** 상세용 — 기간 안 구간(잘라서)·상태별 시간·바뀐 때(최근 먼저, 100개). 기록 없음 = 기간 − 구간 합. */
export function serviceHistory(db, serviceId, at = Date.now(), days = 7) {
  const since = at - days * DAY;
  const rows = db.prepare(`SELECT status, start_at AS s, end_at AS e, reason FROM service_status_seg
    WHERE service_id = ? AND end_at >= ? AND start_at <= ? ORDER BY start_at`).all(serviceId, since, at);
  const first = db.prepare('SELECT MIN(start_at) AS t FROM service_status_seg WHERE service_id = ?').get(serviceId).t;
  const segments = rows.map((r) => ({ status: r.status, from: Math.max(r.s, since), to: Math.min(r.e, at), reason: r.reason }));
  const ms = { ok: 0, warn: 0, bad: 0, none: 0 };
  for (const g of segments) ms[g.status] += g.to - g.from;
  ms.none = Math.max(0, (at - since) - ms.ok - ms.warn - ms.bad);
  const changes = [];
  for (let i = 0; i < rows.length; i += 1) {
    const prev = rows[i - 1];
    if (rows[i].s < since && i === 0) continue; // 기간 앞에서 시작한 구간은 '바뀐 때' 가 아니다
    const gap = !prev || rows[i].s > prev.e;
    changes.push({ at: rows[i].s, status: rows[i].status, prev: gap ? null : prev.status, reason: rows[i].reason });
  }
  changes.reverse();
  return { since, until: at, days, firstAt: first ?? null, segments, ms, changes: changes.slice(0, 100), moreChanges: Math.max(0, changes.length - 100), stepMs: STEP_MS };
}
