// 호스트를 빼면? — 고른 ESXi 호스트(들)가 장애나 유지보수로 빠질 때 무엇이 영향을 받는지 미리 본다(조회만, 저장 없음).
//
//   VM: 그 호스트 위 VM(마지막 VM 목록 기준) — 켜진 수·vCPU·메모리.
//   클러스터(추정): 남는 일하는 호스트(연결됨 · 유지보수 아님 · 고른 것 제외) 용량으로 지금 사용량 전체를 받는다고 보고 사용률을 낸다.
//     clusters.js 의 N+1 과 같은 기준(지금 사용량 — HA 예약 아님). 일하는 호스트 중 하나라도 값을 못 읽었으면 그 자원은 판단하지 않는다.
//     남는 호스트가 없으면 'none'. HA 가 꺼져 있으면 장애 때 VM 이 저절로 다시 켜지지 않는다는 메모를 붙인다.
//   서비스: 역할(끝 번호를 뗀 VM 이름)마다 켜진 VM 이 모두 고른 호스트 위면 '멈춤'(HA 재시작·이동 전까지), 일부면 '줄어듦'.
//     소속 판정은 services.js membership 하나(판정 복제 금지).
import { membership, roleStem, roleLabel } from '../service/services.js';
import { TIGHT_PCT } from '../cluster/clusters.js';

export const MAX_WHATIF_HOSTS = 32;
const r1 = (v) => Math.round(v * 10) / 10;

function after(active, totalKey, usedKey) {
  if (!active.all.length || active.all.some((h) => !(h[totalKey] > 0) || h[usedKey] === null || h[usedKey] === undefined)) return null;
  const used = active.all.reduce((a, h) => a + h[usedKey], 0);
  const left = active.left.reduce((a, h) => a + h[totalKey], 0);
  const total = active.all.reduce((a, h) => a + h[totalKey], 0);
  return { before: r1((used / total) * 100), after: left > 0 ? r1((used / left) * 100) : null };
}

/**
 * 클러스터 하나에서 out(호스트 이름 Set)이 빠지면 — 남는 일하는 호스트(연결됨 · 유지보수 아님)가 지금 사용량을 받는 사용률(추정).
 * '호스트를 빼면?' 과 서버 교체 계획(refresh.js)이 같이 쓴다(판정 하나). hosts = clusters.hosts_json 항목.
 * status: none(남는 호스트 없음) · unknown(두 자원 다 못 읽음) · over(100% 초과) · tight(TIGHT_PCT 초과) · ok.
 */
export function clusterAfter(hosts, out) {
  const working = hosts.filter((h) => h.connection === 'connected' && !h.maintenance);
  const active = { all: working, left: working.filter((h) => !out.has(h.name)) };
  const mem = after(active, 'memTotalMb', 'memUsedMb');
  const cpu = after(active, 'cpuTotal', 'cpuUsed');
  let status;
  if (!active.left.length) status = 'none';
  else if (!mem && !cpu) status = 'unknown';
  else {
    const worst = Math.max(mem?.after ?? 0, cpu?.after ?? 0);
    status = worst > 100 ? 'over' : worst > TIGHT_PCT ? 'tight' : 'ok';
  }
  return { working: working.length, left: active.left.length, mem, cpu, status };
}

/** vc = { id, corp_id }, hostNames = 고른 호스트 이름(대소문자 그대로). */
export function whatIf(db, vc, hostNames) {
  const want = new Set(hostNames);
  const clusters = db.prepare('SELECT name, ha, hosts_json FROM clusters WHERE vcenter_id = ? ORDER BY name').all(vc.id).map((c) => {
    let hosts = [];
    try { hosts = JSON.parse(c.hosts_json) || []; } catch { hosts = []; }
    return { name: c.name, ha: c.ha === null ? null : c.ha === 1, hosts: hosts.filter((h) => h && typeof h.name === 'string') };
  });
  const m = membership(db, [vc.corp_id]);
  const vms = m.vms.filter((v) => v.vcenter_id === vc.id);
  const known = new Set([...clusters.flatMap((c) => c.hosts.map((h) => h.name)), ...vms.map((v) => v.host_name).filter(Boolean)]);
  const hosts = [...want].filter((h) => known.has(h));
  const unknownHosts = [...want].filter((h) => !known.has(h));
  const out = new Set(hosts);

  const here = vms.filter((v) => out.has(v.host_name));
  const on = here.filter((v) => v.power === 'on');
  const vmSum = { total: here.length, on: on.length, vcpuOn: on.reduce((a, v) => a + (v.cpu || 0), 0), memGbOn: Math.round(on.reduce((a, v) => a + (v.mem_mb || 0), 0) / 1024) };

  const clusterRows = [];
  for (const c of clusters) {
    const mine = c.hosts.filter((h) => out.has(h.name));
    if (!mine.length) continue;
    const { left, mem, cpu, status } = clusterAfter(c.hosts, out);
    clusterRows.push({ name: c.name, ha: c.ha, out: mine.length, hosts: c.hosts.length, left, mem, cpu, status });
  }

  // 서비스 역할 — 켜진 VM 기준
  const svcName = new Map([...m.services.values()].map((s) => [s.id, s]));
  const roles = new Map(); // `${sid}|${stem}` → { sid, stem, on, here }
  for (const v of vms) {
    if (v.sid === null || v.power !== 'on') continue;
    const stem = roleStem(v.name);
    const k = `${v.sid}|${stem}`;
    if (!roles.has(k)) roles.set(k, { sid: v.sid, stem, on: 0, here: 0, names: [] });
    const r = roles.get(k);
    r.on += 1;
    if (out.has(v.host_name)) { r.here += 1; if (r.names.length < 4) r.names.push(v.name); }
  }
  const bySvc = new Map();
  for (const r of roles.values()) {
    if (!r.here) continue;
    if (!bySvc.has(r.sid)) bySvc.set(r.sid, []);
    bySvc.get(r.sid).push({ label: roleLabel(r.stem), stem: r.stem, on: r.on, here: r.here, status: r.here === r.on ? 'stop' : 'reduced', sample: r.names });
  }
  const services = [...bySvc].map(([sid, list]) => {
    const s = svcName.get(sid);
    list.sort((a, b) => (a.status === b.status ? a.label.localeCompare(b.label) : a.status === 'stop' ? -1 : 1));
    return { id: sid, name: s?.name || '', key: s?.key || '', tier: s?.tier ?? 2, status: list.some((x) => x.status === 'stop') ? 'stop' : 'reduced', roles: list };
  }).sort((a, b) => (a.status === b.status ? a.tier - b.tier || a.name.localeCompare(b.name) : a.status === 'stop' ? -1 : 1));
  const loose = on.filter((v) => v.sid === null).length;

  const notes = [];
  for (const c of clusterRows) {
    if (c.status === 'none') notes.push(`${c.name}: 남는 일하는 호스트가 없습니다 — 켜진 VM 을 옮길 곳이 없습니다.`);
    else if (c.status === 'over') notes.push(`${c.name}: 남는 호스트로는 지금 사용량을 다 받지 못합니다(추정 ${Math.max(c.mem?.after ?? 0, c.cpu?.after ?? 0)}%).`);
    if (c.ha === false) notes.push(`${c.name}: HA 가 꺼져 있어 장애 때 VM 이 저절로 다시 켜지지 않습니다(유지보수라면 DRS·수동 이동).`);
  }
  return { hosts, unknownHosts, vms: vmSum, clusters: clusterRows, services, looseOn: loose, notes, vmSyncAt: db.prepare('SELECT reported_at FROM vm_sync WHERE vcenter_id = ?').get(vc.id)?.reported_at ?? null };
}
