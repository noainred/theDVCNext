// VLAN 으로 VM 찾기 — VLAN 번호 → 그 VLAN 을 쓰는 포트그룹 → 그 포트그룹에 붙은 VM(VM 목록의 nets, 엣지 0.17.0+).
//   분산 포트그룹(엣지 0.23.0, vcenter_dvpg): VLAN 태그 하나(vlan)·사설 VLAN(pvlan) 번호가 같은 포트그룹 — vCenter 마다 이름이 다를 수 있어 (vCenter, 이름) 짝으로.
//   표준 포트그룹(엣지 0.18.0, host_nics portgroups): 호스트마다 따로 만들어 VLAN 이 다를 수 있다 — (호스트 장비, 이름) 짝으로.
//   트렁크(범위·표준 4095)에 그 번호가 든 포트그룹은 VM 이 게스트 안에서 직접 태그를 붙이는 경우라 '붙은 VM' 으로 세지 않고 수만 알린다.
//   못 받았거나 오래된 보고(분산 120분·표준 60분)는 쓰지 않는다 — 읽은 vCenter·호스트 수를 함께 돌려 '모름' 을 가린다.
import { DVPG_STALE_MIN } from '../hostnet/dvpg.js';
import { NIC_STALE_MIN } from '../hostnet/nics.js';

const MIN = 60000;
export const VLAN_MAX = 4094;
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const covers = (v, n) => v?.type === 'trunk' && v.ranges.some(([a, b]) => a <= n && n <= b);

/** scope: listVms 범위({ corpIds(null=전체), corpId, vcenterId, hostId }) → { sql, args, info: { vlan, dvpgPgs, dvpgVcs, stdPgs, stdHosts, trunks, knownVcs, knownHosts } }
 *  trunks = 그 번호가 든 분산 트렁크 포트그룹 수 + 표준 4095(모든 VLAN) 포트그룹 이름 수 — 세지 않은 쪽을 알리는 용도. */
export function vlanFilter(db, scope, vlan, at = Date.now()) {
  const corpWhere = []; const corpArgs = [];
  if (scope.corpIds !== null && scope.corpIds !== undefined) { corpWhere.push('corp_id IN (SELECT value FROM json_each(?))'); corpArgs.push(JSON.stringify(scope.corpIds)); }
  if (scope.corpId) { corpWhere.push('corp_id = ?'); corpArgs.push(scope.corpId); }
  const cw = corpWhere.length ? `AND ${corpWhere.join(' AND ')}` : '';
  const info = { vlan, dvpgPgs: 0, dvpgVcs: 0, stdPgs: 0, stdHosts: 0, trunks: 0, knownVcs: 0, knownHosts: 0 };
  const parts = []; const args = [];

  // 분산 포트그룹 — vCenter 마다 이름 묶음
  const vcArgs = [...corpArgs];
  let vcWhere = cw;
  if (scope.vcenterId) { vcWhere += ' AND device_id = ?'; vcArgs.push(scope.vcenterId); }
  for (const r of db.prepare(`SELECT device_id, data FROM vcenter_dvpg WHERE read_at >= ? ${vcWhere}`).all(at - DVPG_STALE_MIN * MIN, ...vcArgs)) {
    const list = parse(r.data);
    if (!Array.isArray(list)) continue;
    info.knownVcs += 1;
    const names = list.filter((p) => (p.vlan?.type === 'vlan' || p.vlan?.type === 'pvlan') && p.vlan.id === vlan).map((p) => p.name);
    info.trunks += list.filter((p) => covers(p.vlan, vlan)).length;
    if (!names.length) continue;
    info.dvpgPgs += names.length; info.dvpgVcs += 1;
    parts.push('(m.vcenter_id = ? AND EXISTS (SELECT 1 FROM json_each(m.nets) WHERE value IN (SELECT value FROM json_each(?))))');
    args.push(r.device_id, JSON.stringify(names));
  }

  // 표준 포트그룹 — 같은 이름 묶음의 호스트끼리 한 조건으로
  const hArgs = [...corpArgs];
  let hWhere = cw;
  if (scope.hostId) { hWhere += ' AND device_id = ?'; hArgs.push(scope.hostId); }
  const groups = new Map(); // 이름 묶음(JSON) → 호스트 장비 id
  const stdNames = new Set();
  const stdTrunks = new Set();
  for (const r of db.prepare(`SELECT device_id, data FROM host_nics WHERE observed_at >= ? ${hWhere}`).all(at - NIC_STALE_MIN * MIN, ...hArgs)) {
    const d = parse(r.data);
    if (!Array.isArray(d?.portgroups)) continue;
    info.knownHosts += 1;
    const names = [...new Set(d.portgroups.filter((g) => g.vlan === vlan).map((g) => g.name))].sort();
    for (const g of d.portgroups) if (g.vlan === 4095) stdTrunks.add(g.name);
    if (!names.length) continue;
    info.stdHosts += 1;
    for (const n of names) stdNames.add(n);
    const k = JSON.stringify(names);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r.device_id);
  }
  info.stdPgs = stdNames.size;
  info.trunks += stdTrunks.size;
  for (const [names, hosts] of groups) {
    parts.push('(m.host_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM json_each(m.nets) WHERE value IN (SELECT value FROM json_each(?))))');
    args.push(JSON.stringify(hosts), names);
  }
  return { sql: parts.length ? `(m.nets IS NOT NULL AND (${parts.join(' OR ')}))` : '0', args, info };
}
