// 바쁜 VM — ESXi 호스트의 CPU·준비율·메모리 이벤트에 '그 호스트에서 가장 많이 쓰는 VM' 을 붙인다(알림 본문 · 대응 가이드 사실).
//
//   값은 VM 목록의 마지막 사용률 표본(엣지 0.10.0+, 켜진 VM, 보통 1시간 안) — 이벤트가 난 그 순간의 값이 아니므로 화면·본문에 '마지막 표본' 이라고 적는다.
//   순서는 호스트에서 쓰는 절대량: CPU = 사용률 × vCPU(약 몇 vCPU 분), 메모리 = 활성 메모리 사용률 × 설정 메모리(약 몇 GB).
//   1 vCPU VM 의 95% 보다 8 vCPU VM 의 60% 가 호스트를 더 쓴다. 표본이 없으면 빈 목록(못 읽은 VM 을 '안 바쁨' 으로 세지 않음 — 목록에서 뺄 뿐).
//   VM 은 VM 목록이 그 장비로 맞춘 호스트(vms.host_id)에 놓인 것만.

export const BUSY_KINDS = Object.freeze({ 'breach:cpu': 'cpu', 'breach:ready': 'cpu', 'breach:memory': 'mem' });
export const BUSY_TOP = 3;
const r1 = (v) => Math.round(v * 10) / 10;

/** deviceId(ESXi 호스트 장비) · 이벤트 종류 → [{ vcenterId, key, name, pct, used, unit, at }] (절대량 큰 순). 해당 없는 종류는 빈 목록. */
export function busyVms(db, deviceId, kind, limit = BUSY_TOP) {
  const m = BUSY_KINDS[kind];
  if (!m) return [];
  const rows = m === 'cpu'
    ? db.prepare(`SELECT vcenter_id, vm_key, name, cpu_pct AS pct, cpu_pct * cpu / 100.0 AS used, updated_at FROM vms
        WHERE host_id = ? AND power = 'on' AND cpu_pct IS NOT NULL AND cpu > 0 ORDER BY used DESC, name LIMIT ?`).all(deviceId, limit)
    : db.prepare(`SELECT vcenter_id, vm_key, name, mem_pct AS pct, mem_pct * mem_mb / 102400.0 AS used, updated_at FROM vms
        WHERE host_id = ? AND power = 'on' AND mem_pct IS NOT NULL AND mem_mb > 0 ORDER BY used DESC, name LIMIT ?`).all(deviceId, limit);
  return rows.map((r) => ({ vcenterId: r.vcenter_id, key: r.vm_key, name: r.name, pct: r.pct, used: r1(r.used), unit: m === 'cpu' ? 'vCPU' : 'GB', at: r.updated_at }));
}

/** 알림 본문 한 줄 조각 — 'web-01 95%(약 7.6 vCPU)·db-01 60%(약 4.8 vCPU)'. 빈 목록은 ''. */
export const busyText = (list) => list.map((v) => `${v.name} ${v.pct}%(약 ${v.used} ${v.unit})`).join('·');
