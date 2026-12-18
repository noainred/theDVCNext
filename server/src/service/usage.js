// 서비스 자원 사용 — 지금 구성원 VM 의 최근 30일 사용률(vms/usage.js 일별, 엣지 0.10.0+)을 vCPU·메모리 크기로 가중해 합친다. 저장 없이 조회 때.
//
//   하루 CPU 평균 % = Σ(그날 VM 평균 CPU % × vCPU) ÷ Σ(그날 CPU 표본이 있는 VM 의 vCPU) — '서비스가 가진 vCPU 중 쓴 비율'. 메모리는 설정 메모리로 가중.
//   하루 최대 칸은 VM 마다의 하루 최대를 같은 식으로 더한 값이라, 모든 VM 이 같은 때 가장 바빴다고 본 상한이다(실제 동시 최대보다 높거나 같다).
//   지금 구성원 기준이라 지난 날에 다른 VM 이었던 것은 빠진다(크기 추이 service_daily 와 다름). 그날 표본 있는 VM 수를 칸마다 함께 낸다.
//   크기 맞추기: 켜진 구성원마다 capacity/rightsize.js sizeVerdict(용량 화면·VM 화면과 같은 판정).
import { kstDay } from './trend.js';
import { dayOut } from '../vms/usage.js';
import { sizeVerdict, RS_DAYS, THRESHOLDS } from '../capacity/rightsize.js';

const DAY = 86400000;
const r1 = (v) => Math.round(v * 10) / 10;
const TOP = 20;

/** svc = buildServices 의 상세 한 줄(roles[].vms[] — vcenterId·key·name·power·cpu·memMb). */
export function serviceUsage(db, svc, at = Date.now()) {
  const vms = svc.roles.flatMap((r) => r.vms);
  const on = vms.filter((v) => v.power === 'on');
  const from = kstDay(at - (RS_DAYS - 1) * DAY);
  // vCenter 마다 한 번 읽는다(구성원 키 목록을 json 으로).
  const byVm = new Map();
  const byVc = new Map();
  for (const v of vms) { if (!byVc.has(v.vcenterId)) byVc.set(v.vcenterId, []); byVc.get(v.vcenterId).push(v.key); }
  const q = db.prepare('SELECT * FROM vm_usage_daily WHERE vcenter_id = ? AND vm_key IN (SELECT value FROM json_each(?)) AND day >= ? ORDER BY day');
  for (const [vcId, keys] of byVc) {
    for (const r of q.all(vcId, JSON.stringify(keys), from)) {
      const k = `${vcId}|${r.vm_key}`;
      if (!byVm.has(k)) byVm.set(k, []);
      byVm.get(k).push(dayOut(r));
    }
  }
  // 날짜별 가중 합
  const agg = new Map();
  for (const v of vms) {
    for (const d of byVm.get(`${v.vcenterId}|${v.key}`) || []) {
      if (!agg.has(d.day)) agg.set(d.day, { cw: 0, cm: 0, cd: 0, mw: 0, mm: 0, md: 0, vms: 0 });
      const a = agg.get(d.day);
      a.vms += 1;
      if (d.cpuAvg !== null && v.cpu > 0) { a.cw += d.cpuAvg * v.cpu; a.cm += d.cpuMax * v.cpu; a.cd += v.cpu; }
      if (d.memAvg !== null && v.memMb > 0) { a.mw += d.memAvg * v.memMb; a.mm += d.memMax * v.memMb; a.md += v.memMb; }
    }
  }
  const days = [...agg.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([day, a]) => ({
    day, vms: a.vms,
    cpuAvg: a.cd ? r1(a.cw / a.cd) : null, cpuMax: a.cd ? r1(a.cm / a.cd) : null,
    memAvg: a.md ? r1(a.mw / a.md) : null, memMax: a.md ? r1(a.mm / a.md) : null,
  }));
  // 크기 맞추기(켜진 구성원)
  const over = []; const under = [];
  const totals = { vmsOn: on.length, withSamples: 0, judged: 0, noData: 0, ok: 0, over: 0, under: 0, reclaimVcpu: 0, reclaimMemGb: 0, addVcpu: 0, addMemGb: 0 };
  for (const v of on) {
    const ds = byVm.get(`${v.vcenterId}|${v.key}`) || [];
    if (ds.length) totals.withSamples += 1;
    const x = sizeVerdict({ cpu: v.cpu, memMb: v.memMb }, ds);
    if (x.kind === 'nodata') { totals.noData += 1; continue; }
    totals.judged += 1; totals[x.kind] += 1;
    if (x.kind === 'ok') continue;
    const row = {
      vcenterId: v.vcenterId, key: v.key, name: v.name, corpCode: svc.corpCode, service: null, vcenter: v.vcenter, host: v.host,
      cpu: v.cpu, memGb: v.memMb ? Math.round(v.memMb / 102.4) / 10 : null, ...x,
    };
    if (x.kind === 'over') { over.push(row); totals.reclaimVcpu += x.reclaimVcpu; totals.reclaimMemGb += x.reclaimMemGb; }
    else { under.push(row); totals.addVcpu += x.addVcpu; totals.addMemGb += x.addMemGb; }
  }
  totals.reclaimMemGb = Math.round(totals.reclaimMemGb); totals.addMemGb = Math.round(totals.addMemGb);
  over.sort((a, b) => (b.reclaimVcpu + b.reclaimMemGb / 4) - (a.reclaimVcpu + a.reclaimMemGb / 4) || a.name.localeCompare(b.name));
  under.sort((a, b) => b.hotDays - a.hotDays || a.name.localeCompare(b.name));
  return { days, totals, over: over.slice(0, TOP), under: under.slice(0, TOP), thresholds: THRESHOLDS };
}
