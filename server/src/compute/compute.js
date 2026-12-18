// 컴퓨팅 — vCenter · 클러스터 · 호스트 · VM 과 물리 서버를 한 화면에서 보기 위한 모음 조회.
// 새로 수집하지 않는다: clusters(엣지 vCenter 보고) · vms(VM 목록) · devices · device_status · device_hardware(Redfish) ·
// host_maintenance · 보증을 읽는 시점에 맞춘다. 판정은 각 모듈의 것을 그대로 쓴다(N+1·과할당 = cluster/clusters.js, VM 점검 = vms/vms.js).
import { vcenterClusters, imbalancedClusters } from '../cluster/clusters.js';
import { balanceOf, balanceText } from '../cluster/balance.js';
import { vcenterDatastores, DEFAULT_DATASTORE_PCT } from '../datastore/datastores.js';
import { flagsOf, LIFE_FLAGS, osEolCounts, netsOf, BAD_CONN, CONN_TEXT, vmSignalCounts, limitOf } from '../vms/vms.js';
import { networkSummary } from '../vms/networks.js';
import { dvpgMap, dvpgChecks } from '../hostnet/dvpg.js';
import { getAlerting } from '../settings.js';
import { MAINT_FRESH_MS, maintCountsByCorp } from '../hostmaint/hostmaint.js';
import { loadStatusMap } from '../edge/status.js';
import { deviceHealth } from '../edge/health.js';
import { monitoringFor } from '../policy/engine.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { effectiveWarrantySql } from '../warranty/warranty.js';
import { buildMixOf, buildLabel } from '../cluster/builds.js';
import { hostSecurityOf, ntpDriftOf, securityChecks, securityCounts, SECURE_SINCE_FIELDS } from './hostSecurity.js';
import { bootOf, bootChecks, bootCounts } from './hostBoot.js';
import { hostNicsOf, nicOf, nicChecks, nicCounts, NIC_STALE_MIN } from '../hostnet/nics.js';
import { hostPathsOf, pathOf, pathChecks, pathCounts } from '../hoststor/paths.js';
import { hostSensorsOf, sensorOf, sensorChecks, sensorCounts } from '../hosthw/sensors.js';
import { pgDriftOf, pgDriftChecks, driftCounts } from '../hostnet/portgroups.js';
import { applianceOf, applianceChecks, applianceView, applianceCondition, applianceCounts } from '../appliance/appliance.js';
import { colToTags } from '../tags.js';
import { inletOf } from '../util/inlet.js';

const DAY = 86400000;
export const SOON_DAYS = 90; // 보증·EOL '곧' 기준
export const RUNWAY_WARN_DAYS = 30; // 클러스터 N+1 100% 예상이 이 안이면 '볼 것'
export const SERVER_TYPES = Object.freeze(['esxi_host', 'server']);
// 하드웨어 다섯 부분(Redfish 구성 요소 kind → 화면 칸). cpu 는 칸을 따로 두지 않는다.
export const PARTS = Object.freeze({ psu: ['psu'], temp: ['temp'], fan: ['fan'], disk: ['drive', 'controller'], memory: ['memory'] });
export const PART_TEXT = Object.freeze({ psu: '전원', temp: '온도', fan: '팬', disk: '디스크', memory: 'DIMM' });
const HEALTH_RANK = { ok: 0, warning: 1, critical: 2 };
const TONE = ['ok', 'warn', 'bad'];

const r1 = (v) => Math.round(v * 10) / 10;
const pct = (used, total) => (typeof used === 'number' && typeof total === 'number' && total > 0 ? r1((used / total) * 100) : null);
const ids = (corps) => JSON.stringify(corps.map((c) => c.id));
const daysUntil = (ymd, at) => {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const t = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isNaN(t) ? null : Math.floor((t - at) / DAY);
};

/** 법인마다 '장비 상태 판정기' — 감시 정책(태그 범위 포함)의 보고 끊김 기준으로 up/down/stale/unreported. */
export function healthOf(db, corps, at) {
  const all = listPolicies(db);
  const byCorp = new Map(corps.map((c) => [c.id, { resolve: monitoringFor(policiesForCorp(db, c.id, all)), statuses: loadStatusMap(db, c.id) }]));
  return (corpId, deviceId, tagsCol) => {
    const x = byCorp.get(corpId);
    if (!x) return { state: 'unreported', status: null };
    const st = x.statuses.get(deviceId) || null;
    return { state: deviceHealth(st, x.resolve(colToTags(tagsCol)), at).state, status: st };
  };
}

/** VM 한 대 — 화면 칸에 필요한 것만. tone: on·off·warn(노랑 경보 또는 점검 항목)·bad(빨강 경보·관리 연결 이상). 수명 항목(지원 끝난 OS)은 운영 상태가 아니라 색에 넣지 않는다. */
export function vmCell(r, at) {
  const flags = flagsOf(r, at);
  const tone = r.status === 'red' || BAD_CONN.includes(r.conn) ? 'bad' : r.power !== 'on' ? 'off' : r.status === 'yellow' || flags.some((f) => !LIFE_FLAGS.has(f)) ? 'warn' : 'ok';
  return {
    key: r.vm_key, name: r.name, power: r.power, tone, flags, cpu: r.cpu, memMb: r.mem_mb, guestOs: r.guest_os, ip: r.ip,
    snapshots: r.snapshots, oldestSnapshotAt: r.oldest_snapshot_at, tools: r.tools, status: r.status, powerSince: r.power_since ?? r.first_seen_at,
    // 마지막 사용률 표본(엣지 0.10.0+, 켜진 VM) — 없으면 null('VM 색: CPU·메모리' 에서 회색)
    cpuPct: r.power === 'on' ? r.cpu_pct ?? null : null, memPct: r.power === 'on' ? r.mem_pct ?? null : null,
    // 쓰는 데이터스토어 key(엣지 0.9.0+) — 모르면 null(빈 목록과 다름)
    ds: r.ds_keys ? r.ds_keys.split(' ').filter(Boolean) : null,
    // 붙은 네트워크(포트그룹) 이름(엣지 0.17.0+) — 모르면 null
    nets: netsOf(r.nets),
    // 메모리 회수 MB(엣지 0.19.0+, 켜진 VM) — 모르면 null
    balloonMb: r.power === 'on' ? r.balloon_mb ?? null : null, swapMb: r.power === 'on' ? r.swap_mb ?? null : null,
    // 자원 제한(엣지 0.24.0+) — 걸렸으면 { memMb, cpuMhz }, 없거나 모르면 null · limitKnown = 제한 여부를 앎
    limit: limitOf(r), limitKnown: r.mem_limit_mb !== null && r.mem_limit_mb !== undefined,
  };
}

/** 볼 수 있는 법인의 vCenter 목록 — 칩·요약용. 나쁜 것(클러스터 문제·꺼짐) 먼저, 그다음 법인·이름 순. */
export function vcenterList(db, corps, at = Date.now()) {
  if (!corps.length) return [];
  const health = healthOf(db, corps, at);
  const cl = new Map(db.prepare(`SELECT c.vcenter_id, COUNT(*) AS n, SUM(c.host_count) AS hosts, SUM(c.active_count) AS active,
      SUM(c.status IN ('over', 'tight', 'single')) AS issues FROM clusters c WHERE c.corp_id IN (SELECT value FROM json_each(?)) GROUP BY c.vcenter_id`)
    .all(ids(corps)).map((r) => [r.vcenter_id, r]));
  const vm = new Map(db.prepare(`SELECT vcenter_id, COUNT(*) AS n, SUM(power = 'on') AS on_n FROM vms WHERE corp_id IN (SELECT value FROM json_each(?)) GROUP BY vcenter_id`)
    .all(ids(corps)).map((r) => [r.vcenter_id, r]));
  const rows = db.prepare(`SELECT v.id, v.name, v.corp_id, v.tags, k.code AS corp_code, d.id AS dc_id, d.code AS dc_code FROM devices v
      JOIN corporations k ON k.id = v.corp_id JOIN datacenters d ON d.id = v.datacenter_id
      WHERE v.type = 'vcenter' AND v.status != 'retired' AND v.corp_id IN (SELECT value FROM json_each(?))`).all(ids(corps));
  const tilted = new Map();
  for (const x of imbalancedClusters(db, corps.map((c) => c.id))) tilted.set(x.vcenterId, (tilted.get(x.vcenterId) || 0) + 1);
  // 어플라이언스 색(appliance.js 판정) — 걸린 것이 없으면 ok, 못 읽었으면 null
  const apTone = new Map();
  for (const r of db.prepare('SELECT device_id, data FROM vcenter_appliance WHERE corp_id IN (SELECT value FROM json_each(?))').all(ids(corps))) {
    let d = null;
    try { d = JSON.parse(r.data); } catch { d = null; }
    const bad = applianceCondition(d);
    apTone.set(r.device_id, bad === null ? null : bad.some((x) => x.color === 'red') ? 'bad' : bad.length ? 'warn' : 'ok');
  }
  const out = rows.map((v) => {
    const c = cl.get(v.id); const m = vm.get(v.id);
    return {
      appliance: apTone.get(v.id) ?? null,
      id: v.id, name: v.name, corpId: v.corp_id, corpCode: v.corp_code, datacenterId: v.dc_id, datacenterCode: v.dc_code, state: health(v.corp_id, v.id, v.tags).state,
      clusters: c?.n || 0, hosts: c?.hosts || 0, hostsActive: c?.active || 0, clusterIssues: c?.issues || 0, clusterImbalanced: tilted.get(v.id) || 0, vms: m?.n || 0, vmsOn: m?.on_n || 0, vmListed: !!m,
    };
  });
  const bad = (x) => (x.state === 'down' || x.state === 'stale' ? 2 : x.clusterIssues ? 1 : 0);
  return out.sort((a, b) => bad(b) - bad(a) || a.corpCode.localeCompare(b.corpCode) || a.name.localeCompare(b.name));
}

/**
 * vCenter 하나 — 클러스터 → 호스트 → VM. 클러스터에 없는 호스트에 놓인 VM 은 '클러스터 밖' 묶음(key null)으로.
 * 반환 { clusters, vmSync, checks, totals }
 */
export function vcenterView(db, vc, at = Date.now()) {
  const clusters = vcenterClusters(db, vc.id);
  const rows = db.prepare('SELECT * FROM vms WHERE vcenter_id = ? ORDER BY name').all(vc.id);
  const sync = db.prepare('SELECT reported_at, count FROM vm_sync WHERE vcenter_id = ?').get(vc.id) || null;
  const byHost = new Map();
  for (const r of rows) {
    const k = r.host_name || '';
    if (!byHost.has(k)) byHost.set(k, []);
    byHost.get(k).push(vmCell(r, at));
  }
  // ESXi 장비 상태(보고 끊김·장애)와 Redfish 하드웨어 — 물리 서버 화면과 같은 판정(healthOf · partsOf)
  const devIds = [...new Set(clusters.flatMap((c) => c.hosts.map((h) => h.deviceId)).filter((x) => x != null))];
  const devRows = new Map(devIds.length ? db.prepare(`SELECT d.id, d.tags, h.health AS hw_health, h.data AS hw_data FROM devices d LEFT JOIN device_hardware h ON h.device_id = d.id
    WHERE d.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(devIds)).map((r) => [r.id, r]) : []);
  const health = devIds.length ? healthOf(db, [{ id: vc.corp_id }], at) : null;
  // ESXi 버전·빌드(구성 수집)와 마지막 빌드 변경 시각 — 클러스터 빌드 섞임 판정(cluster/builds.js)
  // 보안 구성(SSH·Shell·NTP·잠금 모드)과 SSH·Shell 이 켜진 시각 — hostSecurity.js
  const esxiOf = new Map();
  if (devIds.length) {
    for (const r of db.prepare('SELECT device_id, data FROM device_config WHERE device_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(devIds))) {
      let d = null;
      try { d = JSON.parse(r.data); } catch { d = null; }
      if (d) esxiOf.set(r.device_id, { version: typeof d.esxiVersion === 'string' ? d.esxiVersion : null, build: typeof d.esxiBuild === 'string' ? d.esxiBuild : null, changedAt: null, cfg: d, changed: {} });
    }
    const fields = JSON.stringify(['esxiBuild', ...SECURE_SINCE_FIELDS]);
    for (const r of db.prepare('SELECT device_id, field, MAX(ts) AS ts FROM config_changes WHERE field IN (SELECT value FROM json_each(?)) AND device_id IN (SELECT value FROM json_each(?)) GROUP BY device_id, field').all(fields, JSON.stringify(devIds))) {
      const e = esxiOf.get(r.device_id);
      if (!e) continue;
      if (r.field === 'esxiBuild') e.changedAt = r.ts;
      else e.changed[r.field] = r.ts;
    }
  }
  // 재부팅 필요·부팅 시각(엣지 0.14.0) — hostBoot.js. 못 읽었으면 null
  const bootOut = (id) => {
    const e = id == null ? null : esxiOf.get(id);
    const b = e ? bootOf(e.cfg, at) : null;
    return b?.known ? { rebootRequired: b.rebootRequired, bootAt: b.bootAt, uptimeDays: b.uptimeDays, recent: b.recent } : null;
  };
  // 물리 NIC 링크·업링크(엣지 0.16.0, hostnet/nics.js) — 칸에는 판정만(NIC 목록은 물리 서버 화면)
  const nicRows = hostNicsOf(db, devIds);
  const nicOut = (id) => {
    const n = id == null ? null : nicOf(nicRows.get(id), at);
    return n ? { tone: n.tone, issues: n.issues, up: n.up, total: n.total, stale: n.stale } : null;
  };
  // 스토리지 경로(멀티패스, 엣지 0.20.0, hoststor/paths.js) — 칸에는 판정만(LUN 목록은 물리 서버 화면)
  const pathRows = hostPathsOf(db, devIds);
  const pathOut = (id) => {
    const p = id == null ? null : pathOf(pathRows.get(id), at);
    return p ? { tone: p.tone, issues: p.issues, luns: p.luns, stale: p.stale } : null;
  };
  // vCenter 하드웨어 센서(엣지 0.21.0, hosthw/sensors.js) — 칸에는 판정만(센서 목록은 물리 서버 화면)
  const sensorRows = hostSensorsOf(db, devIds);
  const sensorOut = (id) => {
    const s = id == null ? null : sensorOf(sensorRows.get(id), at);
    return s ? { tone: s.tone, issues: s.issues, stale: s.stale } : null;
  };
  const secOf = (id) => {
    const e = id == null ? null : esxiOf.get(id);
    if (!e) return null;
    const s = hostSecurityOf(e.cfg, e.changed, at);
    return s.known ? { issues: s.issues, lockdown: s.values.lockdown, ntpServers: s.values.ntpServers } : null;
  };
  const deviceOf = (id) => {
    const r = id == null ? null : devRows.get(id);
    if (!r) return { state: null, hw: null };
    let hw = null;
    if (r.hw_data) {
      let data = null;
      try { data = JSON.parse(r.hw_data); } catch { data = null; }
      const parts = data ? partsOf(data) : {};
      const issues = Object.entries(parts).filter(([, t]) => t === 'warn' || t === 'bad').map(([p, t]) => ({ part: p, label: PART_TEXT[p], tone: t }));
      const tone = r.hw_health === 'critical' || issues.some((x) => x.tone === 'bad') ? 'bad' : r.hw_health === 'warning' || issues.length ? 'warn' : 'ok';
      hw = { tone, issues };
    }
    return { state: health(vc.corp_id, r.id, r.tags).state, hw };
  };
  const placed = new Set();
  const hostOut = (h) => {
    placed.add(h.name);
    const vms = byHost.get(h.name) || [];
    const on = vms.filter((m) => m.power === 'on');
    return {
      name: h.name, deviceId: h.deviceId ?? null, connection: h.connection ?? null, maintenance: h.maintenance === true, cores: h.cores ?? null,
      cpuPct: pct(h.cpuUsed, h.cpuTotal), memPct: pct(h.memUsedMb, h.memTotalMb), memTotalMb: h.memTotalMb ?? null,
      ...deviceOf(h.deviceId), vmsOn: on.length, vcpuOn: on.reduce((a, m) => a + (m.cpu || 0), 0), vms,
      esxi: h.deviceId != null && esxiOf.has(h.deviceId) ? { version: esxiOf.get(h.deviceId).version, build: esxiOf.get(h.deviceId).build } : null,
      sec: secOf(h.deviceId),
      boot: bootOut(h.deviceId),
      nic: nicOut(h.deviceId), netOdd: null,
      path: pathOut(h.deviceId),
      sensor: sensorOut(h.deviceId),
    };
  };
  // 클러스터 네트워크 일관성(엣지 0.18.0 표준 포트그룹·분산 스위치 연결, hostnet/portgroups.js) — 쓰는 켜진 VM 수는 VM 칸의 nets(엣지 0.17.0+)
  const driftOf = (hosts) => {
    const usage = new Map();
    for (const h of hosts) for (const m of h.vms) if (m.power === 'on') for (const n of m.nets || []) usage.set(n, (usage.get(n) || 0) + 1);
    const d = pgDriftOf(hosts.map((h) => ({ name: h.name, row: h.deviceId == null ? null : nicRows.get(h.deviceId) ?? null })), usage, at);
    if (d) for (const h of hosts) if (d.odd.has(h.name)) h.netOdd = d.odd.get(h.name);
    return d;
  };
  const out = clusters.map((c) => {
    const hosts = c.hosts.map(hostOut);
    const netDrift = driftOf(hosts);
    const build = buildMixOf(hosts.map((h) => ({ name: h.name, version: h.esxi?.version ?? null, build: h.esxi?.build ?? null, changedAt: h.deviceId != null ? esxiOf.get(h.deviceId)?.changedAt ?? null : null })), at);
    if (build.mixed) for (const h of hosts) h.buildBehind = !!h.esxi?.build && h.esxi.build !== build.newest.build;
    return {
      key: c.key, name: c.name, ha: c.ha, admission: c.admission, drs: c.drs, drsMode: c.drsMode, status: c.status,
      cpuPct: c.cpuPct, cpuN1: c.cpuN1, memPct: c.memPct, memN1: c.memN1, hostCount: c.hostCount, activeCount: c.activeCount, overcommit: c.overcommit,
      balance: balanceOf(hosts), forecast: c.forecast ?? null, build, netDrift: netDrift ? { compared: netDrift.compared, pgCompared: netDrift.pgCompared, items: netDrift.items } : null, ntpDrift: ntpDriftOf(hosts.map((h) => ({ name: h.name, ntpServers: h.sec?.ntpServers ?? null }))), hosts,
    };
  });
  const loose = [...byHost.keys()].filter((h) => !placed.has(h)).sort();
  if (loose.length) {
    out.push({ key: null, name: '클러스터 밖', status: null, hostCount: loose.length, activeCount: null, overcommit: null,
      hosts: loose.map((h) => ({ ...hostOut({ name: h || '(호스트 모름)' }), vms: byHost.get(h) })) });
  }
  const vmsOn = rows.filter((r) => r.power === 'on').length;
  // 데이터스토어 — 사용률 높은 순, 그 데이터스토어를 쓰는 VM 수(VM 목록의 ds_keys — 엣지 0.9.0 미만이면 모름)
  const dsUse = new Map();
  let dsKnown = 0;
  for (const r of rows) {
    if (!r.ds_keys) continue;
    dsKnown += 1;
    for (const k of new Set(r.ds_keys.split(' ').filter(Boolean))) {
      const u = dsUse.get(k) || { vms: 0, vmsOn: 0 };
      u.vms += 1; if (r.power === 'on') u.vmsOn += 1;
      dsUse.set(k, u);
    }
  }
  const datastores = vcenterDatastores(db, vc.id).map((d) => ({
    key: d.key, name: d.name, type: d.type, capacityGb: d.capacityGb, freeGb: d.freeGb, usedPct: d.usedPct, provisionedPct: d.provisionedPct,
    accessible: d.accessible, maintenance: d.maintenance, daysToFull: d.forecast?.daysToFull ?? null,
    vms: dsKnown ? dsUse.get(d.key)?.vms || 0 : null, vmsOn: dsKnown ? dsUse.get(d.key)?.vmsOn || 0 : null,
  }));
  // 어플라이언스 상태(엣지 0.15.0+, appliance/appliance.js) — 못 받았으면 null
  const app = applianceOf(db, vc.id);
  // 분산 포트그룹(엣지 0.23.0+, hostnet/dvpg.js) — VLAN·분산 스위치·보안 정책. 못 받았거나 오래됐으면 null(모름)
  const dvpg = dvpgMap(db, vc.id, at);
  return { clusters: out, datastores, dsPct: DEFAULT_DATASTORE_PCT, networks: networkSummary(rows, pgVlans(nicRows, at), dvpg), vmSync: sync ? { reportedAt: sync.reported_at, count: sync.count } : null, appliance: applianceView(app, at),
    checks: vcenterChecks(out, rows, sync, at, datastores, app, dvpg), totals: { vms: rows.length, vmsOn, hosts: placed.size } };
}

/** 표준 포트그룹 이름 → VLAN 집합(받은 지 60분 안인 호스트, 아는 VLAN 만) — 네트워크 칸에 VLAN 을 붙인다. 분산 포트그룹 VLAN 은 hostnet/dvpg.js. */
function pgVlans(nicRows, at) {
  const out = new Map();
  for (const r of nicRows.values()) {
    if (at - r.observedAt > NIC_STALE_MIN * 60000 || !Array.isArray(r.data.portgroups)) continue;
    for (const g of r.data.portgroups) {
      if (g.vlan === null || g.vlan === undefined) continue;
      if (!out.has(g.name)) out.set(g.name, new Set());
      out.get(g.name).add(g.vlan);
    }
  }
  return out;
}

/**
 * 호스트 하나의 메모리 회수(엣지 0.19.0+ VM 벌룬·스왑) — 켜진 VM 중 점검 항목 memReclaim 인 것. 없으면 null.
 * 호스트 메모리 사용률이 낮으면(80% 아래) 호스트 부족보다 VM 메모리 제한(limit)이나 지나간 압박의 남은 스왑일 가능성을 함께 적는다.
 * → { count, balloonMb, swapMb, vms:[이름 3개], text }
 */
export const RECLAIM_HOST_PCT = 80;
export function memReclaimOf(h) {
  const rec = (h.vms || []).filter((v) => v.power === 'on' && v.flags.includes('memReclaim'));
  if (!rec.length) return null;
  const sum = (k) => rec.reduce((a, v) => a + (v[k] || 0), 0);
  const gb = (mb) => (mb >= 1024 ? `${Math.round(mb / 102.4) / 10} GB` : `${mb} MB`);
  const b = sum('balloonMb'); const s = sum('swapMb');
  const parts = [b ? `벌룬 ${gb(b)}` : '', s ? `스왑 ${gb(s)}` : ''].filter(Boolean).join(' · ');
  const names = rec.slice().sort((x, y) => (y.balloonMb || 0) + (y.swapMb || 0) - (x.balloonMb || 0) - (x.swapMb || 0)).map((v) => v.name);
  // 메모리 제한(엣지 0.24.0+)을 알면 원인을 가른다 — 제한이 설정 메모리보다 낮은 VM 은 호스트에 여유가 있어도 회수된다
  const capped = rec.filter((v) => v.limit?.memMb !== null && v.limit?.memMb !== undefined);
  const hostLow = h.memPct !== null && h.memPct !== undefined && h.memPct < RECLAIM_HOST_PCT;
  const hostShort = `호스트 메모리가 모자란 신호입니다${h.memPct !== null && h.memPct !== undefined ? `(사용 ${h.memPct}%)` : ''} — VM 을 옮기거나 메모리를 늘리세요`;
  const why = capped.length === rec.length ? `메모리 제한(limit)이 설정 메모리보다 낮게 걸려 있습니다 — 호스트 부족이 아니라 제한 때문이니 제한을 풀거나 올리세요`
    : capped.length ? `${capped.length}대(${capped.slice(0, 2).map((v) => v.name).join(', ')})는 메모리 제한(limit) 때문, 나머지는 ${hostLow ? '지나간 압박에서 남은 스왑일 수 있습니다' : hostShort}`
      : hostLow ? `호스트 메모리 사용 ${h.memPct}% — ${rec.every((v) => v.limitKnown) ? '메모리 제한도 없어 지나간 압박에서 남은 스왑일 가능성이 큽니다' : '호스트 부족보다 VM 메모리 제한(limit)이나 지나간 압박에서 남은 스왑일 수 있습니다'}`
        : hostShort;
  return { count: rec.length, balloonMb: b, swapMb: s, vms: names.slice(0, 3), text: `메모리 회수 중인 VM ${rec.length}대(${parts}: ${names.slice(0, 3).join(', ')}${rec.length > 3 ? ' 외' : ''}) — ${why}` };
}

/** '이 vCenter 에서 볼 것' — 나쁜 것 먼저. 판정은 클러스터·VM·어플라이언스 모듈 결과를 그대로 모은다. */
function vcenterChecks(clusters, rows, sync, at, datastores = [], app = null, dvpg = null) {
  const out = [...applianceChecks(app, at)];
  // 보안 정책을 허용한 분산 포트그룹 — 붙은 켜진 VM 수(VM 목록 nets)로 주의·참고를 가른다
  if (dvpg) {
    const usage = new Map();
    for (const r of rows) if (r.power === 'on') for (const n of new Set(netsOf(r.nets) || [])) usage.set(n, (usage.get(n) || 0) + 1);
    out.push(...dvpgChecks(dvpg, usage));
  }
  for (const c of clusters) {
    if (c.key === null) continue;
    // over·tight 는 CPU·메모리 중 나쁜 쪽으로 정해진다(clusterCapacity) — 글도 그 자원으로
    const [res, n1] = (c.cpuN1 ?? -1) > (c.memN1 ?? -1) ? ['CPU', c.cpuN1] : ['메모리', c.memN1];
    // kind·cluster·host·deviceId 는 화면이 그 자리로 데려가는 데 쓴다(추이·이동안·데이터스토어 패널, 물리 서버 화면)
    if (c.status === 'over') out.push({ level: 'bad', kind: 'n1', cluster: c.key, text: `${c.name}: 호스트 1대 장애 시 ${res} ${n1}% — 남은 호스트가 받지 못합니다${c.admission === false ? ' · 승인 제어 꺼짐' : ''}.` });
    else if (c.status === 'tight') out.push({ level: 'warn', kind: 'n1', cluster: c.key, text: `${c.name}: 호스트 1대 장애 시 ${res} ${n1}% — 빠듯합니다.` });
    else if (c.status === 'single') out.push({ level: 'warn', kind: 'single', cluster: c.key, text: `${c.name}: 일하는 호스트가 1대뿐입니다(${c.activeCount}/${c.hostCount}대).` });
    // 여유가 바닥나는 날(추정) — 이미 over 면 예측이 없다(forecast.js). 30일 안이면 경고, 그 뒤는 볼 것에 넣지 않는다(칩에만).
    if (c.forecast && c.forecast.daysToFull <= RUNWAY_WARN_DAYS) out.push({ level: 'warn', kind: 'runway', cluster: c.key, text: `${c.name}: 지금 추세면 약 ${Math.round(c.forecast.daysToFull)}일 뒤 호스트 1대 장애 시 ${c.forecast.resource === 'cpu' ? 'CPU' : '메모리'} 100% (지금 ${c.forecast.current}%, 하루 +${c.forecast.slopePerDay}%p · 추정).` });
    if (c.build?.mixed) {
      const b = c.build;
      const when = b.days === null ? '처음 수집 때부터 섞여 있음' : `마지막 빌드 변경 ${b.days}일 전`;
      out.push(b.level === 'warn'
        ? { level: 'warn', kind: 'build', cluster: c.key, text: `${c.name}: ESXi 빌드가 ${b.groups.length}종 섞여 있습니다 — 최신 ${buildLabel(b.groups[0])} ${b.groups[0].count}대, 뒤처진 호스트 ${b.behindCount}대(${b.behind.slice(0, 3).join(', ')}${b.behindCount > 3 ? ' 외' : ''}) · ${when}.` }
        : { level: 'info', kind: 'build', cluster: c.key, text: `${c.name}: ESXi 업그레이드 진행 중으로 보입니다 — ${b.behindCount}대가 아직 ${buildLabel(b.groups[0])} 이 아님 · ${when}.` });
    }
    out.push(...securityChecks(c, c.hosts, c.ntpDrift), ...bootChecks(c, c.hosts, at), ...nicChecks(c, c.hosts), ...pathChecks(c, c.hosts), ...sensorChecks(c, c.hosts), ...pgDriftChecks(c, c.netDrift, c.hosts));
    if (c.ha === false) out.push({ level: 'warn', kind: 'ha', cluster: c.key, text: `${c.name}: vSphere HA 가 꺼져 있습니다 — 호스트가 멈추면 VM 이 다른 호스트에서 다시 켜지지 않습니다.` });
    if (c.overcommit?.known && c.overcommit.high) out.push({ level: 'warn', kind: 'overcommit', cluster: c.key, text: `${c.name}: 과할당 vCPU ${c.overcommit.vcpuRatio ?? '—'}:1 · 메모리 ${c.overcommit.vramPct ?? '—'}% (참고 기준 4:1 · 100%).` });
    if (c.balance?.imbalanced) {
      const drs = c.drs === false ? ' · DRS 꺼짐' : c.drs && c.drsMode && c.drsMode !== 'fullyAutomated' ? ` · DRS ${c.drsMode === 'manual' ? '수동' : c.drsMode === 'partiallyAutomated' ? '부분 자동' : c.drsMode}` : '';
      out.push({ level: 'warn', kind: 'balance', cluster: c.key, metric: c.balance.metric, text: `${c.name}: ${balanceText(c.balance)}${drs}.` });
    }
    for (const h of c.hosts) {
      const hostRef = { host: h.name, deviceId: h.deviceId };
      if (h.maintenance && h.vmsOn) out.push({ level: 'warn', kind: 'hostMaint', ...hostRef, text: `${h.name}: 유지보수 모드인데 켜진 VM ${h.vmsOn}대가 남아 있습니다.` });
      if (h.state === 'down' || h.state === 'stale') out.push({ level: 'bad', kind: 'host', ...hostRef, text: `${h.name}: 장비 ${h.state === 'down' ? '장애' : '보고 끊김'}${h.vmsOn ? ` — 켜진 VM ${h.vmsOn}대` : ''}.` });
      if (h.hw && h.hw.tone !== 'ok') {
        out.push({ level: h.hw.tone === 'bad' ? 'bad' : 'warn', kind: 'hw', ...hostRef, text: `${h.name}: 하드웨어 ${h.hw.tone === 'bad' ? '위험' : '경고'}${h.hw.issues.length ? `(${h.hw.issues.map((x) => x.label).join('·')})` : ''}${h.vmsOn && !h.maintenance ? ` — 켜진 VM ${h.vmsOn}대, 미리 옮겨 둘지 확인하세요` : ''}.` });
      }
      const rec = memReclaimOf(h);
      if (rec) out.push({ level: 'warn', kind: 'memreclaim', ...hostRef, text: `${h.name}: ${rec.text}.` });
    }
  }
  for (const d of datastores) {
    const who = d.vmsOn ? ` — 켜진 VM ${d.vmsOn}대가 씀` : '';
    if (d.accessible === false && d.maintenance !== 'inMaintenance') out.push({ level: 'bad', kind: 'ds', ds: d.key, text: `데이터스토어 ${d.name}: 접근 불가${who}.` });
    else if (d.usedPct !== null && d.usedPct >= DEFAULT_DATASTORE_PCT) {
      const soon = d.daysToFull !== null && d.daysToFull <= 90 ? ` · 약 ${Math.max(0, Math.round(d.daysToFull))}일 뒤 가득 참(추정)` : '';
      out.push({ level: 'warn', kind: 'ds', ds: d.key, text: `데이터스토어 ${d.name}: ${d.usedPct}% 사용${soon}${who}.` });
    }
  }
  if (!sync) out.push({ level: 'info', kind: 'nosync', text: 'VM 목록을 아직 받지 못했습니다 — 엣지 0.4.0 이상이 VM 목록을 보내면 호스트마다 VM 칸이 채워집니다.' });
  else {
    const count = (flag) => rows.filter((r) => flagsOf(r, at).includes(flag)).length;
    const bad = rows.filter((r) => BAD_CONN.includes(r.conn));
    if (bad.length) out.push({ level: 'bad', kind: 'vmconn', text: `관리 연결 이상 VM ${bad.length}대(${bad.slice(0, 3).map((r) => `${r.name} ${CONN_TEXT[r.conn]}`).join(', ')}${bad.length > 3 ? ' 외' : ''}) — 구성 파일·데이터스토어를 잃었거나 등록이 깨졌습니다. vSphere Client 에서 VM 상태를 확인하세요.` });
    const parts = [['alarm', '경보'], ['snapshot', '오래된 스냅숏'], ['consolidate', '디스크 통합 필요'], ['limit', '자원 제한(limit)'], ['tools', 'Tools 꺼짐·없음'], ['offLong', '오래 꺼짐'], ['osEol', '지원 끝난 OS']].map(([f, l]) => [l, count(f)]).filter(([, n]) => n);
    if (parts.length) out.push({ level: 'info', kind: 'vmflags', text: `VM 점검: ${parts.map(([l, n]) => `${l} ${n}대`).join(' · ')}.` });
  }
  const rank = { bad: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

export const FLEET_CHECKS_MAX = 300;
/**
 * vCenter 전체에서 볼 것 — 볼 수 있는 vCenter 마다 '이 vCenter 에서 볼 것'(vcenterView 와 같은 판정) 중 문제·주의만 모은다.
 * vCenter 자체가 장애·보고 끊김이면 그 줄을 맨 앞에. 나쁜 것 먼저, 같은 수준은 vCenter 목록 순(나쁜 vCenter 먼저). 참고(info)는 수만 센다.
 * 조회 때 계산(저장 없음) — VM 수에 비례(O(VM)). 화면이 열 때 한 번 부른다(주기 호출 아님).
 * → { items:[{ vcenterId, vcenterName, corpCode, datacenterCode, level, kind?, cluster?, ds?, host?, deviceId?, text }], vcenters:[{ id, name, corpCode, datacenterCode, bad, warn }], counts:{ bad, warn, info }, total, truncated }
 */
export function fleetChecks(db, corps, at = Date.now()) {
  const list = vcenterList(db, corps, at);
  const items = [];
  const counts = { bad: 0, warn: 0, info: 0 };
  const vcenters = [];
  for (const v of list) {
    const where = { vcenterId: v.id, vcenterName: v.name, corpCode: v.corpCode, datacenterCode: v.datacenterCode };
    const mine = [];
    if (v.state === 'down' || v.state === 'stale') mine.push({ level: 'bad', kind: 'vcenter', text: `vCenter ${v.state === 'down' ? '장애' : '보고 끊김'} — 아래 값은 마지막 보고 기준입니다.` });
    for (const k of vcenterView(db, { id: v.id, corp_id: v.corpId }, at).checks) mine.push(k);
    const n = { bad: 0, warn: 0 };
    for (const k of mine) {
      counts[k.level] += 1;
      if (k.level === 'info') continue;
      n[k.level] += 1;
      items.push({ ...where, ...k });
    }
    if (n.bad || n.warn) vcenters.push({ id: v.id, name: v.name, corpCode: v.corpCode, datacenterCode: v.datacenterCode, ...n });
  }
  const rank = { bad: 0, warn: 1 };
  const sorted = items.map((k, i) => [k, i]).sort((a, b) => rank[a[0].level] - rank[b[0].level] || a[1] - b[1]).map(([k]) => k);
  return { items: sorted.slice(0, FLEET_CHECKS_MAX), vcenters, counts, total: sorted.length, truncated: sorted.length > FLEET_CHECKS_MAX };
}

// ESXi 호스트 점검표 — 호스트마다 신호 칸(장비 상태 · BMC 하드웨어 · vCenter 센서 · 업링크 · 스토리지 경로 · 보안 구성 · 재부팅 · ESXi 빌드 · 네트워크 구성).
// 판정은 vcenterView 가 이미 붙인 값 그대로(각 모듈 하나) — 여기서는 칸 하나의 색·짧은 글만 고른다. 모르는 칸은 null(정상으로 세지 않는다).
export const HOST_CELLS = Object.freeze([['state', '장비'], ['hw', 'BMC 하드웨어'], ['sensor', 'vCenter 센서'], ['nic', '업링크'], ['path', '스토리지 경로'],
  ['sec', '보안 구성'], ['boot', '재부팅'], ['build', 'ESXi 빌드'], ['net', '네트워크 구성']]);
const CELL_RANK = { bad: 4, warn: 3, info: 2, ok: 1, stale: 0 };
const more = (xs) => (xs.length > 1 ? ` +${xs.length - 1}` : '');
const LEVEL_RANK = { bad: 3, warn: 2, info: 1 };
/** 나쁜 것 먼저(같으면 원래 순서) — 칸 글자는 가장 나쁜 항목 이름 */
const worstFirst = (xs) => xs.map((x, i) => [x, i]).sort((a, b) => (LEVEL_RANK[b[0].level] || 0) - (LEVEL_RANK[a[0].level] || 0) || a[1] - b[1]).map(([x]) => x);
/** 판정 결과(tone·issues) 칸 — stale 이면 '오래됨', 문제가 없으면 정상 */
function issueCell(x, okText = '정상') {
  if (!x) return null;
  if (x.stale) return { tone: 'stale', text: '오래됨', title: '60분 넘게 새 값 없음 — 판정하지 않음' };
  if (!x.issues.length) return { tone: 'ok', text: okText, title: null };
  const xs = worstFirst(x.issues);
  const top = xs[0].level in LEVEL_RANK ? xs[0].level : 'info';
  return { tone: top, text: `${xs[0].label}${xs[0].count ? ` ${xs[0].count}` : ''}${more(xs)}`, title: xs.map((i) => i.text).join('\n') };
}
/** 순수 — vcenterView 의 호스트 한 대(+ 그 클러스터) → 칸들 */
export function hostCells(h, cluster) {
  const conn = h.connection && h.connection !== 'connected' ? h.connection : null;
  const state = h.state === 'down' ? { tone: 'bad', text: '장애', title: '장비 장애로 보고됨' }
    : h.state === 'stale' ? { tone: 'bad', text: '보고 끊김', title: '엣지 보고가 끊김' }
      : conn ? { tone: 'bad', text: conn === 'notResponding' ? '응답 없음' : conn === 'disconnected' ? '연결 끊김' : conn, title: `vCenter 연결 상태 ${conn}` }
        : h.maintenance ? { tone: 'info', text: '유지보수', title: 'vCenter 유지보수 모드' }
          : h.state === 'up' ? { tone: 'ok', text: '정상', title: null }
            : h.state && h.state !== 'unreported' ? { tone: 'info', text: '상태 모름', title: `장비 상태 ${h.state}` } : null;
  const hw = !h.hw ? null : h.hw.tone === 'ok' ? { tone: 'ok', text: '정상', title: null }
    : { tone: h.hw.tone, text: `${h.hw.tone === 'bad' ? '위험' : '경고'}${h.hw.issues.length ? ` · ${h.hw.issues.map((x) => x.label).join('·')}` : ''}`, title: 'Redfish 하드웨어' };
  const secI = worstFirst(h.sec?.issues || []);
  const sec = !h.sec ? null : !secI.length ? { tone: 'ok', text: '정상', title: null }
    : { tone: secI[0].level === 'warn' ? 'warn' : 'info', text: `${secI[0].label}${more(secI)}`, title: secI.map((i) => i.text).join('\n') };
  const boot = !h.boot ? null : h.boot.rebootRequired ? { tone: 'warn', text: '필요', title: '설치한 패치·구성이 재부팅 뒤에 적용됨' }
    : h.boot.recent ? { tone: 'info', text: '최근 재부팅', title: null } : { tone: 'ok', text: h.boot.uptimeDays !== null && h.boot.uptimeDays !== undefined ? `가동 ${h.boot.uptimeDays}일` : '정상', title: null };
  const build = !h.esxi?.build ? null : h.buildBehind ? { tone: 'warn', text: '뒤처짐', title: `ESXi ${h.esxi.version || ''} (${h.esxi.build}) — 클러스터 최신 빌드보다 뒤` }
    : { tone: 'ok', text: h.esxi.version || h.esxi.build, title: `빌드 ${h.esxi.build}` };
  const net = h.netOdd?.length ? { tone: 'warn', text: `${h.netOdd[0]}${more(h.netOdd)}`, title: '같은 클러스터 다른 호스트와 포트그룹·VLAN·분산 스위치 연결이 다름' }
    : cluster?.netDrift ? { tone: 'ok', text: '같음', title: null } : null;
  return { state, hw, sensor: issueCell(h.sensor), nic: issueCell(h.nic), path: issueCell(h.path), sec, boot, build, net };
}

/**
 * ESXi 호스트 점검표 — 볼 수 있는 vCenter 의 클러스터 호스트마다 칸들. 나쁜 칸이 있는 호스트 먼저(가장 나쁜 칸 → 문제·주의 칸 수 → 이름).
 * → { columns:[{ key, label }], rows:[{ vcenterId, vcenter, corpCode, datacenterCode, cluster, clusterKey, name, deviceId, vmsOn, worst, issues, cells }],
 *     counts:{ hosts, bad, warn, byCell:{ key:{ bad, warn, known } } } }
 * 조회 때 계산(vCenter 마다 vcenterView — fleetChecks 와 같은 비용). 화면이 열 때 한 번 부른다.
 */
export function hostMatrix(db, corps, at = Date.now()) {
  const rows = [];
  for (const v of vcenterList(db, corps, at)) {
    const view = vcenterView(db, { id: v.id, corp_id: v.corpId }, at);
    for (const c of view.clusters) {
      if (c.key === null) continue; // '클러스터 밖' 은 VM 목록의 호스트 이름뿐이라 칸을 채울 수 없다
      for (const h of c.hosts) {
        const cells = hostCells(h, c);
        const tones = Object.values(cells).filter(Boolean).map((x) => x.tone);
        const worst = tones.reduce((m, t) => (CELL_RANK[t] > CELL_RANK[m] ? t : m), 'stale');
        rows.push({ vcenterId: v.id, vcenter: v.name, corpCode: v.corpCode, datacenterCode: v.datacenterCode, cluster: c.name, clusterKey: c.key,
          name: h.name, deviceId: h.deviceId ?? null, vmsOn: h.vmsOn ?? 0, worst: tones.length ? worst : null, issues: tones.filter((t) => t === 'bad' || t === 'warn').length, cells });
      }
    }
  }
  rows.sort((a, b) => (CELL_RANK[b.worst] ?? -1) - (CELL_RANK[a.worst] ?? -1) || b.issues - a.issues || a.name.localeCompare(b.name, 'en', { numeric: true }));
  const byCell = {};
  for (const [k] of HOST_CELLS) {
    const xs = rows.map((r) => r.cells[k]).filter(Boolean);
    byCell[k] = { bad: xs.filter((x) => x.tone === 'bad').length, warn: xs.filter((x) => x.tone === 'warn').length, known: xs.length };
  }
  return { columns: HOST_CELLS.map(([key, label]) => ({ key, label })), rows,
    counts: { hosts: rows.length, bad: rows.filter((r) => r.worst === 'bad').length, warn: rows.filter((r) => r.worst === 'warn').length, byCell } };
}

// 흡기 온도 판정은 util/inlet.js 하나(정제·롤업과 공유) — 기존 import 경로를 위해 다시 내보낸다.
export { inletOf };

/** Redfish 구성 요소 → 다섯 부분의 가장 나쁜 상태(ok·warn·bad, 보고 없음 null). */
export function partsOf(data) {
  const comps = Array.isArray(data?.components) ? data.components : [];
  const out = {};
  for (const [part, kinds] of Object.entries(PARTS)) {
    let worst = -1;
    for (const c of comps) if (kinds.includes(c.kind) && c.health in HEALTH_RANK) worst = Math.max(worst, HEALTH_RANK[c.health]);
    out[part] = worst < 0 ? null : TONE[worst];
  }
  return out;
}

/**
 * 물리 서버(ESXi 호스트 · 서버 장비) — 데이터센터별. ESXi 는 소속 클러스터(같은 법인, 호스트 이름)와 유지보수 모드를 붙인다.
 * 반환 { datacenters: [{ id, code, name, corpId, corpCode, servers }], counts }
 */
export function serversView(db, corps, at = Date.now(), { datacenterId = null } = {}) {
  const empty = { datacenters: [], counts: { all: 0, esxi: 0, server: 0, hw: 0, down: 0, soon: 0 }, soonDays: SOON_DAYS };
  if (!corps.length) return empty;
  const health = healthOf(db, corps, at);
  const where = ["d.status != 'retired'", `d.type IN ('esxi_host', 'server')`, 'd.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [ids(corps)];
  if (datacenterId) { where.push('d.datacenter_id = ?'); args.push(datacenterId); }
  const rows = db.prepare(`SELECT d.id, d.corp_id, d.datacenter_id, d.type, d.name, d.vendor, d.model, d.serial, d.tags, d.eol_date, ${effectiveWarrantySql('d')} AS warranty_until,
      k.code AS corp_code, dc.code AS dc_code, dc.name AS dc_name, h.health AS hw_health, h.data AS hw_data, h.observed_at AS hw_at, m.since AS maint_since, m.seen_at AS maint_seen
      FROM devices d JOIN corporations k ON k.id = d.corp_id JOIN datacenters dc ON dc.id = d.datacenter_id
      LEFT JOIN device_hardware h ON h.device_id = d.id LEFT JOIN host_maintenance m ON m.device_id = d.id
      WHERE ${where.join(' AND ')} ORDER BY k.code, dc.code, d.type, d.name`).all(...args);
  // ESXi 호스트 → 소속 클러스터(같은 법인 · 은퇴하지 않은 vCenter)
  const clusterOf = new Map();
  for (const c of db.prepare(`SELECT c.corp_id, c.name, c.vcenter_id, v.name AS vcenter_name, c.hosts_json FROM clusters c JOIN devices v ON v.id = c.vcenter_id
      WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?))`).all(ids(corps))) {
    for (const h of JSON.parse(c.hosts_json)) clusterOf.set(`${c.corp_id}|${h.name}`, { cluster: c.name, vcenterId: c.vcenter_id, vcenter: c.vcenter_name });
  }
  const dcs = new Map();
  const counts = { ...empty.counts };
  for (const r of rows) {
    const { state, status } = health(r.corp_id, r.id, r.tags);
    let hw = null;
    let data = null;
    if (r.hw_data) {
      try { data = JSON.parse(r.hw_data); } catch { data = null; }
      if (data) {
        hw = { health: r.hw_health, parts: partsOf(data), maxTempC: data.maxTempC ?? null, inletC: inletOf(data), powerWatts: data.powerWatts ?? null, bios: data.bios ?? null, bmcFirmware: data.bmcFirmware ?? null,
          cpuCount: data.cpuCount ?? null, memoryGiB: data.memoryGiB ?? null, powerState: data.powerState ?? null, observedAt: r.hw_at, logs7d: logs7dOf(data.logs, at) };
      }
    }
    const maint = r.maint_since != null && r.maint_seen >= at - MAINT_FRESH_MS ? { since: r.maint_since, days: Math.max(0, Math.floor((at - r.maint_since) / DAY)) } : null;
    const wd = daysUntil(r.warranty_until, at); const ed = daysUntil(r.eol_date, at);
    const s = {
      id: r.id, corpId: r.corp_id, corpCode: r.corp_code, datacenterId: r.datacenter_id, name: r.name, type: r.type, vendor: r.vendor,
      // 등록부에 모델·시리얼이 비어 있으면 BMC(Redfish)가 알려 준 값을 쓴다 — modelFrom 으로 어느 쪽인지 밝힌다.
      model: r.model || (typeof data?.model === 'string' ? data.model : ''), serial: r.serial || (typeof data?.serial === 'string' ? data.serial : ''),
      modelFrom: r.model ? 'registry' : data?.model ? 'bmc' : null,
      state, cpu: status && (state === 'up' || state === 'unknown') ? status.cpu : null, memory: status && (state === 'up' || state === 'unknown') ? status.memory : null,
      role: r.type === 'esxi_host' ? { kind: 'esxi', ...(clusterOf.get(`${r.corp_id}|${r.name}`) || { cluster: null, vcenterId: null, vcenter: null }) } : { kind: 'server' },
      maint, hw, warrantyUntil: r.warranty_until || null, warrantyDays: wd, eolDate: r.eol_date || null, eolDays: ed,
    };
    s.hwIssue = !!hw && (hw.health === 'warning' || hw.health === 'critical' || Object.values(hw.parts).some((p) => p === 'warn' || p === 'bad'));
    s.soon = (wd !== null && wd <= SOON_DAYS) || (ed !== null && ed <= SOON_DAYS);
    counts.all += 1; counts[r.type === 'esxi_host' ? 'esxi' : 'server'] += 1;
    if (s.hwIssue) counts.hw += 1;
    if (state === 'down' || state === 'stale') counts.down += 1;
    if (s.soon) counts.soon += 1;
    if (!dcs.has(r.datacenter_id)) dcs.set(r.datacenter_id, { id: r.datacenter_id, code: r.dc_code, name: r.dc_name, corpId: r.corp_id, corpCode: r.corp_code, servers: [] });
    dcs.get(r.datacenter_id).servers.push(s);
  }
  return { datacenters: [...dcs.values()], counts, soonDays: SOON_DAYS };
}

/** BMC 하드웨어 기록 중 최근 7일 경고·위험 수 — 기록을 모르면(옛 엣지·알려진 로그 없음) null. */
export function logs7dOf(logs, at) {
  if (!Array.isArray(logs)) return null;
  const o = { critical: 0, warning: 0 };
  for (const l of logs) if (l && typeof l.at === 'number' && l.at >= at - 7 * DAY && (l.severity === 'critical' || l.severity === 'warning')) o[l.severity] += 1;
  return o;
}

/** 머리 요약 — 탭 수와 숫자 칸. */
export function computeSummary(db, corps, at = Date.now()) {
  if (!corps.length) return { vcenters: 0, clusters: 0, clusterIssues: 0, clusterImbalanced: 0, hosts: 0, maintHosts: 0, vms: 0, vmsOn: 0, servers: 0, esxi: 0, hwIssues: 0, services: 0, secureWarn: 0, rebootNeeded: 0, vmOsEol: 0, vmOsEolSoon: 0, vcApplianceIssues: 0, vcBackupIssues: 0, nicIssues: 0, pathIssues: 0, sensorIssues: 0, netDrift: 0, vmMemReclaim: 0, vmConnBad: 0, vmConsolidate: 0 };
  const q = (sql) => db.prepare(sql).get(ids(corps));
  const dev = q(`SELECT SUM(type = 'vcenter') AS vc, SUM(type = 'esxi_host') AS esxi, SUM(type IN ('esxi_host', 'server')) AS servers FROM devices
    WHERE status != 'retired' AND corp_id IN (SELECT value FROM json_each(?))`);
  const vm = q(`SELECT COUNT(*) AS n, SUM(m.power = 'on') AS on_n FROM vms m JOIN devices v ON v.id = m.vcenter_id
    WHERE v.status != 'retired' AND m.corp_id IN (SELECT value FROM json_each(?))`);
  const cl = q(`SELECT COUNT(*) AS n, SUM(c.status IN ('over', 'tight', 'single')) AS issues, SUM(c.host_count) AS hosts FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?))`);
  const hw = q(`SELECT COUNT(*) AS n FROM device_hardware h JOIN devices d ON d.id = h.device_id
    WHERE d.status != 'retired' AND d.type IN ('esxi_host', 'server') AND h.health IN ('warning', 'critical') AND d.corp_id IN (SELECT value FROM json_each(?))`);
  const svc = q('SELECT COUNT(*) AS n FROM services WHERE corp_id IN (SELECT value FROM json_each(?))');
  let maint = 0;
  for (const m of maintCountsByCorp(db, corps.map((c) => c.id), at, getAlerting(db)).values()) maint += m.hosts;
  const os = osEolCounts(db, corps.map((c) => c.id), at);
  const ap = applianceCounts(db, corps.map((c) => c.id), at);
  return {
    vcenters: dev.vc || 0, clusters: cl.n || 0, clusterIssues: cl.issues || 0, clusterImbalanced: imbalancedClusters(db, corps.map((c) => c.id)).length, hosts: cl.hosts || 0, maintHosts: maint,
    vms: vm.n || 0, vmsOn: vm.on_n || 0, servers: dev.servers || 0, esxi: dev.esxi || 0, hwIssues: hw.n || 0, services: svc.n || 0,
    // ESXi 보안 구성 주의 호스트(SSH·Shell 오래 켜짐·NTP) — hostSecurity.js 판정 그대로
    secureWarn: securityCounts(db, corps.map((c) => c.id), at).warn,
    // 재부팅 필요 호스트(hostBoot.js) · 지원 끝난/180일 안 끝나는 게스트 OS VM(vms/guestOs.js)
    rebootNeeded: bootCounts(db, corps.map((c) => c.id), at).rebootRequired,
    vmOsEol: os.ended, vmOsEolSoon: os.soon,
    // vCenter 어플라이언스 상태 색이 걸린 곳 · 파일 백업 주의(실패·7일 넘음) — appliance.js 판정 그대로
    vcApplianceIssues: ap.health, vcBackupIssues: ap.backup,
    // 물리 NIC 업링크가 끊겼거나(모두·이중화·일부) 속도가 다른 ESXi 호스트 — hostnet/nics.js 판정 그대로(참고 '하나뿐' 은 세지 않음)
    nicIssues: (() => { const n = nicCounts(db, corps.map((c) => c.id), at); return n.bad + n.warn; })(),
    // 스토리지 경로(멀티패스)가 끊긴 ESXi 호스트(모든 경로 끊긴 LUN·이중화/일부 끊김) — hoststor/paths.js 판정 그대로(참고 '하나뿐'·'꺼 둠' 은 세지 않음)
    pathIssues: (() => { const n = pathCounts(db, corps.map((c) => c.id), at); return n.bad + n.warn; })(),
    // vCenter 하드웨어 센서가 노랑·빨강인 ESXi 호스트(엣지 0.21.0+) — hosthw/sensors.js 판정 그대로
    sensorIssues: (() => { const n = sensorCounts(db, corps.map((c) => c.id), at); return n.bad + n.warn; })(),
    // 같은 클러스터 호스트끼리 포트그룹·VLAN·분산 스위치 연결이 달라 VM 을 옮기지 못하거나 다른 VLAN 에 붙을 수 있는 클러스터 — hostnet/portgroups.js(주의만)
    netDrift: driftCounts(db, corps.map((c) => c.id), at).warn,
    // 메모리 회수(벌룬·스왑) 중인 켜진 VM · 관리 연결 이상(고아·접근 불가) VM · 디스크 통합 필요 VM — vms.js 점검 항목 그대로(엣지 0.19.0+)
    ...(({ memReclaim, conn, consolidate }) => ({ vmMemReclaim: memReclaim, vmConnBad: conn, vmConsolidate: consolidate }))(vmSignalCounts(db, corps.map((c) => c.id), at)),
  };
}
