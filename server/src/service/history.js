// 서비스 상태 기록 — 5분마다 모든 서비스의 상태(문제·주의·정상)를 판정해 구간(service_status_seg)으로 남긴다.
//   같은 상태가 이어지면 마지막 구간의 끝만 늘리고, 바뀌면 새 구간을 앞 판정 시각에서 시작한다(바뀐 시각은 앞 판정과 이번 판정 사이 어딘가 —
//   그 사이는 새 상태로 칠한다). 포탈이 멈춰 GAP 넘게 판정이 없었으면 새 구간은 지금 시작하고, 빈 틈은 '기록 없음' 으로 보인다.
//   판정은 화면과 같은 buildServices 하나(판정 코어 복제 금지). 법인 사이에서 이벤트 루프에 양보하고, 법인마다 쓰기는 tx 하나.
//   서비스에 점검 시간이 걸려 있으면(maint.js) 구간에 maint = 1 을 적는다 — 상태는 판정 그대로, 점검 표시가 바뀌면 새 구간.
import { tx } from '../db.js';
import { buildServices } from './services.js';
import { enqueueService } from '../notify/notify.js';
import { serviceMaintMap } from './maint.js';
import { writeDaily, pruneServiceDaily } from './trend.js';

export const STEP_MS = 5 * 60000;
export const GAP_MS = 12 * 60000; // 판정을 두 번 넘게 놓치면 끊긴 것으로
export const KEEP_DAYS = 30;
const DAY = 86400000;
const RANK = { ok: 0, warn: 1, bad: 2 };
const NO_MAINT = new Map();
const MAX_REASON = 200;

/** 구간의 사유 — 문제·주의 중 가장 급한 살펴볼 것 한 줄(정상이면 없음). */
export function reasonOf(svc) {
  const top = svc.insights.find((x) => x.level === 'bad' || x.level === 'warn');
  return svc.status === 'ok' || !top ? null : top.text.slice(0, MAX_REASON);
}

export const ALERT_LEVELS = Object.freeze(['off', 'bad', 'warn']);
const reaches = (level, status) => (level === 'bad' ? status === 'bad' : level === 'warn' ? status === 'bad' || status === 'warn' : false);

/** 서비스 알림 — 알림 기준에 닿으면 한 번 열고(open), 기준 아래로 내려오면 닫는다(close). 연 시각은 services 에 남겨 재시작해도 다시 열지 않는다.
 *  기준을 바꾸면 고치기(PATCH)가 연 시각을 지워 조용히 닫는다(여기서 '복구' 를 보내지 않게). corpCode 는 알림 문구용.
 *  maint = 점검 중인 서비스(serviceMaintMap — 법인 전체 점검 포함). 점검 중이면 열지 않는다 — 끝난 뒤에도 기준을 넘고 있으면 그때 연다.
 *  주지 않으면 그 자리에서 읽는다. */
export function alertStates(db, corpId, corpCode, services, at, maint = null) {
  const rows = new Map(db.prepare('SELECT id, alert_level, alert_open_at FROM services WHERE corp_id = ?').all(corpId).map((r) => [r.id, r]));
  const setOpen = db.prepare('UPDATE services SET alert_open_at = ? WHERE id = ?');
  let sent = 0;
  const inMaint = maint || serviceMaintMap(db, services.map((s) => ({ id: s.id, corpId, key: s.key })), at);
  for (const s of services) {
    const r = rows.get(s.id);
    if (!r) continue;
    const hit = reaches(r.alert_level, s.status);
    const info = { id: s.id, key: s.key, name: s.name, corpCode, tier: s.tier, status: s.status, reason: reasonOf(s) };
    if (hit && r.alert_open_at === null) {
      if (!inMaint.has(s.id)) { setOpen.run(at, s.id); sent += enqueueService(db, corpId, 'open', info, at); }
    }
    else if (!hit && r.alert_open_at !== null) { setOpen.run(null, s.id); sent += enqueueService(db, corpId, 'close', { ...info, minutes: Math.round((at - r.alert_open_at) / 60000) }, at); }
  }
  return sent;
}

/** 한 법인의 판정 결과를 구간으로 적는다(tx 하나). 이미 그 시각 이후를 적었으면(시계가 되돌아감) 건너뛴다. maint = 점검 중인 서비스 id 의 Map(없으면 모두 아님). */
export function recordStates(db, corpId, services, at, maint = NO_MAINT) {
  return tx(db, () => writeSegments(db, corpId, services, at, maint));
}

/** recordStates 의 본체 — 부르는 쪽 트랜잭션 안에서. */
function writeSegments(db, corpId, services, at, maint) {
  const last = db.prepare('SELECT id, status, maint, end_at FROM service_status_seg WHERE service_id = ? ORDER BY start_at DESC LIMIT 1');
  const extend = db.prepare('UPDATE service_status_seg SET end_at = ? WHERE id = ?');
  const insert = db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason, maint) VALUES (?, ?, ?, ?, ?, ?, ?)');
  let changed = 0;
  for (const s of services) {
    const l = last.get(s.id);
    if (l && at <= l.end_at) continue;
    const fresh = l && at - l.end_at <= GAP_MS;
    const m = maint.has(s.id) ? 1 : 0;
    if (fresh && l.status === s.status && l.maint === m) { extend.run(at, l.id); continue; }
    insert.run(s.id, corpId, s.status, fresh ? l.end_at : at, at, reasonOf(s), m);
    changed += 1;
  }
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
      const { services } = buildServices(db, [c], at);
      const maint = serviceMaintMap(db, services.map((s) => ({ id: s.id, corpId: c.id, key: s.key })), at);
      tx(db, () => { writeSegments(db, c.id, services, at, maint); alertStates(db, c.id, c.code, services, at, maint); writeDaily(db, c.id, services, at); });
      corps += 1;
      await new Promise((r) => setImmediate(r));
    }
  } finally { running = false; }
  return { corps };
}

export function pruneServiceHistory(db, at = Date.now()) {
  pruneServiceDaily(db, at);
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

/** 카드용 띠의 점검 표시 — 칸 안에 점검 구간이 조금이라도 있으면 true. 점검 기록이 있는 서비스만 Map 에 넣는다. */
export function maintStripsFor(db, serviceIds, at = Date.now(), { hours = 24, slots = 48 } = {}) {
  const out = new Map();
  if (!serviceIds.length) return out;
  const since = at - hours * 3600000;
  const w = (at - since) / slots;
  const rows = db.prepare(`SELECT service_id AS id, start_at AS s, end_at AS e FROM service_status_seg
    WHERE service_id IN (SELECT value FROM json_each(?)) AND maint = 1 AND end_at >= ? AND start_at <= ?`).all(JSON.stringify(serviceIds), since, at);
  for (const r of rows) {
    if (!out.has(r.id)) out.set(r.id, new Array(slots).fill(false));
    const cells = out.get(r.id);
    const from = Math.max(0, Math.floor((Math.max(r.s, since) - since) / w));
    const to = Math.min(slots - 1, Math.floor((Math.min(r.e, at) - since) / w));
    for (let i = from; i <= to; i += 1) cells[i] = true;
  }
  return out;
}

/** 상세용 — 기간 안 구간(잘라서)·상태별 시간·바뀐 때(최근 먼저, 100개). 기록 없음 = 기간 − 구간 합. ms.maint = 점검 표시 구간 합(상태별 시간과 겹친다). */
export function serviceHistory(db, serviceId, at = Date.now(), days = 7) {
  const since = at - days * DAY;
  const rows = db.prepare(`SELECT status, maint, start_at AS s, end_at AS e, reason FROM service_status_seg
    WHERE service_id = ? AND end_at >= ? AND start_at <= ? ORDER BY start_at`).all(serviceId, since, at);
  const first = db.prepare('SELECT MIN(start_at) AS t FROM service_status_seg WHERE service_id = ?').get(serviceId).t;
  const segments = rows.map((r) => ({ status: r.status, maint: r.maint === 1, from: Math.max(r.s, since), to: Math.min(r.e, at), reason: r.reason }));
  const ms = { ok: 0, warn: 0, bad: 0, none: 0, maint: 0 };
  for (const g of segments) { ms[g.status] += g.to - g.from; if (g.maint) ms.maint += g.to - g.from; }
  ms.none = Math.max(0, (at - since) - ms.ok - ms.warn - ms.bad);
  const changes = [];
  for (let i = 0; i < rows.length; i += 1) {
    const prev = rows[i - 1];
    if (rows[i].s < since && i === 0) continue; // 기간 앞에서 시작한 구간은 '바뀐 때' 가 아니다
    const gap = !prev || rows[i].s > prev.e;
    changes.push({ at: rows[i].s, status: rows[i].status, prev: gap ? null : prev.status, reason: rows[i].reason, maint: rows[i].maint === 1, prevMaint: gap ? null : prev.maint === 1 });
  }
  changes.reverse();
  return { since, until: at, days, firstAt: first ?? null, segments, ms, changes: changes.slice(0, 100), moreChanges: Math.max(0, changes.length - 100), stepMs: STEP_MS };
}
