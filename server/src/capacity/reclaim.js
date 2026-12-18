// 줄일 수 있는 것(추정) — 운영 효율용. 조회만(저장·알림 없음).
//
//   1) 클러스터 여유 호스트: 일하는 호스트(연결됨 · 유지보수 아님) 중 몇 대를 빼도 N+1 사용률이 RECLAIM_TARGET(80%) 이하인가.
//      사용량 = 호스트마다 max(지금 사용, 지난 7일 1시간 최대 % × 용량) 의 합 — 최대가 동시에 오지 않아도 더하므로 보수적이다.
//      N+1 사용률 = 사용 합 ÷ (남는 용량 합 − 남는 호스트 중 가장 큰 것). 메모리·CPU 모두 봄(CPU 를 못 읽으면 메모리만).
//      작은 호스트부터 뺀다. 남는 호스트는 2대 이상. 메모리 용량·사용을 못 읽은 호스트가 있으면 그 클러스터는 판단하지 않는다.
//      한계: HA 예약(admission control)·DRS 규칙·라이선스·스토리지(vSAN) 는 보지 않는다 — 실제로 빼기 전에 확인할 것.
//   2) 오래 꺼진 VM: vms.js 의 offLong(30일 넘게 꺼짐 — 포탈이 본 때부터)과 같은 기준. 차지한 저장(committed) 합 · 설정 vCPU·메모리.
//   3) 오래된 스냅숏: vms.js 의 snapshot 기준(3일)과 같은 VM 수.
import { OFF_DAYS, SNAPSHOT_DAYS } from '../vms/vms.js';

export const RECLAIM_TARGET = 80;
const DAY = 86400000;
const r1 = (v) => Math.round(v * 10) / 10;
const TOP_VMS = 10;

/** 지난 7일 ESXi 호스트별 1시간 최대(%) — Map('법인id|호스트 이름' → { mem, cpu }). 클러스터 호스트와는 ESXi 장비 이름으로 맞춘다. */
export function hostPeaks(db, corpIds, at = Date.now()) {
  return new Map(db.prepare(`SELECT d.corp_id, d.name, MAX(m.mem_max) AS mem, MAX(m.cpu_max) AS cpu FROM metrics_rollup m JOIN devices d ON d.id = m.device_id
    WHERE d.type = 'esxi_host' AND d.status != 'retired' AND m.res = 3600 AND m.bucket >= ? AND d.corp_id IN (SELECT value FROM json_each(?)) GROUP BY m.device_id`)
    .all(Math.floor((at - 7 * DAY) / 1000), JSON.stringify(corpIds)).map((r) => [`${r.corp_id}|${r.name}`, r]));
}

/** 클러스터 호스트 + 7일 최대 → { name, mem, memUsed, cpu, cpuUsed, cores, peak } — 사용 = max(지금, 7일 최대 % × 용량), 둘 다 없으면 null. peak = 메모리 7일 최대를 썼는가. */
export function peakHost(h, p) {
  const memPeak = p && typeof p.mem === 'number' && h.memTotalMb > 0 ? (p.mem / 100) * h.memTotalMb : null;
  const cpuPeak = p && typeof p.cpu === 'number' && h.cpuTotal > 0 ? (p.cpu / 100) * h.cpuTotal : null;
  const mx = (a, b) => (typeof a === 'number' ? (b !== null ? Math.max(a, b) : a) : b);
  return { name: h.name, mem: h.memTotalMb, memUsed: mx(h.memUsedMb, memPeak), cpu: h.cpuTotal, cpuUsed: mx(h.cpuUsed, cpuPeak), cores: h.cores ?? null, peak: memPeak !== null };
}

/** 순수 함수 — hosts: [{ name, mem, memUsed, cpu, cpuUsed }](용량·사용, 같은 단위). → { spare: [이름], memN1Now, memN1After, cpuN1Now, cpuN1After } | null */
export function spareHosts(hosts, target = RECLAIM_TARGET) {
  if (hosts.length < 3 || hosts.some((h) => !(h.mem > 0) || typeof h.memUsed !== 'number')) return null;
  const cpuKnown = hosts.every((h) => h.cpu > 0 && typeof h.cpuUsed === 'number');
  const usedMem = hosts.reduce((a, h) => a + h.memUsed, 0);
  const usedCpu = cpuKnown ? hosts.reduce((a, h) => a + h.cpuUsed, 0) : null;
  const n1 = (left, k, used) => {
    const cap = left.reduce((a, h) => a + h[k], 0) - Math.max(...left.map((h) => h[k]));
    return cap > 0 ? (100 * used) / cap : Infinity;
  };
  const order = [...hosts].sort((a, b) => a.mem - b.mem || a.name.localeCompare(b.name));
  let left = hosts;
  const spare = [];
  for (const h of order) {
    const next = left.filter((x) => x !== h);
    if (next.length < 2) break;
    if (n1(next, 'mem', usedMem) > target || (cpuKnown && n1(next, 'cpu', usedCpu) > target)) break;
    left = next; spare.push(h.name);
  }
  return {
    spare,
    memN1Now: r1(n1(hosts, 'mem', usedMem)), memN1After: r1(n1(left, 'mem', usedMem)),
    cpuN1Now: cpuKnown ? r1(n1(hosts, 'cpu', usedCpu)) : null, cpuN1After: cpuKnown ? r1(n1(left, 'cpu', usedCpu)) : null,
  };
}

/** corps = [{ id, code }] → { target, clusters, unknownClusters, vms: { offLong, snapshots } } */
export function reclaimView(db, corps, at = Date.now()) {
  const ids = corps.map((c) => c.id);
  const code = new Map(corps.map((c) => [c.id, c.code]));
  const out = { target: RECLAIM_TARGET, offDays: OFF_DAYS, snapshotDays: SNAPSHOT_DAYS, clusters: [], unknownClusters: 0, vms: { offLong: { count: 0, committedGb: 0, vcpu: 0, memGb: 0, top: [] }, snapshots: 0 } };
  if (!ids.length) return out;
  const idsJson = JSON.stringify(ids);

  const peaks = hostPeaks(db, ids, at);
  const rows = db.prepare(`SELECT c.corp_id, c.vcenter_id, c.name, c.ha, c.hosts_json, v.name AS vcenter FROM clusters c JOIN devices v ON v.id = c.vcenter_id
    WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?)) ORDER BY c.corp_id, v.name, c.name`).all(idsJson);
  for (const c of rows) {
    let hosts = [];
    try { hosts = JSON.parse(c.hosts_json) || []; } catch { hosts = []; }
    const working = hosts.filter((h) => h && h.connection === 'connected' && !h.maintenance);
    if (working.length < 3) continue; // 2대 이하는 뺄 여지가 없다(N+1)
    const input = working.map((h) => peakHost(h, peaks.get(`${c.corp_id}|${h.name}`)));
    const peakUsed = input.filter((h) => h.peak).length;
    const r = spareHosts(input);
    if (!r) { out.unknownClusters += 1; continue; }
    if (!r.spare.length) continue;
    out.clusters.push({
      corpId: c.corp_id, corpCode: code.get(c.corp_id) || '', vcenterId: c.vcenter_id, vcenter: c.vcenter, cluster: c.name, ha: c.ha === null ? null : c.ha === 1,
      working: working.length, spare: r.spare.length, spareHosts: r.spare, memN1Now: r.memN1Now, memN1After: r.memN1After, cpuN1Now: r.cpuN1Now, cpuN1After: r.cpuN1After,
      basis: peakUsed === working.length ? 'peak7d' : peakUsed ? 'mixed' : 'now',
    });
  }
  out.clusters.sort((a, b) => b.spare - a.spare || a.memN1Now - b.memN1Now);

  const offBefore = at - OFF_DAYS * DAY;
  const live = `m.corp_id IN (SELECT value FROM json_each(?)) AND v.status != 'retired'`;
  const off = db.prepare(`SELECT COUNT(*) AS n, SUM(m.committed_gb) AS gb, SUM(m.cpu) AS cpu, SUM(m.mem_mb) AS mem FROM vms m JOIN devices v ON v.id = m.vcenter_id
    WHERE ${live} AND m.power = 'off' AND COALESCE(m.power_since, m.first_seen_at) < ?`).get(idsJson, offBefore);
  out.vms.offLong = {
    count: off.n, committedGb: Math.round(off.gb || 0), vcpu: off.cpu || 0, memGb: Math.round((off.mem || 0) / 1024),
    top: db.prepare(`SELECT m.vcenter_id, m.vm_key, m.name, m.corp_id, m.committed_gb, m.cpu, m.mem_mb, COALESCE(m.power_since, m.first_seen_at) AS since FROM vms m JOIN devices v ON v.id = m.vcenter_id
      WHERE ${live} AND m.power = 'off' AND COALESCE(m.power_since, m.first_seen_at) < ? ORDER BY COALESCE(m.committed_gb, 0) DESC, m.name LIMIT ${TOP_VMS}`).all(idsJson, offBefore)
      .map((x) => ({ vcenterId: x.vcenter_id, key: x.vm_key, name: x.name, corpCode: code.get(x.corp_id) || '', committedGb: x.committed_gb ?? null, cpu: x.cpu, memGb: x.mem_mb == null ? null : Math.round(x.mem_mb / 1024), offDays: Math.floor((at - x.since) / DAY) })),
  };
  out.vms.snapshots = db.prepare(`SELECT COUNT(*) AS n FROM vms m JOIN devices v ON v.id = m.vcenter_id WHERE ${live} AND m.snapshots > 0 AND m.oldest_snapshot_at IS NOT NULL AND m.oldest_snapshot_at < ?`)
    .get(idsJson, at - SNAPSHOT_DAYS * DAY).n;
  return out;
}
