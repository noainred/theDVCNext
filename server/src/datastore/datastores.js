// 데이터스토어별 용량 — vCenter 보고에 실린 데이터스토어 목록을 vCenter 장비 단위로 보관하고, '한 곳만 가득 참' 을 이벤트로 연다.
//   vCenter 장비의 디스크 사용률은 접근 가능한 데이터스토어 합계라 큰 데이터스토어 여럿이 비어 있으면 작은 한 곳이 가득 차도 가려진다.
//
//   이벤트(kind 'datastore', vCenter 장비): 접근 가능한 데이터스토어 중 사용률이 기준(thresholds.datastore, 기본 85% — vCenter 기본 경보의
//   '경고 75% · 위험 85%' 중 위험 값, 0 = 끔) 이상인 곳이 있거나, 유지보수가 아닌데 접근할 수 없는 곳이 있으면 열림.
//   값 = 넘은 곳 중 가장 높은 사용률(최신값). 이번 보고에 데이터스토어 목록이 없으면 판단하지 않는다.
//   용량을 모르는 데이터스토어는 넘은 것으로도 정상으로도 세지 않는다.
import { numOrNull } from '../numOrNull.js';
import { linreg } from '../insight/insights.js';
import { dailyPoints, addProjection, firstDay } from '../util/dailyTrend.js';

export const DEFAULT_DATASTORE_PCT = 85;
export const MAX_DATASTORES = 2000;
export const DAILY_KEEP_DAYS = 120;
const KEY_RE = /^[\w.:-]{1,80}$/;

const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const gb = (v) => { const n = numOrNull(v); return n === null || n < 0 || n > 1e9 ? null : Math.round(n * 10) / 10; };
export const usedPct = (cap, free) => (cap > 0 && free !== null && free <= cap ? Math.round(((cap - free) / cap) * 1000) / 10 : null);
export const datastorePct = (thresholds) => (thresholds?.datastore == null ? DEFAULT_DATASTORE_PCT : thresholds.datastore);
const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10); // KST 날짜

/** 엣지 데이터스토어 목록 정제 — 배열이 아니면 null(판단 안 함). 아는 필드만·키 중복은 첫 것만·상한. */
export function sanitizeDatastores(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.key !== 'string' || !KEY_RE.test(d.key) || seen.has(d.key)) continue;
    seen.add(d.key);
    const capacityGb = gb(d.capacityGb); const freeGb = gb(d.freeGb);
    out.push({
      key: d.key, name: str(d.name, 200) || d.key, type: str(d.type, 16), capacityGb, freeGb, uncommittedGb: gb(d.uncommittedGb),
      accessible: typeof d.accessible === 'boolean' ? d.accessible : null, maintenance: str(d.maintenance, 32),
      usedPct: usedPct(capacityGb, freeGb),
    });
    if (out.length >= MAX_DATASTORES) break;
  }
  return out;
}

/** 이벤트 조건 — { over:[...], inaccessible:[...], max } (th 0 이면 over 는 비움). */
export function datastoreCondition(items, th) {
  const over = th ? items.filter((d) => d.accessible !== false && d.usedPct !== null && d.usedPct >= th).sort((a, b) => b.usedPct - a.usedPct) : [];
  const inaccessible = items.filter((d) => d.accessible === false && d.maintenance !== 'inMaintenance');
  return { over, inaccessible, max: over.length ? over[0].usedPct : null };
}

/** 이벤트 내용 한 줄 — 접근 불가를 먼저, 넘은 곳은 높은 순 5곳. */
export function datastoreDetail(c) {
  const parts = [];
  if (c.inaccessible.length) parts.push(`접근 불가: ${c.inaccessible.slice(0, 3).map((d) => d.name).join(', ')}${c.inaccessible.length > 3 ? ` 외 ${c.inaccessible.length - 3}` : ''}`);
  if (c.over.length) parts.push(c.over.slice(0, 5).map((d) => `${d.name} ${d.usedPct}%`).join(' · ') + (c.over.length > 5 ? ` 외 ${c.over.length - 5}` : ''));
  return parts.join(' · ');
}

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서 부른다. vCenter 장비 하나의 목록을 통째 바꾸고, 날마다 가장 높은 사용률을 남긴다. */
export function datastoreWriter(db, corpId) {
  const del = db.prepare('DELETE FROM datastores WHERE vcenter_id = ?');
  const ins = db.prepare(`INSERT INTO datastores (vcenter_id, ds_key, corp_id, name, type, capacity_gb, free_gb, uncommitted_gb, used_pct, accessible, maintenance, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const daily = db.prepare(`INSERT INTO datastore_daily (vcenter_id, ds_key, day, used_pct) VALUES (?, ?, ?, ?)
    ON CONFLICT (vcenter_id, ds_key, day) DO UPDATE SET used_pct = MAX(used_pct, excluded.used_pct)`);
  const prune = db.prepare('DELETE FROM datastore_daily WHERE vcenter_id = ? AND day < ?');
  return (vcenterId, items, at) => {
    del.run(vcenterId);
    const day = ymd(at);
    for (const d of items) {
      ins.run(vcenterId, d.key, corpId, d.name, d.type, d.capacityGb, d.freeGb, d.uncommittedGb, d.usedPct, d.accessible === null ? null : d.accessible ? 1 : 0, d.maintenance, at);
      if (d.usedPct !== null && d.accessible !== false) daily.run(vcenterId, d.key, day, d.usedPct);
    }
    prune.run(vcenterId, ymd(at - DAILY_KEEP_DAYS * 86400000));
  };
}

const dsOut = (r) => ({
  vcenterId: r.vcenter_id, key: r.ds_key, name: r.name, type: r.type, capacityGb: r.capacity_gb, freeGb: r.free_gb, uncommittedGb: r.uncommitted_gb,
  usedPct: r.used_pct, accessible: r.accessible === null ? null : !!r.accessible, maintenance: r.maintenance, updatedAt: r.updated_at,
  // 씬 프로비저닝까지 다 쓰면 몇 % 인가 — (용량 − 남은 양 + 미할당) / 용량. 100% 를 넘으면 과할당.
  provisionedPct: r.capacity_gb > 0 && r.free_gb !== null && r.uncommitted_gb !== null ? Math.round(((r.capacity_gb - r.free_gb + r.uncommitted_gb) / r.capacity_gb) * 1000) / 10 : null,
  corpId: r.corp_id, corpCode: r.corp_code, vcenterName: r.vcenter_name, datacenterCode: r.dc_code,
  forecast: r.days_to_full == null ? null : { daysToFull: r.days_to_full, slopePerDay: r.slope_per_day, r2: r.r2 },
});

/** 한 vCenter 의 데이터스토어(사용률 높은 순). */
export function vcenterDatastores(db, vcenterId) {
  return db.prepare(`SELECT s.*, v.name AS vcenter_name, f.days_to_full, f.slope_per_day, f.r2 FROM datastores s JOIN devices v ON v.id = s.vcenter_id
    LEFT JOIN datastore_forecasts f ON f.vcenter_id = s.vcenter_id AND f.ds_key = s.ds_key WHERE s.vcenter_id = ?
    ORDER BY s.used_pct IS NULL, s.used_pct DESC, s.name`).all(vcenterId).map(dsOut);
}

/**
 * 범위 안 데이터스토어 중 문제 있는 곳(사용률 ≥ pct 또는 접근 불가, 유지보수 제외) — 높은 순. corpIds null = 전체.
 * 기준은 법인마다 정책이 다를 수 있어 여기서는 호출 쪽이 넘긴 pct 하나로 본다(현황 카드용 요약).
 */
export function hotDatastores(db, corpIds, pct, limit = 20) {
  const where = ["v.status != 'retired'", "((s.accessible = 0 AND COALESCE(s.maintenance, '') != 'inMaintenance') OR (s.accessible IS NOT 0 AND s.used_pct >= ?))"];
  const args = [pct];
  if (corpIds !== null) { where.push('s.corp_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(corpIds)); }
  const FROM = 'FROM datastores s JOIN devices v ON v.id = s.vcenter_id JOIN corporations c ON c.id = s.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id';
  const total = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${where.join(' AND ')}`).get(...args).n;
  const rows = db.prepare(`SELECT s.*, v.name AS vcenter_name, c.code AS corp_code, d.code AS dc_code, f.days_to_full, f.slope_per_day, f.r2 ${FROM}
    LEFT JOIN datastore_forecasts f ON f.vcenter_id = s.vcenter_id AND f.ds_key = s.ds_key WHERE ${where.join(' AND ')}
    ORDER BY s.accessible = 0 DESC, s.used_pct DESC LIMIT ?`).all(...args, limit).map(dsOut);
  const all = db.prepare(`SELECT COUNT(*) AS n FROM datastores s JOIN devices v ON v.id = s.vcenter_id WHERE v.status != 'retired'${corpIds !== null ? ' AND s.corp_id IN (SELECT value FROM json_each(?))' : ''}`)
    .get(...(corpIds !== null ? [JSON.stringify(corpIds)] : [])).n;
  return { total, all, rows, pct };
}

/**
 * 질문용 찾기 — mode: hot(기준 이상·접근 불가) · forecast(FORECAST_ASK_DAYS 안에 찰 것으로 예측된 것, 가까운 순) · all(전부, 사용률 높은 순).
 * datacenterIds 는 vCenter 의 데이터센터, name 은 데이터스토어·vCenter 이름 일부. { total, rows }.
 */
export const FORECAST_ASK_DAYS = 90;
export function findDatastores(db, corpIds, { mode = 'hot', pct = DEFAULT_DATASTORE_PCT, days = FORECAST_ASK_DAYS, datacenterIds = [], name = null, limit = 50 } = {}) {
  const where = ["v.status != 'retired'", 's.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [JSON.stringify(corpIds)];
  if (mode === 'hot') { where.push("((s.accessible = 0 AND COALESCE(s.maintenance, '') != 'inMaintenance') OR (s.accessible IS NOT 0 AND s.used_pct >= ?))"); args.push(pct); }
  if (mode === 'forecast') { where.push('f.days_to_full IS NOT NULL AND f.days_to_full <= ?'); args.push(days); }
  if (datacenterIds.length) { where.push('v.datacenter_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(datacenterIds)); }
  if (name) { where.push('(instr(lower(s.name), ?) > 0 OR instr(lower(v.name), ?) > 0)'); args.push(name.toLowerCase(), name.toLowerCase()); }
  const FROM = `FROM datastores s JOIN devices v ON v.id = s.vcenter_id JOIN corporations c ON c.id = s.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id
    LEFT JOIN datastore_forecasts f ON f.vcenter_id = s.vcenter_id AND f.ds_key = s.ds_key`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${where.join(' AND ')}`).get(...args).n;
  const order = mode === 'forecast' ? 'f.days_to_full, s.name' : 's.accessible = 0 DESC, s.used_pct IS NULL, s.used_pct DESC, s.name';
  const rows = db.prepare(`SELECT s.*, v.name AS vcenter_name, c.code AS corp_code, d.code AS dc_code, f.days_to_full, f.slope_per_day, f.r2 ${FROM}
    WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`).all(...args, limit).map(dsOut);
  return { total, rows };
}

// ── 가득 참 예측 ─────────────────────────────────────────────
// 장비 용량 예측과 같은 기준: 최근 30일 하루 값(그날 최고 사용률) 7개 이상 · 하루 +0.05%p 넘게 증가 · R² 0.5 이상일 때만. 직선 추정이라 실제와 다를 수 있다.
export const FORECAST_DAYS = 30;
const DAY = 86400000;
const dayNum = (ymdStr) => (Date.parse(`${ymdStr}T00:00:00+09:00`) / DAY); // KST 날짜 → epoch 일(소수)

/** 법인 하나의 데이터스토어 예측(DB 읽기만) — 은퇴한 vCenter·지금 목록에 없는 데이터스토어는 뺀다. */
export function computeDatastoreForecasts(db, corpId, at = Date.now()) {
  const since = ymd(at - FORECAST_DAYS * DAY);
  const rows = db.prepare(`SELECT y.vcenter_id, y.ds_key, y.day, y.used_pct FROM datastore_daily y
    JOIN datastores s ON s.vcenter_id = y.vcenter_id AND s.ds_key = y.ds_key JOIN devices v ON v.id = y.vcenter_id
    WHERE s.corp_id = ? AND v.status != 'retired' AND y.day >= ? ORDER BY y.vcenter_id, y.ds_key, y.day`).all(corpId, since);
  const series = new Map();
  for (const r of rows) {
    const k = `${r.vcenter_id}|${r.ds_key}`;
    if (!series.has(k)) series.set(k, { vcenterId: r.vcenter_id, key: r.ds_key, pts: [] });
    series.get(k).pts.push([dayNum(r.day), r.used_pct]);
  }
  const today = at / DAY;
  const out = [];
  for (const s of series.values()) {
    if (s.pts.length < 7) continue;
    const fit = linreg(s.pts);
    if (!fit || fit.slope <= 0.05 || fit.r2 < 0.5) continue;
    const current = fit.intercept + fit.slope * today;
    out.push({
      vcenterId: s.vcenterId, key: s.key, current: Math.round(current * 10) / 10, slopePerDay: Math.round(fit.slope * 100) / 100, r2: Math.round(fit.r2 * 100) / 100,
      days: s.pts.length, daysToFull: Math.round((current >= 100 ? 0 : (100 - current) / fit.slope) * 10) / 10, lastDay: Math.max(...s.pts.map((p) => p[0])),
    });
  }
  return out;
}

/** 저장 — 법인 하나의 예측을 통째 바꾼다(호출 쪽 트랜잭션 안에서). */
export function storeDatastoreForecasts(db, corpId, list, at = Date.now()) {
  db.prepare('DELETE FROM datastore_forecasts WHERE corp_id = ?').run(corpId);
  const ins = db.prepare(`INSERT INTO datastore_forecasts (vcenter_id, ds_key, corp_id, current, slope_per_day, r2, days, days_to_full, last_day, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const f of list) ins.run(f.vcenterId, f.key, corpId, f.current, f.slopePerDay, f.r2, f.days, f.daysToFull, f.lastDay, at);
}

/** 예고 이벤트(forecast)용 — vCenter 장비의 예측 항목으로 바꾼다. metric 'ds:<이름>' 은 내용에 '데이터스토어 <이름>' 으로 나온다. */
export function asDeviceForecasts(db, list) {
  if (!list.length) return [];
  const names = new Map(db.prepare(`SELECT vcenter_id, ds_key, name FROM datastores WHERE vcenter_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...new Set(list.map((f) => f.vcenterId))])).map((r) => [`${r.vcenter_id}|${r.ds_key}`, r.name]));
  return list.map((f) => ({ deviceId: f.vcenterId, metric: `ds:${names.get(`${f.vcenterId}|${f.key}`) || f.key}`, current: f.current, slopePerDay: f.slopePerDay, daysToFull: f.daysToFull, lastDay: f.lastDay }));
}

/**
 * 데이터스토어 한 곳의 하루 최고 사용률 추이 — [오늘−days+1, 오늘] 하루 한 점(없는 날은 null) + 가득 참 예측이 있으면 추정선 proj(util/dailyTrend.js).
 * → { name, days, points:[{ t, usedPct, proj? }], forecast:{ current, slopePerDay, r2, daysToFull } | null } | null(데이터스토어 없음)
 */
export function datastoreTrend(db, vcenterId, dsKey, days, at = Date.now()) {
  const s = db.prepare('SELECT name FROM datastores WHERE vcenter_id = ? AND ds_key = ?').get(vcenterId, dsKey);
  if (!s) return null;
  const rows = new Map(db.prepare('SELECT day, used_pct FROM datastore_daily WHERE vcenter_id = ? AND ds_key = ? AND day >= ?')
    .all(vcenterId, dsKey, firstDay(days, at)).map((r) => [r.day, r]));
  const f = db.prepare('SELECT current, slope_per_day, r2, days_to_full FROM datastore_forecasts WHERE vcenter_id = ? AND ds_key = ?').get(vcenterId, dsKey);
  const forecast = f ? { current: f.current, slopePerDay: f.slope_per_day, r2: f.r2, daysToFull: f.days_to_full } : null;
  const points = dailyPoints(rows, days, at, (r) => ({ usedPct: r?.used_pct ?? null }));
  if (forecast) addProjection(points, 'proj', forecast, { usedPct: null });
  return { name: s.name, days, points, forecast };
}
