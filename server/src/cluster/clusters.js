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

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서. vCenter 하나의 클러스터 목록을 통째 바꾼다. */
export function clusterWriter(db, corpId) {
  const del = db.prepare('DELETE FROM clusters WHERE vcenter_id = ?');
  const ins = db.prepare(`INSERT INTO clusters (vcenter_id, cl_key, corp_id, name, ha, admission, drs, drs_mode, host_count, active_count, cpu_pct, cpu_n1, mem_pct, mem_n1, status, hosts_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const b = (v) => (v === null ? null : v ? 1 : 0);
  return (vcenterId, items, at) => {
    del.run(vcenterId);
    for (const c of items) {
      ins.run(vcenterId, c.key, corpId, c.name, b(c.ha), b(c.admission), b(c.drs), c.drsMode, c.hostCount, c.activeCount, c.cpuPct, c.cpuN1, c.memPct, c.memN1, c.status, JSON.stringify(c.hosts), at);
    }
  };
}

const ORDER = "CASE c.status WHEN 'over' THEN 0 WHEN 'tight' THEN 1 WHEN 'single' THEN 2 WHEN 'unknown' THEN 3 ELSE 4 END, MAX(COALESCE(c.mem_n1, 0), COALESCE(c.cpu_n1, 0)) DESC, c.name";
const nb = (v) => (v === null ? null : v === 1);
const clOut = (r, withHosts) => ({
  vcenterId: r.vcenter_id, key: r.cl_key, name: r.name, ha: nb(r.ha), admission: nb(r.admission), drs: nb(r.drs), drsMode: r.drs_mode,
  hostCount: r.host_count, activeCount: r.active_count, cpuPct: r.cpu_pct, cpuN1: r.cpu_n1, memPct: r.mem_pct, memN1: r.mem_n1, status: r.status, updatedAt: r.updated_at,
  corpId: r.corp_id, corpCode: r.corp_code, vcenterName: r.vcenter_name, datacenterCode: r.dc_code,
  ...(withHosts ? { hosts: JSON.parse(r.hosts_json) } : {}),
});

/** vCenter 하나의 클러스터(나쁜 순, 호스트 포함). 호스트 이름이 같은 법인의 ESXi 장비와 맞으면 deviceId 를 붙인다(장비 상세로 가는 링크). */
export function vcenterClusters(db, vcenterId) {
  const rows = db.prepare(`SELECT c.*, v.name AS vcenter_name FROM clusters c JOIN devices v ON v.id = c.vcenter_id WHERE c.vcenter_id = ? ORDER BY ${ORDER}`)
    .all(vcenterId).map((r) => clOut(r, true));
  if (!rows.length) return rows;
  const names = [...new Set(rows.flatMap((c) => c.hosts.map((h) => h.name)))];
  const ids = new Map(db.prepare("SELECT id, name FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name IN (SELECT value FROM json_each(?))")
    .all(rows[0].corpId, JSON.stringify(names)).map((d) => [d.name, d.id]));
  for (const c of rows) for (const h of c.hosts) h.deviceId = ids.get(h.name) ?? null;
  return rows;
}

/** ESXi 장비가 속한 클러스터(같은 법인, 호스트 이름으로 찾음 — 은퇴한 vCenter 제외). 없으면 []. */
export function hostClusters(db, corpId, hostName) {
  return db.prepare(`SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    JOIN corporations k ON k.id = c.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id
    WHERE c.corp_id = ? AND v.status != 'retired' AND EXISTS (SELECT 1 FROM json_each(c.hosts_json) j WHERE json_extract(j.value, '$.name') = ?) ORDER BY ${ORDER}`)
    .all(corpId, hostName).map((r) => clOut(r, false));
}

/**
 * 조회 범위의 클러스터 — corpIds null = 전체. 요약 수는 범위 전체 기준, matched 는 거른 뒤 수.
 * 거르기: status(상태 목록) · haOff(HA 꺼짐만) · datacenterIds(vCenter 의 데이터센터) · name(클러스터·vCenter 이름 일부).
 */
export function listClusters(db, corpIds, { status = null, haOff = false, datacenterIds = [], name = null, limit = 50 } = {}) {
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
  const matched = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${w.join(' AND ')}`).get(...a).n;
  const rows = db.prepare(`SELECT c.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code ${FROM} WHERE ${w.join(' AND ')} ORDER BY ${ORDER} LIMIT ?`)
    .all(...a, limit).map((r) => clOut(r, false));
  return { summary, matched, rows };
}
