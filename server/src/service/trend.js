// 서비스 크기 추이 — VM 수(전체·켜짐) · 켜진 VM vCPU·메모리 · 물리 장비 · 호스트를 KST 날짜마다 한 줄.
//   쓰기: 상태 기록과 같은 5분 판정(history.js refreshServiceStates)에서 그날 줄을 마지막 값으로 덮어쓴다(같은 tx).
//   읽기: GET /api/services/:id/trend?days=30|90|365 — 날짜순, 기록 없는 날은 빠진다(0 으로 채우지 않는다).
//   보관 400일. 크기는 구성원 판정(services.js) 결과 그대로 — 패턴을 바꾸면 그날부터 값이 달라진다(화면에 밝힌다).
const DAY = 86400000;
const KST = 9 * 3600000;
export const TREND_DAYS = Object.freeze([30, 90, 365]);
export const KEEP_DAYS = 400;

export const kstDay = (ms) => new Date(ms + KST).toISOString().slice(0, 10);

/** 부르는 쪽 트랜잭션 안에서 — services = buildServices 결과(한 법인). */
export function writeDaily(db, corpId, services, at) {
  const up = db.prepare(`INSERT INTO service_daily (service_id, day, corp_id, vms, vms_on, vcpu_on, mem_gb_on, devices, hosts, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (service_id, day) DO UPDATE SET vms = excluded.vms, vms_on = excluded.vms_on, vcpu_on = excluded.vcpu_on, mem_gb_on = excluded.mem_gb_on,
      devices = excluded.devices, hosts = excluded.hosts, updated_at = excluded.updated_at WHERE excluded.updated_at >= service_daily.updated_at`);
  const day = kstDay(at);
  for (const s of services) up.run(s.id, day, corpId, s.counts.vms, s.counts.vmsOn, s.resources.vcpuOn, s.resources.memGbOn, s.counts.devices, s.counts.hosts, at);
  return services.length;
}

/** 한 서비스 추이. → { days, from, points: [{ day, t(그날 KST 0시 ms), vms, vmsOn, vcpuOn, memGbOn, devices, hosts }], change: 첫 줄 대비 마지막 줄 } */
export function serviceTrend(db, serviceId, at = Date.now(), days = 90) {
  const from = kstDay(at - (days - 1) * DAY);
  const points = db.prepare('SELECT day, vms, vms_on, vcpu_on, mem_gb_on, devices, hosts FROM service_daily WHERE service_id = ? AND day >= ? ORDER BY day').all(serviceId, from)
    .map((r) => ({ day: r.day, t: Date.parse(`${r.day}T00:00:00+09:00`), vms: r.vms, vmsOn: r.vms_on, vcpuOn: r.vcpu_on, memGbOn: r.mem_gb_on, devices: r.devices, hosts: r.hosts }));
  const first = points[0]; const last = points[points.length - 1];
  const change = first && last && first !== last
    ? Object.fromEntries(['vms', 'vmsOn', 'vcpuOn', 'memGbOn', 'devices', 'hosts'].map((k) => [k, last[k] - first[k]]))
    : null;
  return { days, from, points, change, sinceDay: first?.day ?? null };
}

export function pruneServiceDaily(db, at = Date.now()) {
  return db.prepare('DELETE FROM service_daily WHERE day < ?').run(kstDay(at - KEEP_DAYS * DAY)).changes;
}
