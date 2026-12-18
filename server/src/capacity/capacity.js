// 용량 한눈에 — 법인마다 클러스터 N+1 · 데이터스토어(기준 이상·접근 불가·곧 가득 참) · 장비 용량 예측(곧 가득 참) · 스토리지(기준 넘음)를 센다.
// 새로 판정하지 않는다(과할당·쏠림만 그때 계산 — cluster/clusters.js·balance.js) — 각 모듈이 이미 계산해 둔 결과(clusters · datastores · datastore_forecasts · device_forecasts · device_storage ·
// host_maintenance)를 모은다. 유지보수 모드 호스트는 클러스터 여유에서 빠지므로 여기서 같이 센다.
import { DEFAULT_DATASTORE_PCT } from '../datastore/datastores.js';
import { corpStorage } from '../storage/storage.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { F, F_ORDER, fOut } from '../insight/routes.js';
import { maintCountsByCorp } from '../hostmaint/hostmaint.js';
import { getAlerting } from '../settings.js';
import { overcommitCounts, imbalancedClusters } from '../cluster/clusters.js';

export const SOON_DAYS = 30;

const emptyCorp = () => ({
  clusters: { total: 0, over: 0, tight: 0, single: 0, haOff: 0, overcommit: 0, imbalanced: 0, soon: 0 },
  datastores: { total: 0, hot: 0, inaccessible: 0, soon: 0 },
  forecasts: { soon: 0 },
  storage: { total: 0, over: 0 },
  maint: { hosts: 0, long: 0 },
});

/** corps = [{ id, code, name }] — 볼 수 있는 법인만 넘긴다. */
export function capacitySummary(db, corps, at = Date.now()) {
  const ids = JSON.stringify(corps.map((c) => c.id));
  const by = new Map(corps.map((c) => [c.id, { corpId: c.id, code: c.code, name: c.name, ...emptyCorp() }]));
  for (const r of db.prepare(`SELECT c.corp_id, c.status, COUNT(*) AS n, SUM(c.ha = 0) AS ha_off FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?)) GROUP BY c.corp_id, c.status`).all(ids)) {
    const x = by.get(r.corp_id).clusters;
    x.total += r.n; x.haOff += r.ha_off || 0;
    if (r.status in x) x[r.status] += r.n;
  }
  for (const [corpId, n] of overcommitCounts(db, corps.map((c) => c.id))) by.get(corpId).clusters.overcommit = n;
  for (const x of imbalancedClusters(db, corps.map((c) => c.id))) by.get(x.corpId).clusters.imbalanced += 1;
  // 여유가 바닥날 클러스터 — N+1 100% 예상이 SOON_DAYS 안(cluster/forecast.js, 인사이트 10분 주기)
  for (const r of db.prepare(`SELECT f.corp_id, COUNT(*) AS n FROM cluster_forecasts f JOIN clusters c ON c.vcenter_id = f.vcenter_id AND c.cl_key = f.cl_key JOIN devices v ON v.id = f.vcenter_id
    WHERE v.status != 'retired' AND f.days_to_full <= ? AND f.corp_id IN (SELECT value FROM json_each(?)) GROUP BY f.corp_id`).all(SOON_DAYS, ids)) {
    by.get(r.corp_id).clusters.soon = r.n;
  }
  for (const r of db.prepare(`SELECT s.corp_id, COUNT(*) AS n,
      SUM(s.accessible IS NOT 0 AND s.used_pct >= ?) AS hot,
      SUM(s.accessible = 0 AND COALESCE(s.maintenance, '') != 'inMaintenance') AS bad,
      SUM(f.days_to_full IS NOT NULL AND f.days_to_full <= ?) AS soon
    FROM datastores s JOIN devices v ON v.id = s.vcenter_id LEFT JOIN datastore_forecasts f ON f.vcenter_id = s.vcenter_id AND f.ds_key = s.ds_key
    WHERE v.status != 'retired' AND s.corp_id IN (SELECT value FROM json_each(?)) GROUP BY s.corp_id`).all(DEFAULT_DATASTORE_PCT, SOON_DAYS, ids)) {
    Object.assign(by.get(r.corp_id).datastores, { total: r.n, hot: r.hot || 0, inaccessible: r.bad || 0, soon: r.soon || 0 });
  }
  for (const r of db.prepare(`SELECT f.corp_id, COUNT(*) AS n FROM device_forecasts f JOIN devices d ON d.id = f.device_id
    WHERE d.status != 'retired' AND f.days_to_full IS NOT NULL AND f.days_to_full <= ? AND f.corp_id IN (SELECT value FROM json_each(?)) GROUP BY f.corp_id`).all(SOON_DAYS, ids)) {
    by.get(r.corp_id).forecasts.soon = r.n;
  }
  const alerting = getAlerting(db);
  for (const [corpId, m] of maintCountsByCorp(db, corps.map((c) => c.id), at, alerting)) by.get(corpId).maint = m;
  const all = listPolicies(db);
  for (const c of corps) {
    const st = corpStorage(db, c.id, at, policiesForCorp(db, c.id, all)).total;
    by.get(c.id).storage = { total: st.counted + st.excluded, over: st.over };
  }
  const rows = [...by.values()];
  const totals = emptyCorp();
  for (const r of rows) for (const k of Object.keys(totals)) for (const f of Object.keys(totals[k])) totals[k][f] += r[k][f];
  return { soonDays: SOON_DAYS, datastorePct: DEFAULT_DATASTORE_PCT, maintLongDays: alerting.maintLongDays, corps: rows, totals };
}

/** 장비 용량 예측 중 days 안에 가득 찰 것(가까운 순). */
export function soonForecasts(db, corpIds, days = SOON_DAYS, limit = 50) {
  return db.prepare(`${F} WHERE d.status != 'retired' AND f.days_to_full IS NOT NULL AND f.days_to_full <= ? AND f.corp_id IN (SELECT value FROM json_each(?)) ${F_ORDER} LIMIT ?`)
    .all(days, JSON.stringify(corpIds), limit).map(fOut);
}
