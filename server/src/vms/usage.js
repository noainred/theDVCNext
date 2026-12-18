// VM 사용률 — 엣지 0.10.0 이 VM 목록에 싣는 그 순간 사용률(cpuPct·memPct, 켜진 VM)을 KST 하루 단위 최대·평균으로 모은다(vm_usage_daily, 40일).
//   표본은 보통 1시간에 하나(사용률만 바뀐 것은 엣지가 다시 보낼 이유로 치지 않는다). 그래서 '하루 최대' 는 하루 24개 남짓 중 가장 높은 것이고,
//   표본 사이의 짧은 치솟음은 놓칠 수 있다 — 크기 맞추기 판단은 이 한계를 화면에 함께 적는다.
//   메모리는 vCenter 가 추정한 활성 메모리(guestMemoryUsage) 기준이라 게스트 OS 가 실제로 쓰는 양보다 낮게 나올 수 있다.
import { kstDay } from '../service/trend.js';

const DAY = 86400000;
export const USAGE_KEEP_DAYS = 40;

/** applyVms 트랜잭션 안에서 — 사용률 표본이 있는 VM 만 그날 줄에 더한다. 반환 = 더한 VM 수. */
export function recordVmUsage(db, corpId, vcenterId, items, at) {
  const day = kstDay(at);
  const up = db.prepare(`INSERT INTO vm_usage_daily (vcenter_id, vm_key, day, corp_id, cpu_n, cpu_max, cpu_sum, mem_n, mem_max, mem_sum) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (vcenter_id, vm_key, day) DO UPDATE SET corp_id = excluded.corp_id,
      cpu_n = cpu_n + excluded.cpu_n, cpu_sum = cpu_sum + excluded.cpu_sum, cpu_max = CASE WHEN excluded.cpu_max IS NULL THEN cpu_max WHEN cpu_max IS NULL OR excluded.cpu_max > cpu_max THEN excluded.cpu_max ELSE cpu_max END,
      mem_n = mem_n + excluded.mem_n, mem_sum = mem_sum + excluded.mem_sum, mem_max = CASE WHEN excluded.mem_max IS NULL THEN mem_max WHEN mem_max IS NULL OR excluded.mem_max > mem_max THEN excluded.mem_max ELSE mem_max END`);
  let n = 0;
  for (const v of items) {
    const c = v.cpuPct ?? null; const m = v.memPct ?? null;
    if (c === null && m === null) continue;
    up.run(vcenterId, v.key, day, corpId, c === null ? 0 : 1, c, c ?? 0, m === null ? 0 : 1, m, m ?? 0);
    n += 1;
  }
  return n;
}

export function pruneVmUsage(db, at = Date.now()) {
  return db.prepare('DELETE FROM vm_usage_daily WHERE day < ?').run(kstDay(at - USAGE_KEEP_DAYS * DAY)).changes;
}

/** VM 하나의 일별(오래된 날 먼저) — { day, cpuMax, cpuAvg, memMax, memAvg, samples } */
export function vmUsageDays(db, vcenterId, key, at = Date.now(), days = 30) {
  return db.prepare('SELECT * FROM vm_usage_daily WHERE vcenter_id = ? AND vm_key = ? AND day >= ? ORDER BY day').all(vcenterId, key, kstDay(at - (days - 1) * DAY)).map(dayOut);
}

const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
export const dayOut = (r) => ({
  day: r.day, cpuMax: r.cpu_n ? r1(r.cpu_max) : null, cpuAvg: r.cpu_n ? r1(r.cpu_sum / r.cpu_n) : null,
  memMax: r.mem_n ? r1(r.mem_max) : null, memAvg: r.mem_n ? r1(r.mem_sum / r.mem_n) : null, samples: Math.max(r.cpu_n, r.mem_n),
});
