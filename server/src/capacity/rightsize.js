// VM 크기 맞추기(추정) — 켜진 VM 의 최근 30일 사용률(vms/usage.js, 하루 최대·평균)로 vCPU·메모리를 줄이거나 늘릴 후보를 낸다. 조회만(저장·알림 없음).
//
//   봉우리(peak) = 기간 안 '하루 최대' 중 두 번째로 높은 값(가장 바쁜 하루 한 번은 빼고 본다 — 배치·재부팅 같은 한 번의 치솟음에 끌려가지 않게).
//   판단은 표본이 있는 날이 MIN_DAYS(7일) 이상인 VM 만. 그보다 짧으면 '표본 부족' 으로 따로 센다(못 읽은 것은 크지도 작지도 않다).
//   줄이기: CPU 봉우리 < CPU_LOW(25%) 이고 vCPU ≥ 2 → 봉우리가 CPU_TARGET(70%)이 되는 vCPU(올림, 최소 1).
//           메모리 봉우리 < MEM_LOW(20%) 이고 4GB 이상 → 봉우리가 MEM_TARGET(50%)이 되는 GB(올림, 최소 2GB).
//           메모리는 활성 메모리 기준이라 실제 사용보다 낮게 나올 수 있어 기준을 CPU 보다 보수적으로 잡는다.
//   늘리기: 하루 최대가 HIGH(90%) 이상인 날이 HIGH_DAYS(3일) 이상 → 봉우리가 UP_TARGET(70%)이 되도록(CPU·메모리 같음 — 한 번에 크게 늘리지 않는다).
//   한계: 표본은 1시간에 하나라 짧은 치솟음을 놓칠 수 있고, CPU 준비 시간(ready)·라이선스·애플리케이션 요구(최소 사양)는 보지 않는다.
//         줄이기 전에 그 VM 담당자와 확인할 것 — 포탈은 vCenter 에 아무것도 바꾸지 않는다.
import { kstDay } from '../service/trend.js';
import { vmServiceMatcher } from '../service/services.js';

export const RS_DAYS = 30;
export const MIN_DAYS = 7;
export const CPU_LOW = 25;
export const MEM_LOW = 20;
export const CPU_TARGET = 70;
export const MEM_TARGET = 50;
export const UP_TARGET = 70; // 늘릴 때 목표(CPU·메모리 같음)
export const HIGH = 90;
export const HIGH_DAYS = 3;
/** 화면이 숫자를 박지 않게 응답에 함께 싣는 기준값. */
export const THRESHOLDS = Object.freeze({ days: RS_DAYS, minDays: MIN_DAYS, cpuLow: CPU_LOW, memLow: MEM_LOW, cpuTarget: CPU_TARGET, memTarget: MEM_TARGET, high: HIGH, highDays: HIGH_DAYS, upTarget: UP_TARGET });
const DAY = 86400000;
const TOP = 50;
const r1 = (v) => (v === null ? null : Math.round(v * 10) / 10);

/** 하루 최대 목록 → 두 번째로 높은 값(하루뿐이면 그 값). 빈 목록은 null. */
export function peakOf(maxes) {
  const v = maxes.filter((x) => x !== null && x !== undefined).sort((a, b) => b - a);
  return v.length ? (v.length > 1 ? v[1] : v[0]) : null;
}

/**
 * 순수 함수 — vm: { cpu, memMb }, days: [{ cpuMax, cpuAvg, memMax, memAvg }](표본 있는 날) →
 * { judged, cpuPeak, memPeak, cpuAvg, memAvg, cpuTo, memGbTo, kind: 'over'|'under'|'ok'|'nodata', reclaimVcpu, reclaimMemGb, addVcpu, addMemGb, hotDays }
 */
export function sizeVerdict(vm, days) {
  const n = days.length;
  const cpuDays = days.filter((d) => d.cpuMax !== null);
  const memDays = days.filter((d) => d.memMax !== null);
  const out = { days: n, cpuPeak: null, memPeak: null, cpuAvg: null, memAvg: null, cpuTo: null, memGbTo: null, kind: 'nodata', reclaimVcpu: 0, reclaimMemGb: 0, addVcpu: 0, addMemGb: 0, hotDays: 0 };
  if (n < MIN_DAYS) return out;
  out.cpuPeak = peakOf(cpuDays.map((d) => d.cpuMax));
  out.memPeak = peakOf(memDays.map((d) => d.memMax));
  out.cpuAvg = cpuDays.length ? r1(cpuDays.reduce((a, d) => a + d.cpuAvg, 0) / cpuDays.length) : null;
  out.memAvg = memDays.length ? r1(memDays.reduce((a, d) => a + d.memAvg, 0) / memDays.length) : null;
  const cpuHot = cpuDays.filter((d) => d.cpuMax >= HIGH).length;
  const memHot = memDays.filter((d) => d.memMax >= HIGH).length;
  out.hotDays = Math.max(cpuHot, memHot);
  const memGb = vm.memMb ? vm.memMb / 1024 : null;
  // 늘리기가 먼저 — 모자란 VM 을 줄이라고 하지 않는다.
  if (vm.cpu > 0 && cpuDays.length >= MIN_DAYS && cpuHot >= HIGH_DAYS) {
    const to = Math.ceil((vm.cpu * out.cpuPeak) / UP_TARGET);
    if (to > vm.cpu) { out.cpuTo = to; out.addVcpu = to - vm.cpu; }
  }
  if (memGb && memDays.length >= MIN_DAYS && memHot >= HIGH_DAYS) {
    const to = Math.ceil((memGb * out.memPeak) / UP_TARGET);
    if (to > memGb) { out.memGbTo = to; out.addMemGb = Math.round((to - memGb) * 10) / 10; }
  }
  if (out.addVcpu || out.addMemGb) { out.kind = 'under'; return out; }
  if (vm.cpu >= 2 && cpuDays.length >= MIN_DAYS && out.cpuPeak < CPU_LOW) {
    const to = Math.max(1, Math.ceil((vm.cpu * out.cpuPeak) / CPU_TARGET));
    if (to < vm.cpu) { out.cpuTo = to; out.reclaimVcpu = vm.cpu - to; }
  }
  if (memGb >= 4 && memDays.length >= MIN_DAYS && out.memPeak < MEM_LOW) {
    const to = Math.max(2, Math.ceil((memGb * out.memPeak) / MEM_TARGET));
    if (to < memGb) { out.memGbTo = to; out.reclaimMemGb = Math.round((memGb - to) * 10) / 10; }
  }
  out.kind = out.reclaimVcpu || out.reclaimMemGb ? 'over' : 'ok';
  return out;
}

/**
 * corps: [{ id, code }] → { over: [...], under: [...], totals, thresholds }. 켜진 VM 만(꺼진 VM 은 '줄일 수 있는 것' 의 오래 꺼진 VM 에서 본다).
 * 줄이기는 되찾는 양(vCPU + 메모리 GB ÷ 4) 큰 순, 늘리기는 뜨거운 날 많은 순.
 */
export function rightsizeView(db, corps, at = Date.now(), { top = TOP } = {}) {
  const corpIds = corps.map((c) => c.id);
  const code = new Map(corps.map((c) => [c.id, c.code]));
  const arg = JSON.stringify(corpIds);
  const from = kstDay(at - (RS_DAYS - 1) * DAY);
  const usage = new Map();
  for (const r of db.prepare('SELECT * FROM vm_usage_daily WHERE corp_id IN (SELECT value FROM json_each(?)) AND day >= ?').all(arg, from)) {
    const k = `${r.vcenter_id}|${r.vm_key}`;
    if (!usage.has(k)) usage.set(k, []);
    usage.get(k).push({ cpuMax: r.cpu_n ? r.cpu_max : null, cpuAvg: r.cpu_n ? r.cpu_sum / r.cpu_n : null, memMax: r.mem_n ? r.mem_max : null, memAvg: r.mem_n ? r.mem_sum / r.mem_n : null });
  }
  const vms = db.prepare(`SELECT v.vcenter_id, v.vm_key, v.corp_id, v.name, v.cpu, v.mem_mb, v.host_name, d.name AS vcenter_name FROM vms v JOIN devices d ON d.id = v.vcenter_id
    WHERE v.corp_id IN (SELECT value FROM json_each(?)) AND v.power = 'on' AND d.status != 'retired'`).all(arg);
  const match = vmServiceMatcher(db, corpIds);
  const svcName = new Map(db.prepare('SELECT id, name FROM services WHERE corp_id IN (SELECT value FROM json_each(?))').all(arg).map((s) => [s.id, s.name]));
  const over = []; const under = [];
  const totals = { vmsOn: vms.length, judged: 0, noData: 0, ok: 0, over: 0, under: 0, reclaimVcpu: 0, reclaimMemGb: 0, addVcpu: 0, addMemGb: 0, vcpuOnJudged: 0, memGbOnJudged: 0 };
  for (const v of vms) {
    const x = sizeVerdict({ cpu: v.cpu, memMb: v.mem_mb }, usage.get(`${v.vcenter_id}|${v.vm_key}`) || []);
    if (x.kind === 'nodata') { totals.noData += 1; continue; }
    totals.judged += 1; totals[x.kind] += 1;
    totals.vcpuOnJudged += v.cpu || 0; totals.memGbOnJudged += (v.mem_mb || 0) / 1024;
    if (x.kind === 'ok') continue;
    const sid = match(v).sid;
    const row = {
      vcenterId: v.vcenter_id, key: v.vm_key, name: v.name, corpId: v.corp_id, corpCode: code.get(v.corp_id) || '', vcenter: v.vcenter_name, host: v.host_name,
      service: sid ? { id: sid, name: svcName.get(sid) || '' } : null, cpu: v.cpu, memGb: v.mem_mb ? Math.round(v.mem_mb / 102.4) / 10 : null, ...x,
    };
    if (x.kind === 'over') { over.push(row); totals.reclaimVcpu += x.reclaimVcpu; totals.reclaimMemGb += x.reclaimMemGb; }
    else { under.push(row); totals.addVcpu += x.addVcpu; totals.addMemGb += x.addMemGb; }
  }
  totals.reclaimMemGb = Math.round(totals.reclaimMemGb); totals.addMemGb = Math.round(totals.addMemGb); totals.memGbOnJudged = Math.round(totals.memGbOnJudged);
  over.sort((a, b) => (b.reclaimVcpu + b.reclaimMemGb / 4) - (a.reclaimVcpu + a.reclaimMemGb / 4) || a.name.localeCompare(b.name));
  under.sort((a, b) => b.hotDays - a.hotDays || (b.addVcpu + b.addMemGb / 4) - (a.addVcpu + a.addMemGb / 4) || a.name.localeCompare(b.name));
  return {
    over: over.slice(0, top), under: under.slice(0, top), totals,
    thresholds: THRESHOLDS,
  };
}
