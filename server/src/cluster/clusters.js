// 클러스터 N+1 여유 — vCenter 보고에 실린 클러스터(HA·DRS 설정 + 소속 호스트 용량·사용량)로 '호스트 1대가 빠지면 남은 호스트가 버티는가' 를 본다.
//
//   계산(추정): 지금 일하는 호스트(연결됨 · 유지보수 아님)의 사용량 합 ÷ (그 호스트들 용량 합 − 가장 큰 호스트 용량) × 100.
//   가장 큰 호스트가 빠지는 경우가 가장 나쁜 경우다. 100% 를 넘으면 한 대 장애 때 남은 호스트로 지금 부하를 다 받지 못한다.
//   HA 승인 제어(예약 기준)와는 다르다 — 이것은 지금 사용량 기준이라 예약 없이 켜 둔 VM 도 센다.
//   일하는 호스트 중 하나라도 용량·사용량을 못 읽었으면 그 자원은 판단하지 않는다(부분 합을 정상으로도 부족으로도 세지 않는다).
//
//   이벤트(kind 'cluster', vCenter 장비): 메모리 N+1 이 기준(thresholds.clusterN1, 기본 100%, 0 = 끔) 이상인 클러스터가 있으면 열림.
//   값 = 가장 나쁜 클러스터의 메모리 N+1(최신값). CPU 는 순간 사용량(quickStats)이라 출렁이고, 넘쳐도 경합일 뿐 VM 이 못 뜨지는 않아
//   화면에만 보인다. 이번 보고에 클러스터 목록이 없으면 판단하지 않는다.
import { clusterDailyWriter, forecastOut } from './forecast.js';
import { balanceFromHosts, balanceScore } from './balance.js';
import { numOrNull } from '../numOrNull.js';

export const DEFAULT_CLUSTER_N1 = 100;
export const TIGHT_PCT = 90; // 화면 '빠듯함' — 한 대 장애 시 90% 넘게 찬다
export const MAX_CLUSTERS = 500;
const MAX_HOSTS = 128;
const KEY_RE = /^[\w.:-]{1,80}$/;

const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const bool = (v) => (typeof v === 'boolean' ? v : null);
const amount = (v) => { const n = numOrNull(v); return n === null || n < 0 || n > 1e9 ? null : Math.round(n); };
const r1 = (v) => Math.round(v * 10) / 10;
// 물리 코어 수(엣지 0.8.0 부터) — 정수 1~4096 만, 그 밖은 모름(null).
const coreCount = (v) => { const n = numOrNull(v); return n !== null && Number.isInteger(n) && n >= 1 && n <= 4096 ? n : null; };
export const clusterN1Pct = (thresholds) => (thresholds?.clusterN1 == null ? DEFAULT_CLUSTER_N1 : thresholds.clusterN1);

/** 한 자원(용량 키·사용량 키)의 지금 사용률과 한 대 장애 시 사용률. 판단할 수 없으면 null. */
function resource(active, totalKey, usedKey) {
  if (!active.length || active.some((h) => !(h[totalKey] > 0) || h[usedKey] === null)) return { pct: null, n1: null };
  const total = active.reduce((a, h) => a + h[totalKey], 0);
  const used = active.reduce((a, h) => a + h[usedKey], 0);
  const left = total - Math.max(...active.map((h) => h[totalKey]));
  return { pct: r1((used / total) * 100), n1: active.length >= 2 && left > 0 ? r1((used / left) * 100) : null };
}

/**
 * 호스트 목록 → 용량 판단. status:
 *   over(한 대 장애 시 CPU·메모리 중 하나라도 100% 초과) · tight(90% 초과) · ok · single(일하는 호스트 1대 — 옮길 곳 없음) ·
 *   empty(호스트 없음) · unknown(일하는 호스트가 없거나 값을 못 읽음).
 */
export function clusterCapacity(hosts) {
  const active = hosts.filter((h) => h.connection === 'connected' && !h.maintenance);
  const cpu = resource(active, 'cpuTotal', 'cpuUsed');
  const mem = resource(active, 'memTotalMb', 'memUsedMb');
  let status;
  if (!hosts.length) status = 'empty';
  else if (!active.length) status = 'unknown';
  else if (active.length === 1) status = 'single';
  else if (cpu.n1 === null && mem.n1 === null) status = 'unknown';
  else {
    const worst = Math.max(cpu.n1 ?? 0, mem.n1 ?? 0);
    status = worst > 100 ? 'over' : worst > TIGHT_PCT ? 'tight' : 'ok';
  }
  return { hostCount: hosts.length, activeCount: active.length, cpuPct: cpu.pct, cpuN1: cpu.n1, memPct: mem.pct, memN1: mem.n1, status };
}

/** 엣지 클러스터 목록 정제 — 배열이 아니면 null(판단 안 함). 아는 필드만·키 중복은 첫 것만·상한. 판단 결과를 붙여 돌려준다. */
export function sanitizeClusters(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const c of list) {
    if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.key !== 'string' || !KEY_RE.test(c.key) || seen.has(c.key)) continue;
    seen.add(c.key);
    const hosts = [];
    for (const h of Array.isArray(c.hosts) ? c.hosts : []) {
      if (!h || typeof h !== 'object' || Array.isArray(h) || !str(h.name, 200)) continue;
      hosts.push({
        name: str(h.name, 200), connection: str(h.connection, 32) || 'unknown', maintenance: h.maintenance === true,
        cores: coreCount(h.cores),
        cpuTotal: amount(h.cpuTotal), cpuUsed: amount(h.cpuUsed), memTotalMb: amount(h.memTotalMb), memUsedMb: amount(h.memUsedMb),
      });
      if (hosts.length >= MAX_HOSTS) break;
    }
    out.push({
      key: c.key, name: str(c.name, 200) || c.key, ha: bool(c.ha), admission: bool(c.admission), drs: bool(c.drs), drsMode: str(c.drsMode, 32),
      hosts, ...clusterCapacity(hosts),
    });
    if (out.length >= MAX_CLUSTERS) break;
  }
  return out;
}

/** 이벤트 조건 — 메모리 N+1 이 기준 이상인 클러스터(나쁜 순). th 0 이면 빈 목록. */
export function clusterCondition(items, th) {
  const over = th ? items.filter((c) => c.memN1 !== null && c.memN1 >= th).sort((a, b) => b.memN1 - a.memN1) : [];
  return { over, max: over.length ? over[0].memN1 : null };
}

export function clusterDetail(c) {
  return `호스트 1대 장애 시 메모리 ${c.over.slice(0, 4).map((x) => `${x.name} ${x.memN1}%`).join(' · ')}${c.over.length > 4 ? ` 외 ${c.over.length - 4}` : ''}`;
}

// 과할당(참고 기준 — 워크로드마다 다르다, 추정): vCPU:pCPU 4:1 넘으면, 켜진 VM 메모리가 물리 메모리의 100% 넘으면 '많음'.
export const VCPU_RATIO_WARN = 4;
export const VRAM_PCT_WARN = 100;

/**
 * 클러스터 과할당 — 켜진 VM 의 vCPU·메모리 합 ÷ 일하는 호스트(연결됨·유지보수 아님)의 물리 코어·메모리 합.
 *   hosts: 클러스터 호스트(코어 포함) · load: Map(호스트 이름 → { vcpu, vramMb, vms, unknown }) · hasVms: 그 vCenter 의 VM 목록을 받은 적이 있는가.
 *   VM 은 클러스터의 모든 호스트(유지보수·끊김 포함 — vCenter 가 그 호스트에 켜져 있다고 본 VM)에서 센다.
 *   일하는 호스트 중 코어(메모리)를 못 읽은 것이 있거나, 켜진 VM 중 vCPU(메모리)를 못 읽은 것이 있으면 그 비율은 판단하지 않는다(null — 부분 합 금지).
 *   1대 장애 시 = 같은 VM 합 ÷ (용량 합 − 가장 큰 호스트 용량), 일하는 호스트 2대 이상일 때만.
 */
export function overcommitOf(hosts, load, hasVms) {
  if (!hasVms) return { known: false, reason: 'VM 목록 없음' };
  const active = hosts.filter((h) => h.connection === 'connected' && !h.maintenance);
  let vcpu = 0; let vramMb = 0; let vms = 0; let unknownCpu = 0; let unknownMem = 0;
  for (const h of hosts) {
    const l = load.get(h.name);
    if (!l) continue;
    vcpu += l.vcpu; vramMb += l.vramMb; vms += l.vms; unknownCpu += l.unknownCpu; unknownMem += l.unknownMem;
  }
  const ratio = (num, caps) => {
    if (!active.length || caps.some((x) => !(x > 0))) return { now: null, n1: null };
    const total = caps.reduce((a, x) => a + x, 0);
    const left = total - Math.max(...caps);
    return { now: num / total, n1: caps.length >= 2 && left > 0 ? num / left : null };
  };
  const cpu = unknownCpu ? { now: null, n1: null } : ratio(vcpu, active.map((h) => h.cores));
  const mem = unknownMem ? { now: null, n1: null } : ratio(vramMb, active.map((h) => h.memTotalMb));
  const r2 = (v) => (v === null ? null : Math.round(v * 100) / 100);
  const pct = (v) => (v === null ? null : r1(v * 100));
  const out = {
    known: true, vmsOn: vms, vcpu, vramGb: Math.round(vramMb / 1024), pcores: active.every((h) => h.cores > 0) ? active.reduce((a, h) => a + h.cores, 0) : null,
    vcpuRatio: r2(cpu.now), vcpuRatioN1: r2(cpu.n1), vramPct: pct(mem.now), vramPctN1: pct(mem.n1), unknownCpu, unknownMem,
  };
  out.high = (out.vcpuRatio !== null && out.vcpuRatio > VCPU_RATIO_WARN) || (out.vramPct !== null && out.vramPct > VRAM_PCT_WARN);
  return out;
}

/** vCenter 들의 켜진 VM 을 호스트별로 — Map(vcenterId → Map(호스트 이름 → 합)), 그리고 VM 목록을 받은 vCenter 집합. */
export function vmLoad(db, vcenterIds) {
  const ids = JSON.stringify([...new Set(vcenterIds)]);
  const by = new Map();
  for (const r of db.prepare(`SELECT vcenter_id, host_name, SUM(COALESCE(cpu, 0)) AS vcpu, SUM(COALESCE(mem_mb, 0)) AS mem, COUNT(*) AS n,
      SUM(cpu IS NULL) AS ucpu, SUM(mem_mb IS NULL) AS umem FROM vms WHERE power = 'on' AND host_name IS NOT NULL AND vcenter_id IN (SELECT value FROM json_each(?)) GROUP BY vcenter_id, host_name`).all(ids)) {
    if (!by.has(r.vcenter_id)) by.set(r.vcenter_id, new Map());
    by.get(r.vcenter_id).set(r.host_name, { vcpu: r.vcpu, vramMb: r.mem, vms: r.n, unknownCpu: r.ucpu, unknownMem: r.umem });
  }
  const synced = new Set(db.prepare('SELECT vcenter_id FROM vm_sync WHERE vcenter_id IN (SELECT value FROM json_each(?))').all(ids).map((r) => r.vcenter_id));
  return { by, synced };
}

/** 과할당 정도 — 참고 기준 대비 가장 큰 배수(vCPU 비율 ÷ 4, 메모리 % ÷ 100). 판단할 수 없으면 null. 1 넘으면 '많음'. */
export function overcommitScore(oc) {
  if (!oc?.known) return null;
  const xs = [oc.vcpuRatio === null ? null : oc.vcpuRatio / VCPU_RATIO_WARN, oc.vramPct === null ? null : oc.vramPct / VRAM_PCT_WARN].filter((x) => x !== null);
  return xs.length ? Math.max(...xs) : null;
}

/** 법인별 과할당 많은 클러스터 수 — Map(corpId → 수). 은퇴한 vCenter 제외. */
export function overcommitCounts(db, corpIds) {
  const rows = db.prepare(`SELECT c.corp_id, c.vcenter_id, c.hosts_json FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds));
  const out = new Map();
  for (const { r, oc } of withOvercommit(db, rows)) if (oc.known && oc.high) out.set(r.corp_id, (out.get(r.corp_id) || 0) + 1);
  return out;
}

/** 클러스터 행들(hosts_json 포함)에 과할당·쏠림을 붙인다(hosts_json 은 한 번만 읽음). */
function withOvercommit(db, rows) {
  if (!rows.length) return rows;
  const { by, synced } = vmLoad(db, rows.map((r) => r.vcenter_id));
  return rows.map((r) => {
    const hosts = JSON.parse(r.hosts_json);
    return { r, oc: overcommitOf(hosts, by.get(r.vcenter_id) || new Map(), synced.has(r.vcenter_id)), bal: balanceFromHosts(hosts) };
  });
}

/** 쏠린 클러스터(cluster/balance.js) — [{ corpId, vcenterId }]. VM 목록 없이 클러스터 보고만으로 판정. 은퇴한 vCenter 제외. */
export function imbalancedClusters(db, corpIds) {
  return db.prepare(`SELECT c.corp_id, c.vcenter_id, c.hosts_json FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))
    .filter((r) => balanceFromHosts(JSON.parse(r.hosts_json)).imbalanced).map((r) => ({ corpId: r.corp_id, vcenterId: r.vcenter_id }));
}

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서. vCenter 하나의 클러스터 목록을 통째 바꾼다. */
export function clusterWriter(db, corpId) {
  const del = db.prepare('DELETE FROM clusters WHERE vcenter_id = ?');
  const ins = db.prepare(`INSERT INTO clusters (vcenter_id, cl_key, corp_id, name, ha, admission, drs, drs_mode, host_count, active_count, cpu_pct, cpu_n1, mem_pct, mem_n1, status, hosts_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const b = (v) => (v === null ? null : v ? 1 : 0);
  const daily = clusterDailyWriter(db);
  return (vcenterId, items, at) => {
    del.run(vcenterId);
    for (const c of items) {
      ins.run(vcenterId, c.key, corpId, c.name, b(c.ha), b(c.admission), b(c.drs), c.drsMode, c.hostCount, c.activeCount, c.cpuPct, c.cpuN1, c.memPct, c.memN1, c.status, JSON.stringify(c.hosts), at);
    }
    daily(vcenterId, items, at); // N+1 하루 최고값 — 여유가 바닥나는 날 예측용(cluster/forecast.js)
  };
}

const OVERCOMMIT_SCAN = 5000; // 과할당 찾기에서 계산해 볼 클러스터 상한(30 vCenter 규모의 수십 배)
const ORDER = "CASE c.status WHEN 'over' THEN 0 WHEN 'tight' THEN 1 WHEN 'single' THEN 2 WHEN 'unknown' THEN 3 ELSE 4 END, MAX(COALESCE(c.mem_n1, 0), COALESCE(c.cpu_n1, 0)) DESC, c.name";
const nb = (v) => (v === null ? null : v === 1);
const clOut = (r, withHosts, overcommit = null, balance = null) => ({
  vcenterId: r.vcenter_id, key: r.cl_key, name: r.name, ha: nb(r.ha), admission: nb(r.admission), drs: nb(r.drs), drsMode: r.drs_mode,
  hostCount: r.host_count, activeCount: r.active_count, cpuPct: r.cpu_pct, cpuN1: r.cpu_n1, memPct: r.mem_pct, memN1: r.mem_n1, status: r.status, updatedAt: r.updated_at,
  corpId: r.corp_id, corpCode: r.corp_code, vcenterName: r.vcenter_name, datacenterCode: r.dc_code,
  ...(withHosts ? { hosts: JSON.parse(r.hosts_json) } : {}),
  overcommit, balance, forecast: r.forecast ?? null,
});
/** 저장된 N+1 100% 예측(cluster_forecasts)을 행에 붙인다 — 행들의 vCenter 로 한 번 읽는다. */
function withForecasts(db, rows) {
  if (!rows.length) return rows;
  const fc = new Map(db.prepare('SELECT vcenter_id, cl_key, resource, current, slope_per_day, days_to_full FROM cluster_forecasts WHERE vcenter_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...new Set(rows.map((r) => r.vcenter_id))]))
    .map((f) => [`${f.vcenter_id}|${f.cl_key}`, forecastOut({ fc_resource: f.resource, fc_current: f.current, fc_slope: f.slope_per_day, fc_days: f.days_to_full })]));
  for (const r of rows) r.forecast = fc.get(`${r.vcenter_id}|${r.cl_key}`) ?? null;
  return rows;
}
const outAll = (db, rows, withHosts) => withOvercommit(db, withForecasts(db, rows)).map(({ r, oc, bal }) => clOut(r, withHosts, oc, bal));

/** vCenter 하나의 클러스터(나쁜 순, 호스트 포함). 호스트 이름이 같은 법인의 ESXi 장비와 맞으면 deviceId 를 붙인다(장비 상세로 가는 링크). */
export function vcenterClusters(db, vcenterId) {
  const rows = outAll(db, db.prepare(`SELECT c.*, v.name AS vcenter_name FROM clusters c JOIN devices v ON v.id = c.vcenter_id WHERE c.vcenter_id = ? ORDER BY ${ORDER}`).all(vcenterId), true);
  if (!rows.length) return rows;
  const names = [...new Set(rows.flatMap((c) => c.hosts.map((h) => h.name)))];
  const ids = new Map(db.prepare("SELECT id, name FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name IN (SELECT value FROM json_each(?))")
    .all(rows[0].corpId, JSON.stringify(names)).map((d) => [d.name, d.id]));
  for (const c of rows) for (const h of c.hosts) h.deviceId = ids.get(h.name) ?? null;
  return rows;
}

/** ESXi 장비가 속한 클러스터(같은 법인, 호스트 이름으로 찾음 — 은퇴한 vCenter 제외). 없으면 []. */
export function hostClusters(db, corpId, hostName) {
  const rows = db.prepare(`SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    JOIN corporations k ON k.id = c.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id
    WHERE c.corp_id = ? AND v.status != 'retired' AND EXISTS (SELECT 1 FROM json_each(c.hosts_json) j WHERE json_extract(j.value, '$.name') = ?) ORDER BY ${ORDER}`)
    .all(corpId, hostName);
  return outAll(db, rows, false);
}

/** N+1 100% 예상이 days 일 안인 클러스터(가까운 순) — 용량 화면 '곧' 목록. */
export function soonClusters(db, corpIds, days, limit = 50, { datacenterIds = [], name = null } = {}) {
  const w = ["v.status != 'retired'", 'f.days_to_full <= ?', 'c.corp_id IN (SELECT value FROM json_each(?))'];
  const a = [days, JSON.stringify(corpIds)];
  if (datacenterIds.length) { w.push('v.datacenter_id IN (SELECT value FROM json_each(?))'); a.push(JSON.stringify(datacenterIds)); }
  if (name) { w.push('(instr(lower(c.name), ?) > 0 OR instr(lower(v.name), ?) > 0)'); a.push(name.toLowerCase(), name.toLowerCase()); }
  const FROM = `FROM cluster_forecasts f JOIN clusters c ON c.vcenter_id = f.vcenter_id AND c.cl_key = f.cl_key JOIN devices v ON v.id = c.vcenter_id
    JOIN corporations k ON k.id = c.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id WHERE ${w.join(' AND ')}`;
  const rows = db.prepare(`SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code ${FROM} ORDER BY f.days_to_full, c.name LIMIT ?`).all(...a, limit);
  const out = outAll(db, rows, false);
  out.total = db.prepare(`SELECT COUNT(*) AS n ${FROM}`).get(...a).n;
  return out;
}

/**
 * 조회 범위의 클러스터 — corpIds null = 전체. 요약 수는 범위 전체 기준, matched 는 거른 뒤 수.
 * 거르기: status(상태 목록) · haOff(HA 꺼짐만) · datacenterIds(vCenter 의 데이터센터) · name(클러스터·vCenter 이름 일부).
 */
export function listClusters(db, corpIds, { status = null, haOff = false, datacenterIds = [], name = null, overcommit = false, imbalance = false, limit = 50 } = {}) {
  const where = ["v.status != 'retired'"];
  const args = [];
  if (corpIds !== null) { where.push('c.corp_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(corpIds)); }
  const FROM = 'FROM clusters c JOIN devices v ON v.id = c.vcenter_id JOIN corporations k ON k.id = c.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id';
  const counts = db.prepare(`SELECT c.status AS s, COUNT(*) AS n, SUM(c.ha = 0) AS ha_off ${FROM} WHERE ${where.join(' AND ')} GROUP BY c.status`).all(...args);
  const summary = { total: 0, over: 0, tight: 0, ok: 0, single: 0, unknown: 0, empty: 0, haOff: 0 };
  for (const r of counts) { summary.total += r.n; summary[r.s] = (summary[r.s] || 0) + r.n; summary.haOff += r.ha_off || 0; }
  const w = [...where]; const a = [...args];
  if (status) { w.push('c.status IN (SELECT value FROM json_each(?))'); a.push(JSON.stringify(status)); }
  if (haOff) w.push('c.ha = 0');
  if (datacenterIds.length) { w.push('v.datacenter_id IN (SELECT value FROM json_each(?))'); a.push(JSON.stringify(datacenterIds)); }
  if (name) { w.push("(instr(lower(c.name), ?) > 0 OR instr(lower(v.name), ?) > 0)"); a.push(name.toLowerCase(), name.toLowerCase()); }
  const SEL = `SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code ${FROM} WHERE ${w.join(' AND ')}`;
  if (overcommit) {
    // 과할당은 저장하지 않고 VM 목록에서 계산하므로, 거른 클러스터 전부를 계산한 뒤 많은 것만 — 참고 기준 대비 큰 순.
    const all = outAll(db, db.prepare(`${SEL} ORDER BY ${ORDER} LIMIT ${OVERCOMMIT_SCAN}`).all(...a), false)
      .filter((c) => c.overcommit.known && c.overcommit.high)
      .sort((x, y) => overcommitScore(y.overcommit) - overcommitScore(x.overcommit));
    return { summary, matched: all.length, rows: all.slice(0, limit) };
  }
  if (imbalance) {
    // 쏠림도 저장하지 않고 호스트 목록에서 계산 — 쏠린 것만, 차이 큰 순.
    const all = outAll(db, db.prepare(`${SEL} ORDER BY ${ORDER} LIMIT ${OVERCOMMIT_SCAN}`).all(...a), false)
      .filter((c) => c.balance.imbalanced)
      .sort((x, y) => balanceScore(y.balance) - balanceScore(x.balance));
    return { summary, matched: all.length, rows: all.slice(0, limit) };
  }
  const matched = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${w.join(' AND ')}`).get(...a).n;
  const rows = outAll(db, db.prepare(`SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code ${FROM} WHERE ${w.join(' AND ')} ORDER BY ${ORDER} LIMIT ?`).all(...a, limit), false);
  return { summary, matched, rows };
}
