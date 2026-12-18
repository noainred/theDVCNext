// VM 놓을 곳(추정) — 크기(vCPU·메모리)가 정해진 새 VM 을 클러스터마다 몇 대 더 놓을 수 있는가. 조회만(저장·알림 없음).
//
//   한 대 장애 시(N+1) 용량의 PLAN_PCT(90% — 화면 '빠듯함' 경계) 안에서 센다:
//     메모리 자리 = ((용량 합 − 가장 큰 호스트) × 90% − 사용 합) ÷ 새 VM 메모리 — 새 VM 은 설정 메모리를 다 쓴다고 본다(보수적).
//     CPU 자리    = 같은 식(MHz) ÷ (vCPU 하나당 평균 사용 × 새 VM vCPU) — vCPU 하나당 평균 사용 = 호스트 사용 합 ÷ 켜진 VM vCPU 합(호스트 부하 포함이라 넉넉히 잡힘),
//                   코어 하나의 MHz 를 넘지 않게 자른다.
//     자리 = 둘 중 작은 것(0 아래는 0).
//   사용 = 호스트마다 max(지금, 지난 7일 1시간 최대) — reclaim.js 와 같은 기준(최대가 동시에 오지 않아도 더하므로 보수적).
//   일하는 호스트(연결됨 · 유지보수 아님) 2대 이상만 센다. 메모리 용량·사용을 못 읽은 호스트가 있으면 판단하지 않는다(부분 합 금지).
//   CPU 는 VM 목록이 없거나 켜진 VM 의 vCPU 를 모르면 보지 않고 그렇다고 적는다(메모리만으로 센 자리).
//   한계: HA 승인 제어 예약·DRS 규칙·데이터스토어 용량·라이선스·vCPU:코어 비율은 보지 않는다 — 실제로 놓기 전에 확인할 것.
import { vmLoad } from '../cluster/clusters.js';
import { hostPeaks, peakHost } from './reclaim.js';

export const PLAN_PCT = 90;
export const SIZE_DEFAULT = Object.freeze({ vcpu: 4, memGb: 16 });
export const MAX_ROWS = 200;
const r1 = (v) => Math.round(v * 10) / 10;

/**
 * 순수 함수 — hosts: 일하는 호스트 [{ mem(MB), memUsed, cpu(MHz), cpuUsed, cores? }] · load: { vcpu, unknownCpu } | null(VM 목록 없음) · size: { vcpu, memGb }.
 * → { slots, by: 'mem'|'cpu', memSlots, cpuSlots, mhzPerVcpu, memN1, cpuN1, cpuNote } | { slots: null, reason }
 */
export function headroomOf(hosts, load, size, planPct = PLAN_PCT) {
  if (hosts.length < 2) return { slots: null, reason: hosts.length ? 'single' : 'none' };
  if (hosts.some((h) => !(h.mem > 0) || typeof h.memUsed !== 'number')) return { slots: null, reason: 'unknown' };
  const capN1 = (k) => hosts.reduce((a, h) => a + h[k], 0) - Math.max(...hosts.map((h) => h[k]));
  const memCap = capN1('mem');
  const memUsed = hosts.reduce((a, h) => a + h.memUsed, 0);
  if (!(memCap > 0)) return { slots: null, reason: 'unknown' };
  const memSlots = Math.max(0, Math.floor((memCap * (planPct / 100) - memUsed) / (size.memGb * 1024)));
  const out = { slots: memSlots, by: 'mem', memSlots, cpuSlots: null, mhzPerVcpu: null, memN1: r1((memUsed / memCap) * 100), cpuN1: null, cpuNote: null };
  const cpuKnown = hosts.every((h) => h.cpu > 0 && typeof h.cpuUsed === 'number');
  if (!cpuKnown) { out.cpuNote = 'cpu-unknown'; return out; }
  const cpuCap = capN1('cpu');
  const cpuUsed = hosts.reduce((a, h) => a + h.cpuUsed, 0);
  out.cpuN1 = cpuCap > 0 ? r1((cpuUsed / cpuCap) * 100) : null;
  if (!load) { out.cpuNote = 'no-vms'; return out; }
  if (load.unknownCpu || !(load.vcpu > 0) || !(cpuUsed > 0) || !(cpuCap > 0)) { out.cpuNote = 'no-demand'; return out; }
  // vCPU 하나는 물리 코어 하나(그 MHz)보다 많이 쓰지 못한다 — VM 이 적은 클러스터에서 평균이 부풀지 않게 코어 MHz 로 자른다(코어를 알 때).
  const coreMhz = hosts.every((h) => h.cores > 0) ? Math.max(...hosts.map((h) => h.cpu / h.cores)) : null;
  const perVcpu = coreMhz === null ? cpuUsed / load.vcpu : Math.min(cpuUsed / load.vcpu, coreMhz);
  out.mhzPerVcpu = Math.round(perVcpu);
  out.cpuSlots = Math.max(0, Math.floor((cpuCap * (planPct / 100) - cpuUsed) / (perVcpu * size.vcpu)));
  // 먼저 막히는 것 = 자리가 적은 쪽. 같으면(둘 다 0 등) 1대 장애 시 더 찬 쪽.
  if (out.cpuSlots < memSlots || (out.cpuSlots === memSlots && out.cpuN1 !== null && out.cpuN1 > out.memN1)) { out.slots = out.cpuSlots; out.by = 'cpu'; }
  return out;
}

/** 클러스터 행들 → [{ c, working(일하는 호스트 — 7일 최대 반영), load(켜진 VM vCPU | null) }] — 크기와 무관한 준비(크기마다 headroomOf 만 다시 부른다). */
function prepare(db, rows, corpIds, at) {
  const peaks = hostPeaks(db, corpIds, at);
  const { by: loads, synced } = vmLoad(db, rows.map((r) => r.vcenter_id));
  return rows.map((c) => {
    let hosts = [];
    try { hosts = JSON.parse(c.hosts_json) || []; } catch { hosts = []; }
    const working = hosts.filter((h) => h && h.connection === 'connected' && !h.maintenance).map((h) => peakHost(h, peaks.get(`${c.corp_id}|${h.name}`)));
    // 켜진 VM 은 클러스터의 모든 호스트에서 센다(overcommitOf 와 같음)
    let load = null;
    if (synced.has(c.vcenter_id)) {
      const byHost = loads.get(c.vcenter_id) || new Map();
      load = { vcpu: 0, unknownCpu: 0 };
      for (const h of hosts) { const l = byHost.get(h?.name); if (l) { load.vcpu += l.vcpu; load.unknownCpu += l.unknownCpu; } }
    }
    return { c, hosts, working, load };
  });
}
const basisOf = (working) => (working.length && working.every((h) => h.peak) ? 'peak7d' : working.some((h) => h.peak) ? 'mixed' : 'now');
const CLUSTER_SQL = `SELECT c.corp_id, c.vcenter_id, c.cl_key, c.name, c.ha, c.drs, c.hosts_json, v.name AS vcenter, v.datacenter_id, dc.code AS dc_code
    FROM clusters c JOIN devices v ON v.id = c.vcenter_id LEFT JOIN datacenters dc ON dc.id = v.datacenter_id WHERE v.status != 'retired'`;

/**
 * corps = [{ id, code }] · size = { vcpu, memGb } · count = 놓을 대수 · datacenterId = 이 데이터센터만(선택).
 * → { size, count, planPct, rows(자리 많은 순, 판단 못 한 것은 뒤), totals, datacenters, truncated }
 */
export function headroomView(db, corps, size, { count = 1, datacenterId = null } = {}, at = Date.now()) {
  const ids = corps.map((c) => c.id);
  const code = new Map(corps.map((c) => [c.id, c.code]));
  const out = { size, count, planPct: PLAN_PCT, rows: [], totals: { clusters: 0, known: 0, fits: 0, slots: 0 }, datacenters: [], truncated: false };
  if (!ids.length) return out;
  const rows = db.prepare(`${CLUSTER_SQL} AND c.corp_id IN (SELECT value FROM json_each(?))${datacenterId ? ' AND v.datacenter_id = ?' : ''} ORDER BY c.corp_id, v.name, c.name`)
    .all(JSON.stringify(ids), ...(datacenterId ? [datacenterId] : []));
  if (!rows.length) return out;
  const dcs = new Map();
  for (const { c, working, load } of prepare(db, rows, ids, at)) {
    const hr = headroomOf(working, load, size);
    const row = {
      corpId: c.corp_id, corpCode: code.get(c.corp_id) || '', vcenterId: c.vcenter_id, vcenter: c.vcenter, datacenterId: c.datacenter_id, datacenterCode: c.dc_code || '',
      key: c.cl_key, cluster: c.name, ha: c.ha === null ? null : c.ha === 1, drs: c.drs === null ? null : c.drs === 1, working: working.length, basis: basisOf(working),
      ...hr, fits: hr.slots !== null && hr.slots >= count,
    };
    out.rows.push(row);
    out.totals.clusters += 1;
    const dk = c.datacenter_id ?? 0;
    if (!dcs.has(dk)) dcs.set(dk, { datacenterId: c.datacenter_id, label: `${row.corpCode} › ${row.datacenterCode || '?'}`, clusters: 0, known: 0, slots: 0, fits: 0 });
    const d = dcs.get(dk);
    d.clusters += 1;
    if (hr.slots === null) continue;
    out.totals.known += 1; out.totals.slots += hr.slots; d.known += 1; d.slots += hr.slots;
    if (row.fits) { out.totals.fits += 1; d.fits += 1; }
  }
  out.rows.sort((a, b) => (b.slots ?? -1) - (a.slots ?? -1) || a.corpCode.localeCompare(b.corpCode) || a.vcenter.localeCompare(b.vcenter) || a.cluster.localeCompare(b.cluster));
  out.truncated = out.rows.length > MAX_ROWS;
  out.rows = out.rows.slice(0, MAX_ROWS);
  out.datacenters = [...dcs.values()].sort((a, b) => b.slots - a.slots || a.label.localeCompare(b.label));
  return out;
}

/** 역할 VM 들의 흔한 크기 — 켜진 VM(없으면 전부) 중 가장 많은 (vCPU, 메모리 GB 올림) 쌍, 같으면 큰 것. 크기를 아는 VM 이 없으면 null. */
export function typicalSize(vms) {
  const on = vms.filter((v) => v.power === 'on');
  const pool = (on.length ? on : vms).filter((v) => v.cpu > 0 && v.memMb > 0);
  if (!pool.length) return null;
  const count = new Map();
  for (const v of pool) {
    const k = `${v.cpu}|${Math.max(1, Math.ceil(v.memMb / 1024))}`;
    count.set(k, (count.get(k) || 0) + 1);
  }
  const [best] = [...count].sort((a, b) => b[1] - a[1] || Number(b[0].split('|')[0]) - Number(a[0].split('|')[0]) || Number(b[0].split('|')[1]) - Number(a[0].split('|')[1]));
  const [vcpu, memGb] = best[0].split('|').map(Number);
  return { vcpu, memGb, same: best[1], of: pool.length };
}

/**
 * 서비스 역할별로 '같은 크기 VM 을 지금 놓인 클러스터에 몇 대 더' — svc = buildServices 의 서비스 하나(roles·vms).
 * → { planPct, roles: [{ label, vms, on, size|null, clusters: [{ vcenterId, vcenter, key, cluster, vms(그 클러스터의 역할 VM 수), slots, by, … }], slots(판단한 클러스터 합) }] }
 *   역할마다 따로 센 값이다(같은 클러스터의 자리를 역할끼리 나눠 쓴다 — 더하지 말 것).
 */
export function serviceHeadroom(db, svc, at = Date.now()) {
  const out = { planPct: PLAN_PCT, roles: [] };
  const vmRoles = svc.roles.filter((r) => r.kind === 'vm' && r.vms.length);
  if (!vmRoles.length) return out;
  const vcIds = [...new Set(vmRoles.flatMap((r) => r.vms.map((v) => v.vcenterId)))];
  const rows = db.prepare(`${CLUSTER_SQL} AND c.corp_id = ? AND c.vcenter_id IN (SELECT value FROM json_each(?)) ORDER BY v.name, c.name`).all(svc.corpId, JSON.stringify(vcIds));
  const prepared = prepare(db, rows, [svc.corpId], at);
  const clusterOfHost = new Map();
  for (const p of prepared) for (const h of p.hosts) if (h && typeof h.name === 'string') clusterOfHost.set(`${p.c.vcenter_id}|${h.name}`, p);
  for (const r of vmRoles) {
    const size = typicalSize(r.vms);
    const where = new Map();
    for (const v of r.vms) {
      const p = v.host ? clusterOfHost.get(`${v.vcenterId}|${v.host}`) : null;
      if (!p) continue;
      const k = `${p.c.vcenter_id}|${p.c.cl_key}`;
      if (!where.has(k)) where.set(k, { p, vms: 0 });
      where.get(k).vms += 1;
    }
    const clusters = [...where.values()].map(({ p, vms }) => {
      const hr = size ? headroomOf(p.working, p.load, size) : { slots: null, reason: 'size' };
      return { vcenterId: p.c.vcenter_id, vcenter: p.c.vcenter, key: p.c.cl_key, cluster: p.c.name, vms, working: p.working.length, basis: basisOf(p.working), ...hr };
    }).sort((a, b) => (b.slots ?? -1) - (a.slots ?? -1) || a.cluster.localeCompare(b.cluster));
    const known = clusters.filter((c) => c.slots !== null);
    out.roles.push({
      label: r.label, vms: r.vms.length, on: r.vms.filter((v) => v.power === 'on').length, size, clusters,
      slots: known.length ? known.reduce((a, c) => a + c.slots, 0) : null, unplaced: r.vms.length - clusters.reduce((a, c) => a + c.vms, 0),
    });
  }
  return out;
}
