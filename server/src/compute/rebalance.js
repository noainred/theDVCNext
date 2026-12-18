// 클러스터 쏠림 줄이기 이동안 — 조회만 한다(vCenter 에 아무것도 보내지 않음). 판정·기준은 cluster/balance.js.
//   가장 높은 호스트 → 가장 낮은 호스트로 VM 을 하나씩(최대 MAX_MOVES) — 옮긴 뒤 차이가 가장 작아지는 VM.
//     CPU 부하 = VM 마지막 사용률 표본(엣지 0.10.0+) × vCPU × 원래 호스트 코어 MHz(cpuTotal ÷ cores). 표본 없는 VM 은 옮길 후보가 아니다.
//     메모리 부하 = VM 설정 메모리(호스트가 내어 준 양에 가깝다고 보는 보수적 값). 받는 호스트는 옮긴 뒤 메모리 ≤ 90%(TIGHT_PCT)·
//     연결됨·유지보수 아님·ESXi 장비가 장애/보고 끊김 아님. 차이가 SPREAD_PP 아래로 내려가거나 1%p 넘게 줄일 VM 이 없으면 멈춘다.
//   한계: 호스트 사용량(vCenter 보고)과 VM 표본은 같은 때가 아니고, 코어 속도가 다른 호스트로 옮기면 사용률이 달라진다.
//     DRS 어피니티 규칙·예약·라이선스는 보지 않는다. PowerCLI 는 복사용 초안.
import { vcenterClusters, TIGHT_PCT } from '../cluster/clusters.js';
import { balanceOf, SPREAD_PP, METRIC_TEXT } from '../cluster/balance.js';
import { healthOf } from './compute.js';
import { MAINT_FRESH_MS } from '../hostmaint/hostmaint.js';
import { safeName, psq, psComment } from '../util/powercli.js';

export const MAX_MOVES = 5;
const r1 = (v) => Math.round(v * 10) / 10;
const DRS_MODE = { manual: '수동', partiallyAutomated: '부분 자동', fullyAutomated: '완전 자동' };

/**
 * vc = { id, name, corp_id, corp_code } · clKey = 클러스터 key · metric = 'cpu'|'mem'|null(쏠린 쪽) → 이동안. 클러스터가 없으면 null.
 * 반환 { cluster, metric, spreadBefore, spreadAfter, hosts: [{ name, before, after, eligible }], moves, notes, powercli }
 */
export function balancePlan(db, vc, clKey, metric = null, at = Date.now()) {
  const cluster = vcenterClusters(db, vc.id).find((c) => c.key === clKey);
  if (!cluster) return null;
  const health = healthOf(db, [{ id: vc.corp_id }], at);
  const devOf = db.prepare("SELECT id, tags FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name = ? AND status != 'retired'");
  const maintOf = db.prepare('SELECT seen_at FROM host_maintenance WHERE device_id = ?');
  const hosts = cluster.hosts.map((h) => {
    const d = devOf.get(vc.corp_id, h.name);
    const st = d ? health(vc.corp_id, d.id, d.tags).state : null;
    const mm = d ? maintOf.get(d.id) : null;
    const blocked = h.connection !== 'connected' || h.maintenance === true || st === 'down' || st === 'stale' || (mm && mm.seen_at >= at - MAINT_FRESH_MS);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      name: h.name, eligible: !blocked, cores: num(h.cores), cpuTotal: num(h.cpuTotal), cpuUsed: num(h.cpuUsed), memTotal: num(h.memTotalMb), memUsed: num(h.memUsedMb),
    };
  });
  const pctOf = (h, m) => (m === 'cpu' ? (h.cpuTotal > 0 && h.cpuUsed !== null ? (h.cpuUsed / h.cpuTotal) * 100 : null) : (h.memTotal > 0 && h.memUsed !== null ? (h.memUsed / h.memTotal) * 100 : null));
  const b = balanceOf(hosts.map((h) => ({ name: h.name, connection: h.eligible ? 'connected' : 'x', maintenance: false, cpuPct: pctOf(h, 'cpu') === null ? null : r1(pctOf(h, 'cpu')), memPct: pctOf(h, 'mem') === null ? null : r1(pctOf(h, 'mem')) })));
  const m = metric === 'cpu' || metric === 'mem' ? metric : b.metric || 'cpu';
  const before = new Map(hosts.map((h) => [h.name, pctOf(h, m) === null ? null : r1(pctOf(h, m))]));
  const live = hosts.filter((h) => h.eligible && pctOf(h, m) !== null);
  const notes = [];
  const out = { cluster: { key: cluster.key, name: cluster.name, drs: cluster.drs, drsMode: cluster.drsMode }, metric: m, balance: b, spreadBefore: null, spreadAfter: null, hosts: [], moves: [], notes, powercli: '' };
  const spreadNow = () => { const v = live.map((h) => pctOf(h, m)); return v.length >= 2 ? Math.max(...v) - Math.min(...v) : null; };
  out.spreadBefore = spreadNow() === null ? null : r1(spreadNow());

  if (live.length < 2) notes.push(`${METRIC_TEXT[m]} 값을 읽은 일하는 호스트가 2대 미만이라 이동안을 만들 수 없습니다.`);
  else {
    const names = live.map((h) => h.name);
    const vms = db.prepare(`SELECT vm_key, name, cpu, mem_mb, cpu_pct, host_name FROM vms WHERE vcenter_id = ? AND power = 'on' AND host_name IN (SELECT value FROM json_each(?))`)
      .all(vc.id, JSON.stringify(names)).map((v) => {
        const h = live.find((x) => x.name === v.host_name);
        const coreMhz = h.cpuTotal > 0 && h.cores > 0 ? h.cpuTotal / h.cores : null;
        const load = m === 'cpu' ? (v.cpu_pct !== null && v.cpu > 0 && coreMhz ? (v.cpu_pct / 100) * v.cpu * coreMhz : null) : (v.mem_mb > 0 ? v.mem_mb : null);
        return { key: v.vm_key, name: v.name, host: v.host_name, memMb: v.mem_mb || 0, load };
      });
    const noSample = vms.filter((v) => v.load === null).length;
    const used = m === 'cpu' ? 'cpuUsed' : 'memUsed';
    const memFits = (h, mb) => h.memTotal === null || h.memUsed === null || ((h.memUsed + mb) / h.memTotal) * 100 <= TIGHT_PCT;
    const hot0 = [...live].sort((a, c) => pctOf(c, m) - pctOf(a, m))[0];
    const hotSampled = vms.filter((v) => v.host === hot0.name && v.load !== null).reduce((a, v) => a + v.load, 0);
    for (let i = 0; i < MAX_MOVES; i += 1) {
      const sp = spreadNow();
      if (sp < SPREAD_PP) break;
      const sorted = [...live].sort((a, c) => pctOf(c, m) - pctOf(a, m));
      const hot = sorted[0]; const cool = sorted[sorted.length - 1];
      let best = null;
      for (const v of vms) {
        if (v.host !== hot.name || v.load === null || v.moved) continue;
        if (!memFits(cool, v.memMb)) continue;
        hot[used] -= v.load; cool[used] += v.load;
        const after = spreadNow();
        hot[used] += v.load; cool[used] -= v.load;
        if (after < sp - 1 && (!best || after < best.after)) best = { v, after };
      }
      if (!best) break;
      const v = best.v;
      const fromBefore = r1(pctOf(hot, m)); const toBefore = r1(pctOf(cool, m));
      hot[used] -= v.load; cool[used] += v.load;
      if (m === 'cpu' && cool.memUsed !== null) { cool.memUsed += v.memMb; if (hot.memUsed !== null) hot.memUsed -= v.memMb; }
      v.moved = true; v.host = cool.name;
      out.moves.push({ vm: v.name, vmKey: v.key, from: hot.name, to: cool.name, load: m === 'cpu' ? Math.round(v.load) : v.memMb, unit: m === 'cpu' ? 'MHz' : 'MB',
        fromPct: [fromBefore, r1(pctOf(hot, m))], toPct: [toBefore, r1(pctOf(cool, m))] });
    }
    out.spreadAfter = r1(spreadNow());
    if (noSample) notes.push(m === 'cpu' ? `사용률 표본이 없는 켜진 VM ${noSample}대는 옮길 후보에서 뺐습니다(엣지 0.10.0 이상이 보냄).` : '');
    if (m === 'cpu' && hot0.cpuUsed > 0 && hotSampled < hot0.cpuUsed * 0.5) {
      notes.push(`${hot0.name} 의 VM 표본 합은 호스트 CPU 사용량의 ${Math.round((hotSampled / hot0.cpuUsed) * 100)}% 뿐입니다 — 표본 없는 VM 이나 호스트 자체 부하(vSAN·백업 에이전트 등)일 수 있어 VM 을 옮겨도 차이가 덜 줄 수 있습니다(추정).`);
    }
    if (out.spreadBefore < SPREAD_PP) notes.push(`${METRIC_TEXT[m]} 사용률 차이가 ${out.spreadBefore}%p 로 기준(${SPREAD_PP}%p) 아래라 옮길 것이 없습니다.`);
    else if (!out.moves.length) notes.push('옮겨서 차이가 줄어드는 VM 을 찾지 못했습니다(받는 호스트 메모리 90% 기준·표본 확인).');
    else if (out.spreadAfter >= SPREAD_PP && out.moves.length) notes.push(`${out.moves.length}대를 옮겨도 차이가 ${SPREAD_PP}%p 아래로 내려가지 않습니다(추정) — 호스트를 늘리거나 큰 VM 을 다른 클러스터로 옮기는 것을 검토하세요.`);
  }
  // DRS 안내는 쏠렸을 때만(옮길 것이 없으면 '아래 안' 도 없다)
  if (out.spreadBefore >= SPREAD_PP) {
    if (cluster.drs === false) notes.push('DRS 가 꺼져 있습니다 — 켜면(완전 자동) vCenter 가 스스로 맞춥니다. 아래는 직접 옮길 때의 안입니다.');
    else if (cluster.drs && cluster.drsMode && cluster.drsMode !== 'fullyAutomated') notes.push(`DRS 가 '${DRS_MODE[cluster.drsMode] || cluster.drsMode}' 라 권장만 띄우고 옮기지는 않습니다 — vSphere Client 의 DRS 권장을 적용하거나 아래 안을 검토하세요.`);
    else if (cluster.drs) notes.push('DRS 가 완전 자동인데도 차이가 큽니다 — 마이그레이션 임계값·VM 어피니티 규칙·예약을 먼저 확인하세요.');
  }
  out.hosts = hosts.map((h) => ({ name: h.name, eligible: h.eligible, before: before.get(h.name), after: pctOf(h, m) === null ? null : r1(pctOf(h, m)) }));
  out.notes = notes.filter(Boolean);
  out.powercli = powercli(vc, cluster, out);
  return out;
}

function powercli(vc, cluster, plan) {
  const lines = []; let skipped = 0;
  for (const mv of plan.moves) {
    if (safeName(mv.vm) && safeName(mv.to)) lines.push(`Move-VM -VM (Get-VM -Name ${psq(mv.vm)}) -Destination (Get-VMHost -Name ${psq(mv.to)})`);
    else skipped += 1;
  }
  if (!lines.length) return '';
  return [
    `# ${psComment(vc.corp_code)} ${psComment(cluster.name)} — ${METRIC_TEXT[plan.metric]} 쏠림 줄이기(추정) ${plan.spreadBefore}%p → ${plan.spreadAfter}%p`,
    `# 포탈이 만든 초안입니다. ${safeName(vc.name) ? `Connect-VIServer ${psq(vc.name)}` : '이 vCenter'} 에만 접속한 상태에서 한 줄씩 확인하며 실행하세요.`,
    ...(skipped ? [`# 이름에 특수 문자가 있어 뺀 것: ${skipped}개 — vSphere Client 에서 직접 하세요.`] : []),
    ...lines,
  ].join('\n');
}
