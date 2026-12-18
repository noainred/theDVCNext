// 가상 머신 목록 — 엣지가 vCenter 에서 읽어 보낸 VM 을 vCenter 장비 단위로 보관하고, 운영 점검 항목(위생)을 판정한다.
//
//   점검 항목(flags) — 판정 코어는 이 파일 하나(SQL 조건과 행 판정이 같은 상수를 쓴다):
//     snapshot  스냅숏이 SNAPSHOT_DAYS(3일) 넘게 남아 있음 — VMware KB 318825 는 스냅숏 하나를 72시간 넘게 쓰지 말라고 권한다.
//     tools     켜진 VM 의 VMware Tools 가 꺼져 있거나 설치되지 않음(IP·종료·백업 정지가 안 된다).
//     toolsOld  Tools 업그레이드 필요(vCenter 판정 toolsVersionStatus2).
//     offLong   OFF_DAYS(30일) 넘게 꺼져 있음 — 꺼진 것을 본 때(처음 본 VM 은 처음 본 때)부터 센다. 실제로 꺼진 시각은 더 이를 수 있다.
//     alarm     vCenter 경보 상태가 노랑·빨강(overallStatus).
//     memReclaim 켜진 VM 의 메모리를 호스트가 회수 중 — 벌룬(quickStats.balloonedMemory) 또는 호스트 스왑(swappedMemory)이 0 MB 넘음(엣지 0.19.0+).
//               호스트 메모리가 모자라거나 VM 에 메모리 제한(limit)이 걸린 신호다. 스왑된 양은 압박이 끝난 뒤에도 그 페이지를 다시 쓰거나 vMotion 할 때까지 남는다.
//     consolidate 디스크 통합 필요(runtime.consolidationNeeded) — 스냅숏을 지웠는데 델타 디스크가 기본 디스크에 합쳐지지 않음(성능·용량).
//     limit     자원 제한(limit) — 메모리 제한이 설정 메모리보다 낮음 또는 CPU 제한이 걸림(엣지 0.24.0+, resourceConfig.*Allocation.limit, -1 = 없음).
//               메모리 제한 위쪽은 호스트에 여유가 있어도 벌룬·스왑으로 회수되고, CPU 제한은 준비(ready)·제한 대기(max limited)를 만든다. 일부러 건 경우(개발·과금)도 있다.
//     conn      관리 연결이 고아·접근 불가·잘못됨(runtime.connectionState orphaned·inaccessible·invalid) — 구성 파일·데이터스토어를 잃었거나 등록이 깨짐.
//               호스트 연결이 끊겨 생긴 disconnected 는 호스트 상태가 따로 보여 주므로 넣지 않는다.
//     osEol     게스트 OS 지원 종료(벤더 무상 보안 업데이트 끝남) · osEolSoon  OS_SOON_DAYS(180일) 안에 끝남 — 판정은 guestOs.js 하나.
//               SQL 은 JS 판정을 못 부르므로, 범위 안 게스트 OS 이름(수십 가지)을 먼저 판정해 이름 목록으로 거른다(osNamesFor).
//               수명 항목(LIFE_FLAGS)은 운영 상태가 아니어서 VM 칸 색(compute.js vmCell tone)에는 넣지 않는다.
//   못 읽은 값(null)은 어느 항목에도 넣지 않는다.
import { numOrNull } from '../numOrNull.js';
import { tx } from '../db.js';
import { diffVms, recordVmChanges } from './changes.js';
import { recordVmUsage } from './usage.js';
import { guestOsLife, OS_SOON_DAYS } from './guestOs.js';
import { vlanFilter } from './vlan.js';

const DAY = 86400000;
export const MAX_VMS = 20000;
export const MAX_VM_DATASTORES = 16;
export const SNAPSHOT_DAYS = 3;
export const OFF_DAYS = 30;
export const SYNC_STALE_MS = 3 * 3600000; // 엣지는 1시간마다 다시 보낸다 — 3시간 넘게 안 오면 '오래된 목록'
export const FLAGS = Object.freeze({
  snapshot: `스냅숏 ${SNAPSHOT_DAYS}일 넘음`, tools: 'Tools 꺼짐·없음', toolsOld: 'Tools 업그레이드 필요', offLong: `${OFF_DAYS}일 넘게 꺼짐`, alarm: 'vCenter 경보',
  memReclaim: '메모리 회수 중(벌룬·스왑)', consolidate: '디스크 통합 필요', conn: '관리 연결 이상(고아·접근 불가)', limit: '자원 제한(limit)',
  osEol: '지원 끝난 OS', osEolSoon: `OS 지원 ${OS_SOON_DAYS}일 안에 끝남`,
});
// VM 관리 연결 상태(VirtualMachineConnectionState) — 점검 항목 conn 은 BAD_CONN 만
const CONN = new Set(['connected', 'disconnected', 'orphaned', 'inaccessible', 'invalid']);
export const BAD_CONN = ['orphaned', 'inaccessible', 'invalid'];
export const CONN_TEXT = { connected: '연결됨', disconnected: '연결 끊김(호스트)', orphaned: '고아(호스트에 없음)', inaccessible: '접근 불가(구성 파일)', invalid: '잘못됨(구성 오류)' };
export const LIFE_FLAGS = new Set(['osEol', 'osEolSoon']);
const OS_FLAG_STATE = { osEol: 'ended', osEolSoon: 'soon' };
const POWER = new Set(['on', 'off', 'suspended']);
const TOOLS_RUN = new Set(['guestToolsRunning', 'guestToolsNotRunning', 'guestToolsExecutingScripts']);
const TOOLS_VER = new Set(['guestToolsCurrent', 'guestToolsNeedUpgrade', 'guestToolsNotInstalled', 'guestToolsUnmanaged', 'guestToolsTooOld',
  'guestToolsSupportedOld', 'guestToolsSupportedNew', 'guestToolsTooNew', 'guestToolsBlacklisted']);
const TOOLS_OLD = ['guestToolsNeedUpgrade', 'guestToolsTooOld', 'guestToolsSupportedOld', 'guestToolsBlacklisted'];
const STATUS = new Set(['green', 'yellow', 'red', 'gray']);
const KEY_RE = /^[\w.:-]{1,80}$/;
const IP_RE = /^[0-9A-Fa-f:.%]{2,64}$/;
// 네트워크 이름 — vCenter 포트그룹 이름은 80자까지(분산 포트그룹 이름 상한과 같게 넉넉히), 제어 문자 없음
const NET_RE = /^[^\u0000-\u001f\u007f]{1,80}$/;
export const MAX_VM_NETWORKS = 10;
/** nets 열(JSON 배열 글) → 이름 배열, 모르면 null */
export function netsOf(col) {
  if (col === null || col === undefined) return null;
  try { const a = JSON.parse(col); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : null; } catch { return null; }
}

const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const int = (v, lo, hi) => { const n = numOrNull(v); return n === null || n < lo || n > hi ? null : Math.round(n); };
const real = (v, lo, hi) => { const n = numOrNull(v); return n === null || n < lo || n > hi ? null : Math.round(n * 10) / 10; };

/** 엣지가 보낸 VM 목록 정제 — 객체만·아는 필드만·키 중복은 첫 것만·상한. 반환 { items, invalid } */
export function sanitizeVms(list, receivedAt) {
  const items = [];
  const seen = new Set();
  let invalid = 0;
  for (const v of list) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.key !== 'string' || !KEY_RE.test(v.key) || seen.has(v.key)) { invalid += 1; continue; }
    const name = str(v.name, 200);
    if (!name) { invalid += 1; continue; }
    seen.add(v.key);
    const snaps = int(v.snapshots, 0, 10000) ?? 0;
    const oldest = int(v.oldestSnapshotAt, 0, receivedAt); // 미래 시각은 버린다
    items.push({
      key: v.key, name, power: POWER.has(v.power) ? v.power : null, host: str(v.host, 128),
      cpu: int(v.cpu, 0, 4096), memMb: int(v.memMb, 0, 1e8), guestOs: str(v.guestOs, 128),
      ip: typeof v.ip === 'string' && IP_RE.test(v.ip) ? v.ip : null,
      tools: TOOLS_RUN.has(v.tools) ? v.tools : null, toolsVersion: TOOLS_VER.has(v.toolsVersion) ? v.toolsVersion : null,
      committedGb: real(v.committedGb, 0, 1e7), status: STATUS.has(v.status) ? v.status : null,
      snapshots: snaps, oldestSnapshotAt: snaps > 0 ? oldest : null,
      // 쓰는 데이터스토어 참조 — 엣지 0.9.0+. 보내지 않았으면 null(모름), 빈 배열이면 '없음'. 참조 형식만·중복 제거·16개까지.
      dsKeys: Array.isArray(v.datastores) ? [...new Set(v.datastores.filter((k) => typeof k === 'string' && KEY_RE.test(k)))].slice(0, MAX_VM_DATASTORES).join(' ') : null,
      // 그 순간 사용률 — 엣지 0.10.0+, 켜진 VM 만 의미가 있다(꺼진 VM 의 값은 버린다). 터보로 100 을 넘을 수 있어 상한은 넉넉히.
      cpuPct: v.power === 'on' ? real(v.cpuPct, 0, 1000) : null, memPct: v.power === 'on' ? real(v.memPct, 0, 1000) : null,
      // 붙은 네트워크(포트그룹) 이름 — 엣지 0.17.0+. 보내지 않았으면 null(모름), 빈 배열이면 '없음'. 제어 문자 없는 이름만·중복 제거·정렬·10개까지(JSON 배열 글).
      nets: Array.isArray(v.networks) ? JSON.stringify([...new Set(v.networks.map((n) => (typeof n === 'string' ? n.trim() : '')).filter((n) => NET_RE.test(n)))].sort().slice(0, MAX_VM_NETWORKS)) : null,
      // 메모리 회수(MB) — 엣지 0.19.0+, 켜진 VM 만. 설정 메모리 상한(1e8 MB)과 같게. 디스크 통합 필요(참·거짓) · 관리 연결 상태 — 모르면 null.
      balloonMb: v.power === 'on' ? int(v.balloonMb, 0, 1e8) : null, swapMb: v.power === 'on' ? int(v.swapMb, 0, 1e8) : null,
      consolidate: v.consolidate === true ? 1 : v.consolidate === false ? 0 : null, conn: CONN.has(v.conn) ? v.conn : null,
      // 자원 제한 — 엣지 0.24.0+. -1 = 제한 없음, 모르면 null. 메모리 MB·CPU MHz.
      memLimitMb: int(v.memLimitMb, -1, 1e8), cpuLimitMhz: int(v.cpuLimitMhz, -1, 1e8),
    });
    if (items.length >= MAX_VMS) break;
  }
  return { items, invalid };
}

/** vCenter 장비 하나의 VM 목록을 통째로 바꾼다(한 트랜잭션). 전원 상태가 바뀐 VM 만 power_since 를 새로 적는다.
 *  앞 목록과 비교해 바뀐 것을 VM 변경 기록(changes.js)에 같은 트랜잭션으로 남긴다. truncated = 엣지 목록이 상한에 닿아 잘림. */
export function applyVms(db, corpId, vcenterId, items, at, { truncated = items.length >= MAX_VMS } = {}) {
  return tx(db, () => {
    const prev = new Map(db.prepare('SELECT vm_key, name, power, power_since, host_name, cpu, mem_mb, ds_keys, nets, mem_limit_mb, cpu_limit_mhz FROM vms WHERE vcenter_id = ?').all(vcenterId).map((r) => [r.vm_key, r]));
    const sync = db.prepare('SELECT reported_at FROM vm_sync WHERE vcenter_id = ?').get(vcenterId);
    const changes = diffVms(prev, items, { first: !sync, truncated });
    const hosts = new Map(db.prepare("SELECT id, name FROM devices WHERE corp_id = ? AND type = 'esxi_host'").all(corpId).map((d) => [d.name, d.id]));
    const up = db.prepare(`INSERT INTO vms (vcenter_id, vm_key, corp_id, name, power, power_since, host_name, host_id, cpu, mem_mb, guest_os, ip, tools, tools_version,
        committed_gb, status, snapshots, oldest_snapshot_at, ds_keys, first_seen_at, updated_at, cpu_pct, mem_pct, nets, balloon_mb, swap_mb, consolidate, conn, mem_limit_mb, cpu_limit_mhz)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (vcenter_id, vm_key) DO UPDATE SET name = excluded.name, power = excluded.power, power_since = excluded.power_since, host_name = excluded.host_name,
        host_id = excluded.host_id, cpu = excluded.cpu, mem_mb = excluded.mem_mb, guest_os = excluded.guest_os, ip = excluded.ip, tools = excluded.tools,
        tools_version = excluded.tools_version, committed_gb = excluded.committed_gb, status = excluded.status, snapshots = excluded.snapshots,
        oldest_snapshot_at = excluded.oldest_snapshot_at, ds_keys = excluded.ds_keys, updated_at = excluded.updated_at, cpu_pct = excluded.cpu_pct, mem_pct = excluded.mem_pct, nets = excluded.nets,
        balloon_mb = excluded.balloon_mb, swap_mb = excluded.swap_mb, consolidate = excluded.consolidate, conn = excluded.conn,
        mem_limit_mb = excluded.mem_limit_mb, cpu_limit_mhz = excluded.cpu_limit_mhz`);
    let added = 0;
    for (const v of items) {
      const p = prev.get(v.key);
      if (!p) added += 1;
      // 모르는 전원(null)은 바뀐 것으로 보지 않는다.
      const since = !p ? null : v.power !== null && p.power !== null && v.power !== p.power ? at : p.power_since;
      up.run(vcenterId, v.key, corpId, v.name, v.power, since, v.host, v.host ? hosts.get(v.host) ?? null : null, v.cpu, v.memMb, v.guestOs, v.ip, v.tools, v.toolsVersion,
        v.committedGb, v.status, v.snapshots, v.oldestSnapshotAt, v.dsKeys, at, at, v.cpuPct ?? null, v.memPct ?? null, v.nets ?? null,
        v.balloonMb ?? null, v.swapMb ?? null, v.consolidate ?? null, v.conn ?? null, v.memLimitMb ?? null, v.cpuLimitMhz ?? null);
    }
    recordVmUsage(db, corpId, vcenterId, items, at);
    const removed = db.prepare('DELETE FROM vms WHERE vcenter_id = ? AND updated_at < ?').run(vcenterId, at).changes;
    db.prepare(`INSERT INTO vm_sync (vcenter_id, corp_id, reported_at, count) VALUES (?, ?, ?, ?)
      ON CONFLICT (vcenter_id) DO UPDATE SET corp_id = excluded.corp_id, reported_at = excluded.reported_at, count = excluded.count`).run(vcenterId, corpId, at, items.length);
    const logged = recordVmChanges(db, corpId, vcenterId, changes, at, sync?.reported_at ?? null);
    return { accepted: items.length, added, removed, changes: logged };
  });
}

/** 게스트 OS 이름 목록 → 수명 항목별 이름 목록 { osEol:[…], osEolSoon:[…] } — flagSql 의 osNames 인자. */
export function osNamesFor(names, at) {
  const out = { osEol: [], osEolSoon: [] };
  for (const n of names) {
    const st = guestOsLife(n, at)?.state;
    if (st === 'ended') out.osEol.push(n); else if (st === 'soon') out.osEolSoon.push(n);
  }
  return out;
}

/** 법인들의 지원 끝난·곧 끝나는 게스트 OS VM 수(퇴역 vCenter 제외) — 컴퓨팅 요약·아침 요약·주간 리포트. 이름마다 한 번 판정. → { ended, soon } */
export function osEolCounts(db, corpIds, at = Date.now()) {
  const out = { ended: 0, soon: 0 };
  if (!corpIds.length) return out;
  for (const r of db.prepare(`SELECT m.guest_os AS g, COUNT(*) AS n FROM vms m JOIN devices v ON v.id = m.vcenter_id
    WHERE v.status != 'retired' AND m.corp_id IN (SELECT value FROM json_each(?)) AND m.guest_os IS NOT NULL GROUP BY m.guest_os`).all(JSON.stringify(corpIds))) {
    const st = guestOsLife(r.g, at)?.state;
    if (st === 'ended') out.ended += r.n; else if (st === 'soon') out.soon += r.n;
  }
  return out;
}

/**
 * 법인들의 VM 운영 신호 수(퇴역 vCenter 제외, 엣지 0.19.0+) — 컴퓨팅 요약·아침 요약·주간 리포트. 판정은 flagSql 그대로.
 * known = 관리 연결 상태를 아는 VM(0.19.0 이상 엣지가 보낸 것) — 0 이면 세지 못한 것이다(0 대와 다름).
 * → { known, memReclaim, conn, consolidate }
 */
export function vmSignalCounts(db, corpIds, at = Date.now()) {
  const out = { known: 0, memReclaim: 0, conn: 0, consolidate: 0 };
  if (!corpIds.length) return out;
  const base = "FROM vms m JOIN devices v ON v.id = m.vcenter_id WHERE v.status != 'retired' AND m.corp_id IN (SELECT value FROM json_each(?))";
  const ids = JSON.stringify(corpIds);
  out.known = db.prepare(`SELECT COUNT(*) AS n ${base} AND m.conn IS NOT NULL`).get(ids).n;
  if (!out.known) return out;
  for (const f of ['memReclaim', 'conn', 'consolidate']) {
    const [sql, a] = flagSql(f, at);
    out[f] = db.prepare(`SELECT COUNT(*) AS n ${base} AND ${sql}`).get(ids, ...a).n;
  }
  return out;
}

/** 점검 항목 SQL 조건(별칭 m) — 행 판정 flagsOf 와 같은 기준. osNames = osNamesFor(범위 안 이름) — 수명 항목에만 필요. */
export function flagSql(flag, at, osNames = null) {
  const snapBefore = at - SNAPSHOT_DAYS * DAY;
  const offBefore = at - OFF_DAYS * DAY;
  switch (flag) {
    case 'snapshot': return [`(m.snapshots > 0 AND m.oldest_snapshot_at IS NOT NULL AND m.oldest_snapshot_at < ?)`, [snapBefore]];
    case 'tools': return [`(m.power = 'on' AND (m.tools = 'guestToolsNotRunning' OR m.tools_version = 'guestToolsNotInstalled'))`, []];
    case 'toolsOld': return [`(m.tools_version IN (${TOOLS_OLD.map(() => '?').join(', ')}))`, TOOLS_OLD];
    case 'offLong': return [`(m.power = 'off' AND COALESCE(m.power_since, m.first_seen_at) < ?)`, [offBefore]];
    case 'alarm': return [`(m.status IN ('yellow', 'red'))`, []];
    case 'memReclaim': return [`(m.power = 'on' AND (m.balloon_mb > 0 OR m.swap_mb > 0))`, []];
    case 'consolidate': return [`(m.consolidate = 1)`, []];
    case 'conn': return [`(m.conn IN (${BAD_CONN.map(() => '?').join(', ')}))`, BAD_CONN];
    case 'limit': return ['((m.mem_limit_mb >= 0 AND m.mem_mb IS NOT NULL AND m.mem_limit_mb < m.mem_mb) OR m.cpu_limit_mhz >= 0)', []];
    case 'osEol': case 'osEolSoon': return [`(m.guest_os IN (SELECT value FROM json_each(?)))`, [JSON.stringify(osNames?.[flag] ?? [])]];
    default: return null;
  }
}

/** 한 행의 점검 항목 목록. */
export function flagsOf(r, at) {
  const out = [];
  if (r.snapshots > 0 && r.oldest_snapshot_at != null && r.oldest_snapshot_at < at - SNAPSHOT_DAYS * DAY) out.push('snapshot');
  if (r.power === 'on' && (r.tools === 'guestToolsNotRunning' || r.tools_version === 'guestToolsNotInstalled')) out.push('tools');
  if (TOOLS_OLD.includes(r.tools_version)) out.push('toolsOld');
  if (r.power === 'off' && (r.power_since ?? r.first_seen_at) < at - OFF_DAYS * DAY) out.push('offLong');
  if (r.status === 'yellow' || r.status === 'red') out.push('alarm');
  if (r.power === 'on' && (r.balloon_mb > 0 || r.swap_mb > 0)) out.push('memReclaim');
  if (r.consolidate === 1) out.push('consolidate');
  if (BAD_CONN.includes(r.conn)) out.push('conn');
  if (limitOf(r)) out.push('limit');
  const life = guestOsLife(r.guest_os, at)?.state;
  for (const [f, st] of Object.entries(OS_FLAG_STATE)) if (life === st) out.push(f);
  return out;
}

/** 자원 제한 — 메모리 제한이 설정 메모리보다 낮거나 CPU 제한이 있으면 { memMb, cpuMhz }(없는 쪽 null), 아니면 null. 판정은 flagSql 'limit' 과 같다. */
export function limitOf(r) {
  const mem = r.mem_limit_mb !== null && r.mem_limit_mb !== undefined && r.mem_limit_mb >= 0 && r.mem_mb !== null && r.mem_mb !== undefined && r.mem_limit_mb < r.mem_mb ? r.mem_limit_mb : null;
  const cpu = r.cpu_limit_mhz !== null && r.cpu_limit_mhz !== undefined && r.cpu_limit_mhz >= 0 ? r.cpu_limit_mhz : null;
  return mem === null && cpu === null ? null : { memMb: mem, cpuMhz: cpu };
}

export const vmOut = (r, at) => ({
  key: r.vm_key, name: r.name, corpId: r.corp_id, corpCode: r.corp_code, vcenterId: r.vcenter_id, vcenterName: r.vcenter_name,
  datacenterId: r.datacenter_id, datacenterCode: r.dc_code, power: r.power, powerSince: r.power_since, firstSeenAt: r.first_seen_at,
  host: r.host_name, hostId: r.host_id, cpu: r.cpu, memMb: r.mem_mb, guestOs: r.guest_os, ip: r.ip, tools: r.tools, toolsVersion: r.tools_version,
  committedGb: r.committed_gb, status: r.status, snapshots: r.snapshots, oldestSnapshotAt: r.oldest_snapshot_at, updatedAt: r.updated_at, flags: flagsOf(r, at),
  osLife: guestOsLife(r.guest_os, at),
  // 붙은 네트워크(포트그룹, 엣지 0.17.0+) — 모르면 null
  networks: netsOf(r.nets),
  // 마지막 사용률 표본(엣지 0.10.0+) — 켜진 VM 만, 없으면 null
  cpuPct: r.power === 'on' ? r.cpu_pct ?? null : null, memPct: r.power === 'on' ? r.mem_pct ?? null : null,
  // 메모리 회수(MB, 엣지 0.19.0+ 켜진 VM) · 디스크 통합 필요 · 관리 연결 상태 — 모르면 null
  balloonMb: r.power === 'on' ? r.balloon_mb ?? null : null, swapMb: r.power === 'on' ? r.swap_mb ?? null : null,
  consolidate: r.consolidate === 1 ? true : r.consolidate === 0 ? false : null, conn: r.conn ?? null,
  // 자원 제한(엣지 0.24.0+) — -1 = 없음, 모르면 null
  memLimitMb: r.mem_limit_mb ?? null, cpuLimitMhz: r.cpu_limit_mhz ?? null,
});

/**
 * 목록 조회. scope: { corpIds(null=전체), corpId, datacenterId, datacenterIds, vcenterId, hostId } · filter: { q, power, flag, net, netLike, noNet, vlan } · limit.
 * 반환 { rows, total, summary(범위 전체 — q·power·flag 와 상관없이), sync }
 */
export function listVms(db, scope, filter, limit, at) {
  const where = ["v.status != 'retired'"]; const args = [];
  if (scope.corpIds !== null) { where.push('m.corp_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(scope.corpIds)); }
  if (scope.corpId) { where.push('m.corp_id = ?'); args.push(scope.corpId); }
  if (scope.datacenterId) { where.push('v.datacenter_id = ?'); args.push(scope.datacenterId); }
  if (scope.datacenterIds?.length) { where.push('v.datacenter_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(scope.datacenterIds)); }
  if (scope.vcenterId) { where.push('m.vcenter_id = ?'); args.push(scope.vcenterId); }
  if (scope.hostId) { where.push('m.host_id = ?'); args.push(scope.hostId); }
  const scopeWhere = where.join(' AND ') || '1';
  const scopeArgs = [...args];
  if (filter.q) {
    where.push("(m.name LIKE ? ESCAPE '\\' OR m.ip LIKE ? ESCAPE '\\' OR m.guest_os LIKE ? ESCAPE '\\' OR m.host_name LIKE ? ESCAPE '\\' OR m.nets LIKE ? ESCAPE '\\')");
    const like = `%${filter.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like, like, like, like);
  }
  // 네트워크(포트그룹) 이름이 정확히 같은 VM — 가상화 화면 네트워크 칸·VM 화면에서
  if (filter.net) { where.push('m.nets IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(m.nets) WHERE value = ?)'); args.push(filter.net); }
  // 네트워크 이름 조각(질문 '포트그룹 db VM') · 켜졌는데 붙은 네트워크가 없음(질문 '네트워크 없는 VM')
  if (filter.netLike) { where.push("m.nets IS NOT NULL AND m.nets LIKE ? ESCAPE '\\'"); args.push(`%${filter.netLike.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  if (filter.noNet) where.push("m.nets = '[]' AND m.power = 'on'");
  // VLAN 번호 — 그 VLAN 을 쓰는 분산·표준 포트그룹에 붙은 VM(vlan.js). 어디서 몇 개를 찾았는지 함께 돌려준다.
  let vlanInfo = null;
  if (Number.isInteger(filter.vlan)) { const v = vlanFilter(db, scope, filter.vlan, at); where.push(v.sql); args.push(...v.args); vlanInfo = v.info; }
  if (filter.power) { where.push('m.power = ?'); args.push(filter.power); }
  const FROM = 'FROM vms m JOIN devices v ON v.id = m.vcenter_id JOIN corporations c ON c.id = m.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id';
  // 범위 안 게스트 OS 이름(수십 가지)을 한 번 판정 — 수명 항목의 SQL 조건과 요약 수가 같은 판정을 쓴다.
  const osNames = osNamesFor(db.prepare(`SELECT DISTINCT m.guest_os AS g ${FROM} WHERE ${scopeWhere} AND m.guest_os IS NOT NULL`).all(...scopeArgs).map((x) => x.g), at);
  if (filter.flag) { const [sql, a] = flagSql(filter.flag, at, osNames); where.push(sql); args.push(...a); }
  const w = where.join(' AND ') || '1';
  const total = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT m.*, v.name AS vcenter_name, v.datacenter_id, d.code AS dc_code, c.code AS corp_code ${FROM} WHERE ${w}
    ORDER BY m.name COLLATE NOCASE, m.vm_key LIMIT ?`).all(...args, limit).map((r) => vmOut(r, at));
  const counts = (sql, a = []) => db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${scopeWhere} AND ${sql}`).get(...scopeArgs, ...a).n;
  const summary = { total: counts('1'), on: counts("m.power = 'on'"), off: counts("m.power = 'off'"), suspended: counts("m.power = 'suspended'") };
  for (const f of Object.keys(FLAGS)) { const [sql, a] = flagSql(f, at, osNames); summary[f] = counts(sql, a); }
  const syncWhere = []; const syncArgs = [];
  if (scope.corpIds !== null) { syncWhere.push('s.corp_id IN (SELECT value FROM json_each(?))'); syncArgs.push(JSON.stringify(scope.corpIds)); }
  if (scope.corpId) { syncWhere.push('s.corp_id = ?'); syncArgs.push(scope.corpId); }
  if (scope.datacenterId) { syncWhere.push('v.datacenter_id = ?'); syncArgs.push(scope.datacenterId); }
  if (scope.vcenterId) { syncWhere.push('s.vcenter_id = ?'); syncArgs.push(scope.vcenterId); }
  const sync = db.prepare(`SELECT s.vcenter_id, s.reported_at, s.count, v.name FROM vm_sync s JOIN devices v ON v.id = s.vcenter_id WHERE ${syncWhere.join(' AND ') || '1'} ORDER BY v.name`)
    .all(...syncArgs).map((s) => ({ vcenterId: s.vcenter_id, name: s.name, reportedAt: s.reported_at, count: s.count, stale: at - s.reported_at > SYNC_STALE_MS }));
  return { rows, total, summary, sync, ...(vlanInfo ? { vlan: vlanInfo } : {}) };
}
