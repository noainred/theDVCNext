// 클러스터 네트워크 일관성 — 같은 클러스터 ESXi 호스트끼리 표준 포트그룹·VLAN·분산 스위치 연결을 비교한다
// (엣지 0.18.0 이 NIC 와 함께 10분마다 읽는 config.network.portgroup · proxySwitch — hostnet/nics.js 가 정제해 host_nics 에 둔다).
//
// vMotion·DRS·HA 재시작은 옮겨 갈 호스트에 VM 의 네트워크가 있어야 한다. 표준 포트그룹은 호스트마다 따로 만들기 때문에
// 한 대에서 빠지거나 VLAN 이 달라지기 쉽고, 그 사실은 VM 을 옮기려 할 때(또는 HA 가 다시 켜려 할 때) 드러난다.
//   - 표준 포트그룹이 일부 호스트에만 있음 → 그 이름을 쓰는 켜진 VM 이 클러스터에 있으면 주의(없는 호스트로 옮기지 못함), 없으면 참고
//   - 같은 이름 표준 포트그룹의 VLAN 이 호스트마다 다름 → 쓰는 켜진 VM 이 있으면 주의(옮겨 가면 다른 VLAN 에 붙음), 없으면 참고
//   - 분산 스위치에 일부 호스트만 연결됨 → 주의(그 스위치 포트그룹의 VM 을 그 호스트로 옮기지 못함)
// 비교는 받은 지 NIC_STALE_MIN 안인 호스트만(포트그룹은 그중 portgroups 를 보낸 호스트만), 2대 이상일 때만. 모르는 호스트는 빼고 '몇 대 중' 을 밝힌다.
// 이벤트·알림은 만들지 않는다(구성 문제 — 볼 것·호스트 칸 배지·물리 서버 화면).
import { NIC_STALE_MIN, hostNicsOf } from './nics.js';
import { netsOf } from '../vms/vms.js';

const MIN = 60000;
export const MAX_DRIFT_LINES = 5; // 클러스터 하나에서 볼 것으로 내보내는 주의 줄 수(넘으면 한 줄로 요약)
const names = (xs, n = 3) => `${xs.slice(0, n).join(', ')}${xs.length > n ? ` 외 ${xs.length - n}대` : ''}`;
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * hosts: [{ name, row: { data, observedAt } | null }] · usage: Map(네트워크 이름 → 그 클러스터의 켜진 VM 수)
 * → null(비교할 호스트가 2대 미만) | { compared, pgCompared, items:[{ type: missing|vlan|dvs, name, level, have, lack, groups, vms, odd }], odd: Map(host → [label]) }
 */
export function pgDriftOf(hosts, usage = new Map(), at = Date.now()) {
  const fresh = hosts.filter((h) => h.row?.data && at - h.row.observedAt <= NIC_STALE_MIN * MIN);
  if (fresh.length < 2) return null;
  const items = [];
  const odd = new Map();
  const mark = (hs, label) => { for (const h of hs) { if (!odd.has(h)) odd.set(h, []); if (!odd.get(h).includes(label)) odd.get(h).push(label); } };

  // 분산 스위치 연결 — switches(kind vds) 이름
  const dvsOf = new Map(fresh.map((h) => [h.name, new Set(h.row.data.switches.filter((s) => s.kind === 'vds').map((s) => s.name))]));
  for (const d of [...new Set([...dvsOf.values()].flatMap((s) => [...s]))].sort(byName)) {
    const have = fresh.filter((h) => dvsOf.get(h.name).has(d)).map((h) => h.name);
    const lack = fresh.filter((h) => !dvsOf.get(h.name).has(d)).map((h) => h.name);
    if (!lack.length) continue;
    const oddHosts = lack.length <= have.length ? lack : [];
    mark(oddHosts, '분산 스위치 빠짐');
    items.push({ type: 'dvs', name: d, level: 'warn', have, lack, vms: null, odd: oddHosts });
  }

  // 표준 포트그룹 — portgroups 를 보낸 호스트끼리
  const pgHosts = fresh.filter((h) => Array.isArray(h.row.data.portgroups));
  if (pgHosts.length >= 2) {
    const pgOf = new Map(pgHosts.map((h) => [h.name, new Map(h.row.data.portgroups.map((g) => [g.name, g]))]));
    for (const n of [...new Set(pgHosts.flatMap((h) => [...pgOf.get(h.name).keys()]))].sort(byName)) {
      const vms = usage.get(n) || 0;
      const level = vms > 0 ? 'warn' : 'info';
      const have = pgHosts.filter((h) => pgOf.get(h.name).has(n)).map((h) => h.name);
      const lack = pgHosts.filter((h) => !pgOf.get(h.name).has(n)).map((h) => h.name);
      if (lack.length) {
        const oddHosts = lack.length < have.length ? lack : [];
        if (level === 'warn') mark(oddHosts, '포트그룹 빠짐');
        items.push({ type: 'missing', name: n, level, have, lack, vms, odd: oddHosts });
      }
      // VLAN — 아는 값끼리만 비교(모르는 VLAN 은 다름으로 치지 않는다)
      const groups = new Map();
      for (const h of have) {
        const v = pgOf.get(h).get(n).vlan;
        if (v === null || v === undefined) continue;
        if (!groups.has(v)) groups.set(v, []);
        groups.get(v).push(h);
      }
      if (groups.size > 1) {
        const gs = [...groups].map(([vlan, hs]) => ({ vlan, hosts: hs })).sort((a, b) => b.hosts.length - a.hosts.length || a.vlan - b.vlan);
        // 가장 많은 쪽이 하나뿐이면 나머지가 어긋난 호스트, 동률이면 어느 쪽인지 단정하지 않는다
        const oddHosts = gs[0].hosts.length > gs[1].hosts.length ? gs.slice(1).flatMap((g) => g.hosts) : [];
        if (level === 'warn') mark(oddHosts, 'VLAN 다름');
        items.push({ type: 'vlan', name: n, level, groups: gs, vms, odd: oddHosts });
      }
    }
  }
  const rank = { warn: 0, info: 1 };
  items.sort((a, b) => rank[a.level] - rank[b.level] || (b.vms || 0) - (a.vms || 0) || byName(a.name, b.name));
  return { compared: fresh.length, pgCompared: pgHosts.length >= 2 ? pgHosts.length : 0, items, odd };
}

/** 항목 한 줄 글 — 볼 것·물리 서버 화면이 같이 쓴다. */
export function driftText(x, total) {
  if (x.type === 'dvs') return `분산 스위치 '${x.name}' — 연결되지 않은 호스트 ${names(x.lack)} · 그 스위치 포트그룹의 VM 을 이 호스트로 옮길 수 없습니다`;
  if (x.type === 'missing') {
    const where = x.lack.length <= x.have.length ? `없음: ${names(x.lack)}` : `있음: ${names(x.have)}`;
    return `표준 포트그룹 '${x.name}' — 비교한 호스트 ${total}대 중 ${x.have.length}대에만 있음(${where})${x.vms ? ` · 쓰는 켜진 VM ${x.vms}대를 없는 호스트로 vMotion·HA 재시작할 수 없습니다` : ''}`;
  }
  return `표준 포트그룹 '${x.name}' — VLAN 이 호스트마다 다름(${x.groups.map((g) => `${g.vlan}: ${names(g.hosts, 2)}`).join(' · ')})${x.vms ? ` · 켜진 VM ${x.vms}대가 옮겨 가면 다른 VLAN 에 붙습니다` : ''}`;
}

/**
 * 클러스터 볼 것 줄(kind 'pgdrift') — 주의는 항목마다(MAX_DRIFT_LINES 까지, 넘으면 요약 한 줄), 참고는 클러스터에 한 줄.
 * 어긋난 호스트가 한 대면 host·deviceId 를 붙인다(물리 서버 화면으로).
 */
export function pgDriftChecks(cluster, drift, hosts) {
  if (!drift || !drift.items.length) return [];
  const dev = new Map(hosts.map((h) => [h.name, h.deviceId ?? null]));
  const out = [];
  const warn = drift.items.filter((x) => x.level === 'warn');
  for (const x of warn.slice(0, MAX_DRIFT_LINES)) {
    const total = x.type === 'dvs' ? drift.compared : drift.pgCompared;
    const one = x.odd.length === 1 ? { host: x.odd[0], deviceId: dev.get(x.odd[0]) ?? null } : {};
    out.push({ level: 'warn', kind: 'pgdrift', cluster: cluster.key, ...one, text: `${cluster.name}: ${driftText(x, total)}.` });
  }
  if (warn.length > MAX_DRIFT_LINES) out.push({ level: 'warn', kind: 'pgdrift', cluster: cluster.key, text: `${cluster.name}: 호스트끼리 다른 네트워크 구성 ${warn.length - MAX_DRIFT_LINES}건 더 — 물리 서버 화면의 '물리 NIC · 업링크' 에서 포트그룹을 비교하세요.` });
  const info = drift.items.filter((x) => x.level === 'info');
  if (info.length) {
    out.push({ level: 'info', kind: 'pgdrift', cluster: cluster.key,
      text: `${cluster.name}: 켜진 VM 이 쓰지 않는 표준 포트그룹 ${info.length}개가 호스트마다 다릅니다(${[...new Set(info.map((x) => `'${x.name}'`))].slice(0, 3).join(', ')}${info.length > 3 ? ' 외' : ''}) — VMkernel 용(vMotion·관리망)이면 그 호스트에서 해당 기능이 막힐 수 있습니다.` });
  }
  return out;
}

/** 클러스터 하나를 DB 에서 비교 — 물리 서버 한 대 화면. 클러스터 호스트 이름 → 같은 법인 ESXi 장비, 쓰는 켜진 VM 수는 그 호스트들의 VM nets. */
export function clusterDrift(db, corpId, vcenterId, clusterName, at = Date.now()) {
  const c = db.prepare('SELECT hosts_json FROM clusters WHERE vcenter_id = ? AND name = ?').get(vcenterId, clusterName);
  let hs = [];
  try { hs = JSON.parse(c?.hosts_json || '[]'); } catch { hs = []; }
  const hostNames = (Array.isArray(hs) ? hs : []).map((h) => h?.name).filter((n) => typeof n === 'string');
  if (hostNames.length < 2) return null;
  const devs = new Map(db.prepare("SELECT id, name FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name IN (SELECT value FROM json_each(?))")
    .all(corpId, JSON.stringify(hostNames)).map((d) => [d.name, d.id]));
  const rows = hostNicsOf(db, [...devs.values()]);
  const usage = new Map();
  for (const r of db.prepare("SELECT nets FROM vms WHERE vcenter_id = ? AND power = 'on' AND nets IS NOT NULL AND host_name IN (SELECT value FROM json_each(?))").all(vcenterId, JSON.stringify(hostNames))) {
    for (const n of netsOf(r.nets) || []) usage.set(n, (usage.get(n) || 0) + 1);
  }
  return pgDriftOf(hostNames.map((n) => ({ name: n, row: devs.has(n) ? rows.get(devs.get(n)) ?? null : null })), usage, at);
}

/** 이 호스트가 걸린 항목만 — 빠진 쪽(분산 스위치·포트그룹), 혼자만 가진 포트그룹(적은 쪽), VLAN 이 다른 포트그룹(모든 쪽). */
export function driftForHost(drift, host) {
  if (!drift) return null;
  const mine = drift.items.filter((x) => (x.type === 'vlan' ? x.groups.some((g) => g.hosts.includes(host))
    : x.lack.includes(host) || (x.type === 'missing' && x.have.includes(host) && x.have.length < x.lack.length)));
  return mine.map((x) => ({ type: x.type, name: x.name, level: x.level, vms: x.vms, text: driftText(x, x.type === 'dvs' ? drift.compared : drift.pgCompared) }));
}

/** 질문 항목 — missing: 포트그룹 일부에만 · vlan: VLAN 다름 · dvs: 분산 스위치 빠짐 · null: 전부 */
export const DRIFT_TYPES = Object.freeze({ missing: '포트그룹 일부 호스트에만', vlan: 'VLAN 다름', dvs: '분산 스위치 빠짐' });

/**
 * 법인들의 클러스터마다 비교해 항목을 펼친 목록(질문 '네트워크 구성 다른 클러스터'·'포트그룹 빠진 호스트'). 주의 먼저, 쓰는 VM 많은 순.
 * 한 번에 읽는다(클러스터 · ESXi 장비 · host_nics · 켜진 VM nets). names: 클러스터·호스트·포트그룹 이름 조각(하나라도).
 * → { rows:[{ corpId, corpCode, dc, vcenterId, vcenter, cluster, type, name, level, vms, hosts, text }], total, counts:{ warn, info }, clusters(비교한 클러스터 수) }
 */
export function driftList(db, corpIds, { type = null, datacenterIds = [], names = [], limit = 200 } = {}, at = Date.now()) {
  const empty = { rows: [], total: 0, counts: { warn: 0, info: 0 }, clusters: 0, clustersWarn: 0 };
  if (!corpIds.length) return empty;
  const ids = JSON.stringify(corpIds);
  const cls = db.prepare(`SELECT c.vcenter_id, c.name, c.hosts_json, c.corp_id, v.name AS vcenter, v.datacenter_id, d.code AS dc_code, k.code AS corp_code FROM clusters c
      JOIN devices v ON v.id = c.vcenter_id JOIN datacenters d ON d.id = v.datacenter_id JOIN corporations k ON k.id = c.corp_id
      WHERE c.corp_id IN (SELECT value FROM json_each(?)) ORDER BY k.code, v.name, c.name`).all(ids)
    .filter((c) => !datacenterIds.length || datacenterIds.includes(c.datacenter_id));
  if (!cls.length) return empty;
  const devs = new Map(db.prepare("SELECT id, name, corp_id FROM devices WHERE type = 'esxi_host' AND status != 'retired' AND corp_id IN (SELECT value FROM json_each(?))").all(ids)
    .map((d) => [`${d.corp_id}|${d.name}`, d.id]));
  const nicRows = hostNicsOf(db, [...devs.values()]);
  const use = new Map(); // vcenter|host → Map(네트워크 → 켜진 VM 수)
  for (const r of db.prepare("SELECT vcenter_id, host_name, nets FROM vms WHERE power = 'on' AND nets IS NOT NULL AND host_name IS NOT NULL AND corp_id IN (SELECT value FROM json_each(?))").all(ids)) {
    const k = `${r.vcenter_id}|${r.host_name}`;
    if (!use.has(k)) use.set(k, new Map());
    const m = use.get(k);
    for (const n of netsOf(r.nets) || []) m.set(n, (m.get(n) || 0) + 1);
  }
  const lows = names.map((x) => x.toLowerCase());
  const has = (s) => lows.some((x) => s.toLowerCase().includes(x));
  const rows = [];
  let compared = 0;
  let clustersWarn = 0;
  for (const c of cls) {
    let hs = [];
    try { hs = JSON.parse(c.hosts_json || '[]'); } catch { hs = []; }
    const hostNames = (Array.isArray(hs) ? hs : []).map((h) => h?.name).filter((n) => typeof n === 'string');
    const usage = new Map();
    for (const h of hostNames) for (const [n, k] of use.get(`${c.vcenter_id}|${h}`) || []) usage.set(n, (usage.get(n) || 0) + k);
    const d = pgDriftOf(hostNames.map((n) => {
      const id = devs.get(`${c.corp_id}|${n}`);
      return { name: n, row: id === undefined ? null : nicRows.get(id) ?? null };
    }), usage, at);
    if (!d) continue;
    compared += 1;
    if (d.items.some((x) => x.level === 'warn')) clustersWarn += 1;
    for (const x of d.items) {
      if (type && x.type !== type) continue;
      const hosts = x.type === 'vlan' ? (x.odd.length ? x.odd : x.groups.flatMap((g) => g.hosts)) : x.odd.length ? x.odd : x.lack;
      if (lows.length && !has(c.name) && !has(x.name) && !hosts.some(has)) continue;
      rows.push({ corpId: c.corp_id, corpCode: c.corp_code, dc: c.dc_code, vcenterId: c.vcenter_id, vcenter: c.vcenter, cluster: c.name, type: x.type, name: x.name, level: x.level, vms: x.vms, hosts,
        text: driftText(x, x.type === 'dvs' ? d.compared : d.pgCompared) });
    }
  }
  const rank = { warn: 0, info: 1 };
  rows.sort((a, b) => rank[a.level] - rank[b.level] || (b.vms || 0) - (a.vms || 0) || a.cluster.localeCompare(b.cluster) || a.name.localeCompare(b.name));
  return { rows: rows.slice(0, limit), total: rows.length, counts: { warn: rows.filter((x) => x.level === 'warn').length, info: rows.filter((x) => x.level === 'info').length }, clusters: compared, clustersWarn };
}

/** 요약 수 — 비교한 클러스터 수와 주의 항목이 있는 클러스터 수(컴퓨팅 요약·아침 요약·주간 리포트). */
export function driftCounts(db, corpIds, at = Date.now()) {
  const r = driftList(db, corpIds, { limit: 0 }, at);
  return { known: r.clusters, warn: r.clustersWarn };
}
