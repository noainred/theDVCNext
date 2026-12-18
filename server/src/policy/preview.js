// 감시 정책 미리보기 — 정책을 발행하기 전에 '이 임계치·지속 시간·태그 범위면 얼마나 울리는가' 를 보여 준다.
//   지금: 대상 장비의 최신 상태(오래된 보고 제외) 중 새 임계치를 넘는 장비.
//   지난 7일: 1시간 롤업의 최댓값이 임계치 이상인 시간이 이어진 구간을 '울렸을 횟수' 로 센다.
//     1시간 최댓값 기준이라 실제보다 많게 셀 수 있고, 지속 시간은 1시간 단위로 올림해 본다(추정).
// 읽기만 한다. 큰 표를 한 번 훑으므로 버튼으로만 부른다(폴링 금지).
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { COND_METRICS, condValue, staleAfterMs } from '../edge/health.js';
import { loadStatusMap } from '../edge/status.js';
import { policiesForCorp } from './store.js';
import { monitoringFor } from './engine.js';
import { RES_1H } from '../metrics/rollup.js';

export const PREVIEW_DAYS = 7;
const COL = { cpu: 'cpu_max', memory: 'mem_max', disk: 'disk_max', ready: 'rdy_max', latency: 'lat_max' };
const TOP = 20;

export function previewMonitoring(db, rules, corpIds, at = Date.now()) {
  const th = Object.fromEntries(COND_METRICS.filter((m) => rules.thresholds?.[m] != null).map((m) => [m, rules.thresholds[m]]));
  const metrics = Object.keys(th);
  const terms = rules.tagFilter ? parseTagFilter(rules.tagFilter).terms || [] : null;
  const needRun = Math.max(1, Math.ceil((rules.forMinutes || 0) / 60));
  const corps = new Map(db.prepare(`SELECT id, code FROM corporations WHERE id IN (${corpIds.map(() => '?').join(',') || 'NULL'})`).all(...corpIds).map((c) => [c.id, c.code]));
  const devs = new Map();
  for (const cid of corps.keys()) {
    for (const d of db.prepare("SELECT id, name, tags FROM devices WHERE corp_id = ? AND status != 'retired'").all(cid)) {
      if (terms && !matchTags(colToTags(d.tags), terms)) continue;
      devs.set(d.id, { id: d.id, name: d.name, corpId: cid, corpCode: corps.get(cid) });
    }
  }
  const out = {
    thresholds: th, forMinutes: rules.forMinutes || 0, tagFilter: rules.tagFilter || '', days: PREVIEW_DAYS,
    devices: devs.size,
    now: { breaching: 0, byMetric: Object.fromEntries(metrics.map((m) => [m, 0])), top: [] },
    history: { devices: 0, episodes: 0, byMetric: Object.fromEntries(metrics.map((m) => [m, { devices: 0, episodes: 0 }])), top: [], corps: [] },
  };
  if (!metrics.length || !devs.size) return out;

  // 지금
  const nowHits = [];
  for (const cid of corps.keys()) {
    const staleMs = staleAfterMs(monitoringFor(policiesForCorp(db, cid))(null));
    for (const [deviceId, st] of loadStatusMap(db, cid)) {
      const d = devs.get(deviceId);
      if (!d || at - st.observedAt > staleMs) continue;
      let hit = null;
      for (const m of metrics) {
        const v = condValue(st, m);
        if (v !== null && v >= th[m]) { out.now.byMetric[m] += 1; if (!hit || v / th[m] > hit.value / th[hit.metric]) hit = { metric: m, value: v }; }
      }
      if (hit) nowHits.push({ deviceId, name: d.name, corpCode: d.corpCode, ...hit, threshold: th[hit.metric] });
    }
  }
  out.now.breaching = nowHits.length;
  out.now.top = nowHits.sort((a, b) => b.value / b.threshold - a.value / a.threshold).slice(0, TOP);

  // 지난 7일 — 장비·지표별로 시간 순서대로 훑어 연속 구간을 센다.
  const fromBucket = Math.floor((at - PREVIEW_DAYS * 86400000) / 1000 / RES_1H) * RES_1H;
  const cols = metrics.map((m) => COL[m]).join(', ');
  const stmt = db.prepare(`SELECT device_id, bucket, ${cols} FROM metrics_rollup WHERE corp_id = ? AND res = ? AND bucket >= ? ORDER BY device_id, bucket`);
  const perDev = new Map(); // id → { episodes, hours }
  const perCorp = new Map();
  for (const cid of corps.keys()) {
    let cur = null; let runs = null;
    const flush = () => {
      if (!cur) return;
      for (const m of metrics) {
        const r = runs[m];
        if (r.len >= needRun) r.ep += 1;
        if (!r.ep) continue;
        const pd = perDev.get(cur) || { episodes: 0, hours: 0, metrics: new Set() };
        pd.episodes += r.ep; pd.hours += r.hours; pd.metrics.add(m);
        perDev.set(cur, pd);
        out.history.byMetric[m].devices += 1; out.history.byMetric[m].episodes += r.ep;
      }
    };
    for (const row of stmt.iterate(cid, RES_1H, fromBucket)) {
      if (!devs.has(row.device_id)) continue;
      if (row.device_id !== cur) { flush(); cur = row.device_id; runs = Object.fromEntries(metrics.map((m) => [m, { len: 0, ep: 0, hours: 0, last: null }])); }
      for (const m of metrics) {
        const r = runs[m]; const v = row[COL[m]];
        const over = v !== null && v !== undefined && v >= th[m];
        const contiguous = r.last !== null && row.bucket - r.last === RES_1H;
        if (over) {
          if (!contiguous && r.len) { if (r.len >= needRun) r.ep += 1; r.len = 0; }
          r.len += 1; r.hours += 1; r.last = row.bucket;
        } else { if (r.len >= needRun) r.ep += 1; r.len = 0; r.last = null; }
      }
    }
    flush();
  }
  for (const [id, pd] of perDev) {
    const d = devs.get(id);
    out.history.devices += 1; out.history.episodes += pd.episodes;
    const c = perCorp.get(d.corpCode) || { code: d.corpCode, devices: 0, episodes: 0 };
    c.devices += 1; c.episodes += pd.episodes; perCorp.set(d.corpCode, c);
  }
  out.history.top = [...perDev].map(([id, pd]) => ({ deviceId: id, name: devs.get(id).name, corpCode: devs.get(id).corpCode, episodes: pd.episodes, hours: pd.hours, metrics: [...pd.metrics] }))
    .sort((a, b) => b.episodes - a.episodes || b.hours - a.hours).slice(0, TOP);
  out.history.corps = [...perCorp.values()].sort((a, b) => b.episodes - a.episodes);
  return out;
}
