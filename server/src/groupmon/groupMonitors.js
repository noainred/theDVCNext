// 묶음 감시 — 법인·데이터센터·(법인 안) 장비 종류로 묶은 지표(평균·최대)가 임계를 정한 시간 동안 넘으면 알린다(알림 종류 'group').
//
//   장비 하나하나가 아니라 묶음의 값을 본다 — 'ICN1 ESXi 평균 CPU 가 30분째 85%' 처럼 용량 압박을 장비 알림 소음 없이.
//   읽는 표는 묶음 롤업(metrics_group·_dc·_type 중 묶는 단위에 맞는 것, 5분 칸)뿐이라 장비 수와 무관하다. 태그 조건은 두지 않는다(주기 평가가 장비 롤업을 읽지 않게).
//   판정: 끝난 5분 칸(칸 끝 + LAG_SEC 지남 — 늦게 온 보고를 기다린다)만 본다.
//     최근 forMinutes/5 칸이 모두 값이 있고 모두 넘으면 발생, 가장 최근 칸이 값이 있고 넘지 않으면 복구,
//     그 밖(값 없는 칸이 섞임)은 지금 상태를 유지한다 — 못 읽은 값은 정상도 장애도 아니다.
//   묶음은 늘 한 법인 안이다(종류별도 법인 × 종류) — 알림 대상 법인·조회 범위가 법인 규칙 그대로 맞는다.
//   무음: 그 법인에 '법인 전체' 점검 시간이 걸려 있으면 상태는 바꾸되 알림은 보내지 않는다(무음으로 열린 것은 복구 알림도 없음).
//   상태 표(group_monitor_states)에는 울리는 묶음만 둔다. 하루 넘게 값이 오지 않은 묶음·지워진 법인·데이터센터는 알림 없이 지운다.
import { RES_5M, COL, groupTableFor } from '../metrics/rollup.js';
import { UNIT } from '../metrics/explore.js';
import { activeDowntimes } from '../monitor/downtime.js';
import { enqueueGroup } from '../notify/notify.js';
import { tx } from '../db.js';

export const LAG_SEC = 120;
export const MIN_FOR = 5;
export const MAX_FOR = 360;
export const MAX_MONITORS = 100;
export const BYS = Object.freeze(['corp', 'datacenter', 'type']);
export const STALE_MS = 24 * 3600000;
export const TYPE_LABEL = Object.freeze({ vcenter: 'vCenter', esxi_host: 'ESXi 호스트', server: '서버', storage: '스토리지', network: '네트워크', san_switch: 'SAN 스위치', other: '기타' });
export const METRIC_LABEL = Object.freeze({ cpu: 'CPU', memory: '메모리', disk: '디스크', ready: 'CPU 준비율', latency: '디스크 지연', net: '네트워크', temp: '온도', power: '전력', inlet: '흡기 온도' });
const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);

/** 행 → API 모양 */
export function monitorOut(r) {
  return {
    id: r.id, corpId: r.corp_id, corpCode: r.corp_code ?? null, name: r.name, metric: r.metric, by: r.by_kind, agg: r.agg, op: r.op,
    threshold: r.threshold, forMinutes: r.for_minutes, type: r.type_filter || '', enabled: !!r.enabled, createdBy: r.created_by_name ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/** 마지막으로 끝난 5분 칸(초) — 칸 끝이 at - LAG_SEC 이전인 것 중 가장 늦은 것. */
export function lastCompleteBucket(atMs) {
  return Math.floor((Math.floor(atMs / 1000) - LAG_SEC) / RES_5M) * RES_5M - RES_5M;
}

/** 조건 한 줄(사람이 읽는) — 'CPU 평균 > 80% 30분' */
export function conditionText(m) {
  const u = UNIT[m.metric] || '';
  return `${METRIC_LABEL[m.metric] || m.metric} ${m.agg === 'max' ? '최대' : '평균'} ${m.op} ${m.threshold}${u} ${m.forMinutes}분`;
}

/** 칸 안 묶음 순서를 읽는 표의 기본 키 순서에 맞춘다(정렬 없이 흘려 합치게) — 종류 표는 (칸, 종류, 법인). */
const pkOrder = (by, extra) => (by === 'type' ? 'bucket, type, corp_id' : `bucket, corp_id${extra}`);
const keyOf = (by, r) => (by === 'corp' ? `c:${r.corp_id}` : by === 'datacenter' ? `dc:${r.datacenter_id}` : `t:${r.corp_id}:${r.type}`);

/**
 * 묶음별 칸 값 — m = { corpId|null, metric, by, agg, type }, corpIds = 볼 법인(null = 전부). fromSec~toSec 칸(5분).
 * 반환 Map(key → { key, corpId, datacenterId?, type?, vals: Map(bucket → 값) })
 */
function groupValues(db, m, corpIds, fromSec, toSec) {
  const c = COL[m.metric];
  const extra = m.by === 'datacenter' ? ', datacenter_id' : m.by === 'type' ? ', type' : '';
  const where = ['res = ?', 'bucket BETWEEN ? AND ?'];
  const args = [RES_5M, fromSec, toSec];
  if (m.corpId) { where.push('corp_id = ?'); args.push(m.corpId); }
  if (corpIds) { where.push('corp_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(corpIds)); }
  if (m.type) { where.push('type = ?'); args.push(m.type); }
  const rows = db.prepare(`SELECT bucket, corp_id${extra}, SUM(${c}_sum) AS s, SUM(${c}_n) AS n, MAX(${c}_max) AS mx FROM ${groupTableFor(m.by, { type: m.type })}
    WHERE ${where.join(' AND ')} GROUP BY ${pkOrder(m.by, extra)}`).all(...args);
  const out = new Map();
  for (const r of rows) {
    const v = m.agg === 'max' ? r.mx : r.n > 0 ? r.s / r.n : null;
    if (v === null || v === undefined) continue;
    const key = keyOf(m.by, r);
    if (!out.has(key)) out.set(key, { key, corpId: r.corp_id, datacenterId: r.datacenter_id ?? null, type: r.type ?? null, vals: new Map() });
    out.get(key).vals.set(r.bucket, v);
  }
  return out;
}

/**
 * 판정 창 요약 — 묶음마다 한 행(칸별 값을 JS 로 꺼내지 않고 SQL 안에서 센다: 감시 여러 개 × 6시간 창이 매 칸 돌아도 가볍게).
 * 반환 [{ key, corpId, datacenterId, type, breaching(넘은 칸 수), latest(마지막 칸 값|null), hi, lo }]
 */
function windowSummary(db, m, fromSec, toSec) {
  const c = COL[m.metric];
  const extra = m.by === 'datacenter' ? ', datacenter_id' : m.by === 'type' ? ', type' : '';
  const where = ['res = ?', 'bucket BETWEEN ? AND ?'];
  const args = [RES_5M, fromSec, toSec];
  if (m.corpId) { where.push('corp_id = ?'); args.push(m.corpId); }
  if (m.type) { where.push('type = ?'); args.push(m.type); }
  const val = m.agg === 'max' ? `MAX(${c}_max)` : `CASE WHEN SUM(${c}_n) > 0 THEN SUM(${c}_sum) * 1.0 / SUM(${c}_n) END`;
  const op = m.op === '<' ? '<' : '>';
  const rows = db.prepare(`SELECT corp_id${extra}, SUM(CASE WHEN v ${op} ? THEN 1 ELSE 0 END) AS breaching, MAX(CASE WHEN bucket = ? THEN v END) AS latest, MAX(v) AS hi, MIN(v) AS lo
    FROM (SELECT bucket, corp_id${extra}, ${val} AS v FROM ${groupTableFor(m.by, { type: m.type })} WHERE ${where.join(' AND ')} GROUP BY ${pkOrder(m.by, extra)})
    WHERE v IS NOT NULL GROUP BY corp_id${extra}`).all(m.threshold, toSec, ...args);
  return rows.map((r) => ({ key: keyOf(m.by, r), corpId: r.corp_id, datacenterId: r.datacenter_id ?? null, type: r.type ?? null, breaching: r.breaching, latest: r.latest, hi: r.hi, lo: r.lo }));
}

/** 묶음 이름 — 'KR' · 'KR › ICN1' · 'KR · ESXi 호스트'. 지워진 것은 null. */
export function labeler(db) {
  const corps = new Map(db.prepare('SELECT id, code FROM corporations').all().map((c) => [c.id, c.code]));
  const dcs = new Map(db.prepare('SELECT id, code, corp_id FROM datacenters').all().map((d) => [d.id, d]));
  return (g) => {
    const cc = corps.get(g.corpId);
    if (!cc) return null;
    if (g.key.startsWith('dc:')) { const d = dcs.get(Number(g.key.slice(3))); return d ? `${cc} › ${d.code}` : null; }
    if (g.key.startsWith('t:')) return `${cc} · ${TYPE_LABEL[g.type] || g.type}`;
    return cc;
  };
}

/** 키 → 묶음 정보(상태 표에서 읽은 것) */
export function parseKey(key, corpId) {
  if (key.startsWith('dc:')) return { key, corpId, datacenterId: Number(key.slice(3)), type: null };
  if (key.startsWith('t:')) return { key, corpId, datacenterId: null, type: key.split(':').slice(2).join(':') };
  return { key, corpId, datacenterId: null, type: null };
}

const breachOf = (m, v) => (m.op === '<' ? v < m.threshold : v > m.threshold);
const worse = (m, a, b) => (a === null ? b : m.op === '<' ? Math.min(a, b) : Math.max(a, b));

/** 창 하나의 판정 — vals: 길이 N(오래된 → 최근, 값 없으면 null). 'open' | 'close' | null(유지) */
export function judgeWindow(m, vals) {
  const latest = vals[vals.length - 1];
  if (vals.every((v) => v !== null) && vals.every((v) => breachOf(m, v))) return 'open';
  if (latest !== null && !breachOf(m, latest)) return 'close';
  return null;
}

/**
 * 감시 하나를 지금(at) 판정해 상태를 고치고 알림을 대기열에 넣는다. 반환 { opened, closed, notified }.
 * 부르는 쪽이 tx 로 묶는다.
 */
export function evaluateMonitor(db, m, at, ctx = {}) {
  const n = m.forMinutes / 5;
  const last = lastCompleteBucket(at);
  const from = last - (n - 1) * RES_5M;
  const groups = windowSummary(db, m, from, last);
  const states = new Map(db.prepare('SELECT * FROM group_monitor_states WHERE monitor_id = ?').all(m.id).map((s) => [s.group_key, s]));
  const label = ctx.label || labeler(db);
  const mutedCorp = ctx.mutedCorp || ((corpId) => corpWideDowntime(db, corpId, at));
  const corpCode = ctx.corpCode || ((id) => db.prepare('SELECT code FROM corporations WHERE id = ?').get(id)?.code ?? '?');
  const ins = db.prepare('INSERT INTO group_monitor_states (monitor_id, group_key, corp_id, since, value, peak, muted, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const upd = db.prepare('UPDATE group_monitor_states SET value = ?, peak = ?, updated_at = ? WHERE monitor_id = ? AND group_key = ?');
  const delSt = db.prepare('DELETE FROM group_monitor_states WHERE monitor_id = ? AND group_key = ?');
  let opened = 0; let closed = 0; let notified = 0;
  const seen = new Set();
  for (const g of groups) {
    seen.add(g.key);
    const name = label(g);
    if (name === null) continue; // 지워진 법인·데이터센터
    const latest = g.latest;
    // judgeWindow 와 같은 판정 — 창의 N칸이 모두 값이 있고 넘으면 발생, 가장 최근 칸이 값이 있고 넘지 않으면 복구
    const verdict = g.breaching === n ? 'open' : latest !== null && !breachOf(m, latest) ? 'close' : null;
    const st = states.get(g.key);
    const info = { monitorId: m.id, name: m.name, metric: m.metric, metricLabel: METRIC_LABEL[m.metric] || m.metric, typeFilter: m.type || '', agg: m.agg, op: m.op, threshold: m.threshold, forMinutes: m.forMinutes, unit: UNIT[m.metric] || '', group: name, corpCode: corpCode(g.corpId), ...parseKey(g.key, g.corpId) };
    if (!st && verdict === 'open') {
      const peak = m.op === '<' ? g.lo : g.hi;
      const muted = mutedCorp(g.corpId) ? 1 : 0;
      ins.run(m.id, g.key, g.corpId, from * 1000, round1(latest), round1(peak), muted, at);
      opened += 1;
      if (!muted) notified += enqueueGroup(db, g.corpId, 'open', { ...info, value: round1(latest), since: from * 1000 }, at);
    } else if (st && verdict === 'close') {
      delSt.run(m.id, g.key);
      closed += 1;
      if (!st.muted) notified += enqueueGroup(db, g.corpId, 'close', { ...info, value: round1(latest), peak: st.peak, since: st.since, minutes: Math.round((at - st.since) / 60000) }, at);
    } else if (st && latest !== null) {
      upd.run(round1(latest), round1(worse(m, st.peak, latest)), at, m.id, g.key);
    }
  }
  // 값이 오지 않는 묶음 — 하루 넘으면, 또는 법인·데이터센터가 지워졌으면 알림 없이 지운다.
  for (const st of states.values()) {
    if (seen.has(st.group_key)) continue;
    if (at - st.updated_at > STALE_MS || label(parseKey(st.group_key, st.corp_id)) === null) { delSt.run(m.id, st.group_key); closed += 1; }
  }
  return { opened, closed, notified };
}

/** 그 법인에 지금 '법인 전체' 점검 시간이 걸려 있는가(태그·장비 범위 점검은 묶음 전체를 덮지 않으므로 보지 않는다). */
export function corpWideDowntime(db, corpId, at) {
  return activeDowntimes(db, corpId, at).some((d) => !d.device_id && !d.terms);
}

/** 켜진 감시 전부를 판정 — 1분마다 부르지만 끝난 칸이 바뀌었을 때만 실제로 읽는다(감시를 고치면 다시). DB 마다 따로 기억한다. */
const lastRuns = new WeakMap();
export function refreshGroupMonitors(db, at = Date.now()) {
  if (!lastRuns.has(db)) lastRuns.set(db, new Map());
  const lastRun = lastRuns.get(db);
  const rows = db.prepare('SELECT * FROM group_monitors WHERE enabled = 1').all();
  const bucket = lastCompleteBucket(at);
  const label = labeler(db);
  const muteCache = new Map();
  const mutedCorp = (id) => { if (!muteCache.has(id)) muteCache.set(id, corpWideDowntime(db, id, at)); return muteCache.get(id); };
  const codes = new Map(db.prepare('SELECT id, code FROM corporations').all().map((c) => [c.id, c.code]));
  const total = { opened: 0, closed: 0, notified: 0, evaluated: 0 };
  tx(db, () => {
    for (const r of rows) {
      const mark = `${bucket}|${r.updated_at}`;
      if (lastRun.get(r.id) === mark) continue;
      const res = evaluateMonitor(db, monitorOut(r), at, { label, mutedCorp, corpCode: (id) => codes.get(id) ?? '?' });
      lastRun.set(r.id, mark);
      total.opened += res.opened; total.closed += res.closed; total.notified += res.notified; total.evaluated += 1;
    }
  });
  return total;
}

/**
 * 미리보기(저장 전) — 지금 묶음별 값과 판정, 지난 24시간에 같은 조건이었다면 몇 번 울렸고 몇 분 울렸을지(5분 칸으로 다시 굴림 — 추정).
 * corpIds = 볼 수 있는 법인(null = 전부). 반환 rows 는 값 나쁜 순.
 */
export function previewMonitor(db, m, corpIds, at = Date.now()) {
  const n = m.forMinutes / 5;
  const last = lastCompleteBucket(at);
  const histFrom = last - 288 * RES_5M; // 24시간 + 창
  const groups = groupValues(db, m, corpIds, histFrom - (n - 1) * RES_5M, last);
  const label = labeler(db);
  const rows = [];
  for (const g of groups.values()) {
    const name = label(g);
    if (name === null) continue;
    // 칸마다 '값 있고 넘음' 을 누적 합으로 — 창 안 개수가 N 이면 발생(judgeWindow 와 같은 판정을 칸 수에 비례해 굴린다)
    const start = histFrom - (n - 1) * RES_5M;
    const len = (last - start) / RES_5M + 1;
    const pre = new Int32Array(len + 1);
    const vAt = new Array(len);
    for (let i = 0; i < len; i++) {
      const v = g.vals.has(start + i * RES_5M) ? g.vals.get(start + i * RES_5M) : null;
      vAt[i] = v;
      pre[i + 1] = pre[i] + (v !== null && breachOf(m, v) ? 1 : 0);
    }
    let alerting = false; let opens = 0; let alertBuckets = 0;
    for (let i = n; i < len; i++) { // i = 창의 마지막 칸(histFrom 다음 칸부터)
      const open = pre[i + 1] - pre[i + 1 - n] === n;
      const close = vAt[i] !== null && !breachOf(m, vAt[i]);
      if (!alerting && open) { alerting = true; opens += 1; } else if (alerting && !open && close) alerting = false;
      if (alerting) alertBuckets += 1;
    }
    // 마지막으로 받은 값(지금 칸이 비어 있어도 — 보고가 늦은 묶음을 '값 없음' 으로만 보이지 않게)
    const lastSeen = [...g.vals.keys()].reduce((a, b) => Math.max(a, b), -Infinity);
    const latest = Number.isFinite(lastSeen) ? g.vals.get(lastSeen) : null;
    rows.push({
      ...parseKey(g.key, g.corpId), label: name, latest: round1(latest), latestAt: Number.isFinite(lastSeen) ? lastSeen * 1000 : null,
      breachNow: latest === null ? null : breachOf(m, latest), alertNow: alerting, opens24h: opens, alertMinutes24h: alertBuckets * 5,
    });
  }
  rows.sort((a, b) => Number(b.alertNow) - Number(a.alertNow) || (m.op === '<' ? (a.latest ?? Infinity) - (b.latest ?? Infinity) : (b.latest ?? -Infinity) - (a.latest ?? -Infinity)) || a.label.localeCompare(b.label));
  return { windowEnd: (last + RES_5M) * 1000, rows };
}

/** 울리는 묶음(볼 수 있는 법인만) — 감시 이름·조건과 함께. corpIds null = 전부. */
export function activeAlerts(db, corpIds) {
  const rows = db.prepare(`SELECT s.*, m.name, m.metric, m.by_kind, m.agg, m.op, m.threshold, m.for_minutes, m.corp_id AS m_corp FROM group_monitor_states s
    JOIN group_monitors m ON m.id = s.monitor_id WHERE m.enabled = 1 ORDER BY s.since DESC`).all()
    .filter((r) => corpIds === null || corpIds.includes(r.corp_id));
  const label = labeler(db);
  return rows.map((r) => {
    const g = parseKey(r.group_key, r.corp_id);
    return {
      monitorId: r.monitor_id, name: r.name, condition: conditionText({ metric: r.metric, agg: r.agg, op: r.op, threshold: r.threshold, forMinutes: r.for_minutes }),
      metric: r.metric, unit: UNIT[r.metric] || '', ...g, label: label(g) ?? '(지워짐)', since: r.since, value: r.value, peak: r.peak, muted: !!r.muted,
    };
  });
}
