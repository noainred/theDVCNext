// VM 네트워크(포트그룹) 묶음 — VM 목록의 nets(엣지 0.17.0+, vNIC 이 붙은 표준·분산 포트그룹·NSX 네트워크 이름)에서 조회 때 계산한다(새 표 없음).
//   가상화 화면 네트워크 칸 · VM 화면 '네트워크' 가 같은 계산을 쓴다.
//   모름(nets null — 옛 엣지·첫 목록 전)과 '없음'(빈 배열 — 붙은 네트워크가 없는 VM)을 가른다. 켜져 있는데 네트워크가 없는 VM 은 따로 센다(격리용일 수도 있어 문제로 보지 않는다).
import { netsOf } from './vms.js';
import { dvpgInfo } from '../hostnet/dvpg.js';

export const MAX_NETWORKS = 1000; // vCenter 하나에서 돌려줄 네트워크 수 상한(VM 많은 순)

/** rows: vms 줄(nets·power·host_name) · vlans: Map(표준 포트그룹 이름 → VLAN 집합, 호스트 구성에서) · dvpg: Map(분산 포트그룹 이름 → 엣지 0.23.0 정보) | null(모름)
 *  → { known, total, noneOn, count, dvpgKnown, list[{ name, vms, vmsOn, hosts, vlans, dvpg }] } · 아는 VM 이 하나도 없으면 null.
 *  vlans 는 표준 포트그룹 VLAN(모르면 null) · dvpg 는 분산 포트그룹이면 { dvs, vlanText, vlan, secOpen, secKnown }, 아니면 null. */
export function networkSummary(rows, vlans = new Map(), dvpg = null) {
  let known = 0;
  let noneOn = 0;
  const by = new Map();
  for (const r of rows) {
    const nets = netsOf(r.nets);
    if (nets === null) continue;
    known += 1;
    if (!nets.length) { if (r.power === 'on') noneOn += 1; continue; }
    for (const n of new Set(nets)) {
      let x = by.get(n);
      if (!x) { x = { name: n, vms: 0, vmsOn: 0, hosts: new Set() }; by.set(n, x); }
      x.vms += 1;
      if (r.power === 'on') x.vmsOn += 1;
      if (r.host_name) x.hosts.add(r.host_name);
    }
  }
  if (!known) return null;
  const list = [...by.values()].map((x) => ({ name: x.name, vms: x.vms, vmsOn: x.vmsOn, hosts: x.hosts.size, vlans: vlans.has(x.name) ? [...vlans.get(x.name)].sort((a, b) => a - b) : null, dvpg: dvpgInfo(dvpg?.get(x.name)) }))
    .sort((a, b) => b.vms - a.vms || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { known, total: rows.length, noneOn, count: list.length, dvpgKnown: dvpg !== null, list: list.slice(0, MAX_NETWORKS) };
}

/** 같은 vCenter 에서 이 네트워크들을 쓰는 VM 수 — VM 화면. names: 이름 배열 → Map(name → { vms, vmsOn }) */
export function networkPeers(db, vcenterId, names) {
  if (!names?.length) return new Map();
  const rows = db.prepare(`SELECT j.value AS name, COUNT(*) AS n, SUM(m.power = 'on') AS on_n FROM vms m, json_each(m.nets) j
      WHERE m.vcenter_id = ? AND m.nets IS NOT NULL AND j.value IN (SELECT value FROM json_each(?)) GROUP BY j.value`).all(vcenterId, JSON.stringify(names));
  return new Map(rows.map((r) => [r.name, { vms: r.n, vmsOn: r.on_n || 0 }]));
}
