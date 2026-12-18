// VM 한 대 깊게 — 구성 · 놓인 곳(호스트·클러스터) · 저장소 · 서비스와 같은 역할 VM · 살펴볼 것. 조회만(저장 없음).
//   경로: 컴퓨팅 › 가상화 › vCenter › 클러스터 › 호스트 › VM. 판정은 각 모듈 결과를 그대로 쓴다(서비스 소속 = services.js membership,
//   클러스터 = clusters.js, 점검 항목 = vms.js flagsOf, 호스트 상태 = compute.js healthOf).
import { vcenterClusters } from '../cluster/clusters.js';
import { MAINT_FRESH_MS } from '../hostmaint/hostmaint.js';
import { membership, roleStem, roleLabel, DS_WARN, TIERS } from '../service/services.js';
import { vmCell, healthOf, RECLAIM_HOST_PCT } from './compute.js';
import { CONN_TEXT } from '../vms/vms.js';
import { vmChanges } from '../vms/changes.js';
import { vmUsageDays } from '../vms/usage.js';
import { sizeVerdict, RS_DAYS, THRESHOLDS } from '../capacity/rightsize.js';
import { guestOsLife } from '../vms/guestOs.js';
import { networkPeers } from '../vms/networks.js';
import { dvpgMap, dvpgInfo } from '../hostnet/dvpg.js';
import { hostNicsOf, NIC_STALE_MIN } from '../hostnet/nics.js';

const DAY = 86400000;
const r1 = (v) => Math.round(v * 10) / 10;
const gbText = (mb) => (mb >= 1024 ? `${Math.round(mb / 102.4) / 10} GB` : `${mb} MB`);
const pct = (used, total) => (typeof used === 'number' && typeof total === 'number' && total > 0 ? r1((used / total) * 100) : null);
const FLAG_TEXT = { snapshot: '오래된 스냅숏이 남아 있습니다', tools: 'VMware Tools 가 꺼져 있거나 없습니다', toolsOld: 'VMware Tools 업그레이드가 필요합니다', offLong: '오래 꺼져 있습니다(포탈이 본 때부터)' };
const MAX_SIBLINGS = 50;

/** vc = { id, name, corp_id, corp_code, dc_code }. 없으면 null. */
export function vmDetail(db, vc, key, at = Date.now()) {
  const r = db.prepare('SELECT * FROM vms WHERE vcenter_id = ? AND vm_key = ?').get(vc.id, key);
  if (!r) return null;
  const osLife = guestOsLife(r.guest_os, at);
  const vm = { ...vmCell(r, at), memLimitMb: r.mem_limit_mb ?? null, cpuLimitMhz: r.cpu_limit_mhz ?? null, toolsVersion: r.tools_version, committedGb: r.committed_gb, firstSeenAt: r.first_seen_at, updatedAt: r.updated_at, osLife,
    // 디스크 통합 필요(참·거짓) · 관리 연결 상태 — 엣지 0.19.0+, 모르면 null
    consolidate: r.consolidate === 1 ? true : r.consolidate === 0 ? false : null, conn: r.conn ?? null };
  const checks = [];
  const add = (level, text) => checks.push({ level, text });

  // 놓인 곳 — 클러스터 보고의 호스트(이름으로 맞춤) + ESXi 장비 상태·하드웨어·유지보수
  const clusters = vcenterClusters(db, vc.id);
  let cluster = null; let host = null;
  for (const c of clusters) {
    const h = c.hosts.find((x) => x.name === r.host_name);
    if (h) { cluster = c; host = h; break; }
  }
  const hostDev = r.host_name ? db.prepare("SELECT id, tags FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name = ? AND status != 'retired'").get(vc.corp_id, r.host_name) : null;
  let hostOut = null;
  if (r.host_name) {
    const state = hostDev ? healthOf(db, [{ id: vc.corp_id }], at)(vc.corp_id, hostDev.id, hostDev.tags).state : null;
    const hw = hostDev ? db.prepare('SELECT health FROM device_hardware WHERE device_id = ?').get(hostDev.id)?.health ?? null : null;
    const mm = hostDev ? db.prepare('SELECT since, seen_at FROM host_maintenance WHERE device_id = ?').get(hostDev.id) : null;
    const maint = host?.maintenance === true || (mm && mm.seen_at >= at - MAINT_FRESH_MS) ? { since: mm?.since ?? null } : null;
    hostOut = {
      name: r.host_name, deviceId: hostDev?.id ?? null, state, hwHealth: hw, maint, connection: host?.connection ?? null, cores: host?.cores ?? null,
      cpuPct: host ? pct(host.cpuUsed, host.cpuTotal) : null, memPct: host ? pct(host.memUsedMb, host.memTotalMb) : null, memTotalMb: host?.memTotalMb ?? null,
    };
    if (state === 'down') add('bad', `호스트 ${r.host_name} 장애로 보고됨 — 이 VM 이 HA 로 다른 호스트에서 다시 켜졌는지는 다음 VM 목록(최대 1시간)에 보입니다.`);
    else if (state === 'stale') add('warn', `호스트 ${r.host_name} 보고 끊김.`);
    if (hw === 'critical') add('bad', `호스트 ${r.host_name} 하드웨어 위험(Redfish).`);
    else if (hw === 'warning') add('warn', `호스트 ${r.host_name} 하드웨어 경고(Redfish).`);
    if (maint && r.power === 'on') add('warn', `호스트 ${r.host_name} 가 유지보수 모드인데 이 VM 이 켜져 있습니다.`);
  }
  const clusterOut = cluster ? { key: cluster.key, name: cluster.name, ha: cluster.ha, drs: cluster.drs, drsMode: cluster.drsMode, status: cluster.status, memN1: cluster.memN1, cpuN1: cluster.cpuN1, hostCount: cluster.hostCount, activeCount: cluster.activeCount } : null;
  if (cluster && cluster.ha === false && r.power === 'on') add('warn', `클러스터 ${cluster.name} 의 HA 가 꺼져 있습니다 — 호스트가 멈추면 이 VM 이 저절로 다시 켜지지 않습니다.`);

  // 저장소 — VM 이 쓰는 데이터스토어(엣지 0.9.0 부터)
  const dsKeys = r.ds_keys ? r.ds_keys.split(' ').filter(Boolean) : null;
  const datastores = dsKeys ? db.prepare(`SELECT ds_key, name, type, capacity_gb, free_gb, used_pct, accessible FROM datastores WHERE vcenter_id = ? AND ds_key IN (SELECT value FROM json_each(?)) ORDER BY name`)
    .all(vc.id, JSON.stringify(dsKeys)).map((d) => ({ key: d.ds_key, name: d.name, type: d.type, capacityGb: d.capacity_gb, freeGb: d.free_gb, usedPct: d.used_pct, accessible: d.accessible === null ? null : d.accessible === 1 })) : null;
  for (const d of datastores || []) {
    if (d.accessible === false) add('bad', `데이터스토어 ${d.name} 접근 불가.`);
    else if (d.usedPct !== null && d.usedPct >= DS_WARN) add('warn', `데이터스토어 ${d.name} ${d.usedPct}% 사용.`);
  }

  // 네트워크(포트그룹, 엣지 0.17.0+) — 같은 vCenter 에서 같은 네트워크를 쓰는 VM 수(가상화 화면 네트워크 칸으로 이어진다)
  //   분산 포트그룹이면 스위치·VLAN·보안 정책(엣지 0.23.0+, hostnet/dvpg.js), 표준 포트그룹이면 이 VM 의 호스트에 있는 그 포트그룹의 VLAN(엣지 0.18.0+).
  const peers = networkPeers(db, vc.id, vm.nets);
  const dvpg = vm.nets?.length ? dvpgMap(db, vc.id, at) : null;
  const nicRow = vm.nets?.length && hostDev ? hostNicsOf(db, [hostDev.id]).get(hostDev.id) : null;
  const stdPgs = nicRow && at - nicRow.observedAt <= NIC_STALE_MIN * 60000 && Array.isArray(nicRow.data.portgroups) ? new Map(nicRow.data.portgroups.map((g) => [g.name, g])) : null;
  const networks = vm.nets === null ? null : vm.nets.map((n) => {
    const dv = dvpgInfo(dvpg?.get(n));
    const std = !dv && stdPgs?.get(n);
    return { name: n, vms: peers.get(n)?.vms ?? null, vmsOn: peers.get(n)?.vmsOn ?? null, dvpg: dv,
      std: std ? { vswitch: std.vswitch ?? null, vlan: typeof std.vlan === 'number' ? std.vlan : null } : null };
  });
  if (vm.nets !== null && !vm.nets.length && r.power === 'on') add('info', '켜져 있는데 붙은 네트워크가 없습니다(vNIC 이 없거나 연결되지 않음) — 일부러 떼어 둔 VM 이 아니면 확인하세요.');
  for (const x of networks || []) if (x.dvpg?.secOpen.length && r.power === 'on') add('info', `분산 포트그룹 ${x.name}: ${x.dvpg.secOpen.join('·')} 허용 — 이 VM 이 중첩 ESXi·네트워크 장비가 아니면 거부로 바꾸기를 권합니다(보안 구성 가이드).`);

  // 서비스 · 같은 역할 VM(끝 번호만 다른 VM — 같은 법인 모든 vCenter)
  const m = membership(db, [vc.corp_id]);
  const me = m.vms.find((v) => v.vcenter_id === vc.id && v.vm_key === key);
  const sid = me?.sid ?? null;
  const svc = sid !== null ? m.services.get(sid) : null;
  const stem = roleStem(r.name);
  const sibRows = m.vms.filter((v) => roleStem(v.name) === stem && !(v.vcenter_id === vc.id && v.vm_key === key));
  const siblings = sibRows.slice(0, MAX_SIBLINGS).map((v) => ({
    name: v.name, key: v.vm_key, vcenterId: v.vcenter_id, vcenter: v.vcenter_name, host: v.host_name, power: v.power,
    sameHost: !!r.host_name && v.vcenter_id === vc.id && v.host_name === r.host_name,
  }));
  const together = siblings.filter((x) => x.sameHost && x.power === 'on');
  if (r.power === 'on' && together.length) checks.push({ level: 'bad', spread: true, text: `같은 역할 VM ${together.map((x) => x.name).slice(0, 3).join(', ')}${together.length > 3 ? ` 외 ${together.length - 3}대` : ''} 가 같은 호스트 ${r.host_name} 에 켜져 있습니다 — 호스트가 멈추면 함께 멈춥니다(DRS 반선호도 규칙 권장).` });

  if (r.status === 'red') add('bad', 'vCenter 경보 빨강.');
  else if (r.status === 'yellow') add('warn', 'vCenter 경보 노랑.');
  for (const f of vm.flags) if (FLAG_TEXT[f]) add(f === 'offLong' ? 'info' : 'warn', `${FLAG_TEXT[f]}${f === 'snapshot' && vm.oldestSnapshotAt ? ` — 가장 오래된 것 ${Math.floor((at - vm.oldestSnapshotAt) / DAY)}일` : ''}.`);
  // 관리 연결 이상 · 메모리 회수 · 디스크 통합(엣지 0.19.0+) — 판정은 vms.js flagsOf, 글만 여기서
  if (vm.flags.includes('conn')) add('bad', `vCenter 관리 연결이 ‘${CONN_TEXT[r.conn]}’ 입니다 — 구성 파일·데이터스토어를 잃었거나 등록이 깨졌습니다. vSphere Client 에서 VM 을 확인하고, 필요하면 인벤토리에서 빼고 다시 등록하세요.`);
  if (vm.flags.includes('memReclaim')) {
    const parts = [vm.balloonMb ? `벌룬 ${vm.balloonMb} MB` : '', vm.swapMb ? `호스트 스왑 ${vm.swapMb} MB` : ''].filter(Boolean).join(' · ');
    const hp = hostOut?.memPct;
    const capped = vm.limit?.memMb !== null && vm.limit?.memMb !== undefined;
    const why = capped ? `메모리 제한(limit) ${gbText(vm.limit.memMb)} 이 설정 메모리 ${gbText(r.mem_mb)} 보다 낮습니다 — 호스트에 여유가 있어도 그 위는 회수됩니다. VM 설정 › 리소스에서 제한을 풀거나 올리세요`
      : hp !== null && hp !== undefined && hp < RECLAIM_HOST_PCT && r.mem_limit_mb === -1 ? `호스트 메모리 사용은 ${hp}% 이고 메모리 제한도 없습니다 — 지나간 압박에서 남은 스왑일 가능성이 큽니다`
      : hp !== null && hp !== undefined && hp < RECLAIM_HOST_PCT
      ? `호스트 메모리 사용은 ${hp}% 라 호스트 부족보다는 이 VM 의 메모리 제한(limit)이나 지나간 압박에서 남은 스왑일 수 있습니다 — VM 설정의 메모리 제한을 확인하세요`
      : `호스트 메모리가 모자란 신호입니다${hp !== null && hp !== undefined ? `(호스트 사용 ${hp}%)` : ''} — 다른 호스트로 옮기거나 호스트 메모리를 늘리세요`;
    add('warn', `호스트가 이 VM 의 메모리를 회수하고 있습니다(${parts}) — ${why}. 스왑된 메모리는 그 페이지를 다시 쓰거나 vMotion 할 때까지 남습니다.`);
  }
  // 자원 제한(엣지 0.24.0+) — 판정은 vms.js limitOf. CPU 는 호스트 코어 MHz 를 알면 vCPU 최대치에 견준다.
  if (vm.limit?.memMb !== null && vm.limit?.memMb !== undefined && !vm.flags.includes('memReclaim')) add('warn', `메모리 제한(limit) ${gbText(vm.limit.memMb)} — 설정 메모리 ${gbText(r.mem_mb)} 중 넘는 만큼은 호스트에 여유가 있어도 벌룬·스왑으로 회수됩니다. 일부러 건 것이 아니면 VM 설정 › 리소스에서 푸세요.`);
  if (vm.limit?.cpuMhz !== null && vm.limit?.cpuMhz !== undefined) {
    const coreMhz = host && host.cores > 0 && host.cpuTotal > 0 ? host.cpuTotal / host.cores : null;
    const max = coreMhz && r.cpu ? Math.round(coreMhz * r.cpu) : null;
    add('warn', `CPU 제한(limit) ${vm.limit.cpuMhz.toLocaleString('en-US')} MHz${max ? ` — vCPU ${r.cpu}개 최대(약 ${max.toLocaleString('en-US')} MHz)의 ${Math.round((vm.limit.cpuMhz / max) * 100)}%` : ''}. 넘으면 CPU 준비(ready) 대기가 늘어납니다 — 일부러 건 것이 아니면 푸세요.`);
  }
  if (vm.flags.includes('consolidate')) add('warn', '디스크 통합이 필요합니다 — 스냅숏을 지웠는데 델타 디스크가 합쳐지지 않았습니다. vSphere Client 에서 스냅숏 › 통합(Consolidate)을 실행하세요(포탈은 실행하지 않음).');
  // 게스트 OS 수명(guestOs.js — 판을 적은 이름만). 유상 연장 지원은 포탈이 알 수 없어 문구로 남긴다.
  if (osLife?.state === 'ended') add('warn', `게스트 OS ${osLife.product} 의 벤더 지원이 ${osLife.endDate}${osLife.older ? ' 이전에' : '에'} 끝났습니다 — 무상 보안 업데이트가 나오지 않습니다(유상 연장 지원 계약이 있으면 무시하세요).`);
  else if (osLife?.state === 'soon') add('info', `게스트 OS ${osLife.product} 의 벤더 지원이 ${osLife.endDate}에 끝납니다(${osLife.days}일 남음) — 옮길 계획을 세우세요.`);
  const rank = { bad: 0, warn: 1, info: 2 };
  checks.sort((a, b) => rank[a.level] - rank[b.level]);

  return {
    vm, vcenter: { id: vc.id, name: vc.name, corpId: vc.corp_id, corpCode: vc.corp_code, datacenterCode: vc.dc_code },
    host: hostOut, cluster: clusterOut, datastores, dsKnown: dsKeys !== null, networks,
    service: svc ? { id: svc.id, name: svc.name, key: svc.key, tier: svc.tier, tierText: TIERS[svc.tier] || '', pinned: !!me?.pinned } : null,
    role: { stem, label: roleLabel(stem) }, siblings, moreSiblings: Math.max(0, sibRows.length - MAX_SIBLINGS), checks,
    changes: vmChanges(db, vc.id, key, at, { limit: 30 }),
    usage: usageOf(db, vc.id, key, r, at),
  };
}

/** 사용률(최근 RS_DAYS 일, 엣지 0.10.0+) — 일별 · 크기 판단(capacity/rightsize.js 와 같은 판정) · 마지막 표본. 켜진 VM 만 판단한다. */
function usageOf(db, vcId, key, r, at) {
  const days = vmUsageDays(db, vcId, key, at, RS_DAYS);
  const verdict = r.power === 'on' ? sizeVerdict({ cpu: r.cpu, memMb: r.mem_mb }, days) : null;
  return { days, verdict, nowCpu: r.cpu_pct ?? null, nowMem: r.mem_pct ?? null, thresholds: THRESHOLDS };
}
