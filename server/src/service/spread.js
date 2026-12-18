// 역할 몰림 풀기 제안 — 같은 역할의 켜진 VM 이 모두 한 호스트에 있을 때(services.js '살펴볼 것' 의 문제),
// 같은 클러스터 안 다른 호스트로 나누는 이동 안을 낸다. 조회만 한다 — vCenter 에 아무것도 보내지 않는다.
//
//   받는 호스트: 같은 클러스터 · 연결됨 · 유지보수 아님 · ESXi 장비가 장애/보고 끊김 아님.
//     메모리: (사용 + 이번 안에서 이미 보낸 VM + 이 VM 설정 메모리) ÷ 총 ≤ 90%(clusters.js TIGHT_PCT). 못 읽은 호스트는 맨 뒤 후보(‘여유 모름’).
//     CPU 는 보지 않는다(vCPU 과할당은 #101 과할당 열로 따로 본다).
//   순서: 이번 안에서 덜 받은 호스트 먼저 → 메모리 여유 큰 순. 원래 호스트에 1대를 남기고 나머지를 옮긴다(호스트가 모자라면 고르게).
//   함께 내는 것: DRS 'VM 분리' 규칙 안내(DRS 가 꺼졌거나 수동이면 그 사실), PowerCLI 초안(Move-VM · New-DrsRule -KeepTogether $false).
//     초안은 복사용 — 실행은 운영자가 확인하며 한다. 이름에 따옴표·와일드카드(* ? [ ])·제어 문자가 있으면 그 줄은 만들지 않는다
//     (Get-VM -Name 은 와일드카드를 해석해 엉뚱한 VM 을 집을 수 있다).
import { vcenterClusters, TIGHT_PCT } from '../cluster/clusters.js';
import { healthOf } from '../compute/compute.js';
import { MAINT_FRESH_MS } from '../hostmaint/hostmaint.js';

const SAFE_NAME = /^[\p{L}\p{N} _.()-]{1,80}$/u;
const BAD_STATES = new Set(['down', 'stale']);
const r1 = (v) => Math.round(v * 10) / 10;
const q = (s) => `'${s}'`;
// 주석 줄에 넣는 이름 — 줄바꿈 등 제어 문자를 지운다(주석을 벗어나 명령 줄이 되지 않게).
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').slice(0, 120);

/** 역할 이름 → 규칙 이름 조각(영문·숫자·-만, 40자) */
function ruleSlug(s) {
  let out = '';
  for (const ch of String(s).toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) out += ch;
    else if (out && !out.endsWith('-')) out += '-';
    if (out.length >= 40) break;
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out || 'role';
}

/** svc = buildServices 의 서비스 하나(roles·vms 포함). → 몰린 역할마다 안 하나. 몰린 역할이 없으면 []. */
export function spreadPlans(db, svc, at = Date.now()) {
  const byStem = new Map();
  for (const r of svc.roles) for (const v of r.vms) {
    if (v.power !== 'on') continue;
    if (!byStem.has(v.role)) byStem.set(v.role, []);
    byStem.get(v.role).push(v);
  }
  const groups = [...byStem].filter(([, on]) => on.length >= 2 && on[0].host && new Set(on.map((v) => `${v.vcenterId}|${v.host}`)).size === 1);
  if (!groups.length) return [];

  const clustersOf = new Map();
  const health = healthOf(db, [{ id: svc.corpId }], at);
  const devOf = db.prepare("SELECT id, tags FROM devices WHERE corp_id = ? AND type = 'esxi_host' AND name = ? AND status != 'retired'");
  const maintOf = db.prepare('SELECT seen_at FROM host_maintenance WHERE device_id = ?');
  const vcName = db.prepare('SELECT name FROM devices WHERE id = ?');
  const hostBlocked = (h) => {
    const d = devOf.get(svc.corpId, h.name);
    if (!d) return null;
    if (BAD_STATES.has(health(svc.corpId, d.id, d.tags).state)) return 'state';
    const mm = maintOf.get(d.id);
    return mm && mm.seen_at >= at - MAINT_FRESH_MS ? 'maint' : null;
  };

  const plans = [];
  for (const [stem, on] of groups) {
    const vcId = on[0].vcenterId;
    const from = on[0].host;
    if (!clustersOf.has(vcId)) clustersOf.set(vcId, vcenterClusters(db, vcId));
    const cluster = clustersOf.get(vcId).find((c) => c.hosts.some((h) => h.name === from)) || null;
    const vms = [...on].sort((a, b) => a.name.localeCompare(b.name));
    const plan = {
      role: stem, vcenterId: vcId, vcenter: vcName.get(vcId)?.name || '', host: from, cluster: cluster?.name ?? null,
      drs: cluster?.drs ?? null, drsMode: cluster?.drsMode ?? null, keep: vms[0].name, vms: vms.map((v) => v.name), moves: [], short: 0, notes: [], powercli: '',
    };
    if (!cluster) {
      plan.short = vms.length - 1;
      plan.notes.push('클러스터 보고에 이 호스트가 없어 받을 곳을 고를 수 없습니다(엣지 0.5.0 이상 · vCenter 보고 확인).');
      plans.push(plan);
      continue;
    }
    const cands = cluster.hosts
      .filter((h) => h.name !== from && h.connection === 'connected' && !h.maintenance && !hostBlocked(h))
      .map((h) => ({ name: h.name, deviceId: h.deviceId ?? null, total: h.memTotalMb > 0 ? h.memTotalMb : null, used: typeof h.memUsedMb === 'number' ? h.memUsedMb : null, added: 0, got: 0 }));
    const known = (c) => c.total !== null && c.used !== null;
    const fits = (c, mb) => !known(c) || ((c.used + c.added + mb) / c.total) * 100 <= TIGHT_PCT;
    const free = (c) => (known(c) ? c.total - c.used - c.added : -Infinity);
    for (const v of vms.slice(1)) {
      const mb = v.memMb || 0;
      const pick = cands.filter((c) => fits(c, mb)).sort((a, b) => a.got - b.got || free(b) - free(a) || a.name.localeCompare(b.name))[0];
      if (!pick) { plan.short += 1; continue; }
      const before = known(pick) ? r1(((pick.used + pick.added) / pick.total) * 100) : null;
      pick.added += mb; pick.got += 1;
      plan.moves.push({ vm: v.name, vmKey: v.key, to: pick.name, toDeviceId: pick.deviceId, memMb: mb, memPctBefore: before, memPctAfter: known(pick) ? r1(((pick.used + pick.added) / pick.total) * 100) : null });
    }
    if (!cands.length) plan.notes.push('같은 클러스터에 받을 수 있는 호스트가 없습니다(연결·유지보수·장애 확인) — 호스트를 늘리거나 다른 클러스터로 옮기는 것을 검토하세요.');
    else if (plan.short) plan.notes.push(`받을 호스트의 메모리가 모자라 ${plan.short}대는 옮길 곳을 정하지 못했습니다(이동 뒤 ${TIGHT_PCT}% 넘지 않게 봄).`);
    if (plan.moves.some((m) => m.memPctAfter === null)) plan.notes.push('메모리 사용량을 못 읽은 호스트가 있어 그 호스트의 여유는 확인하지 못했습니다.');
    if (cluster.drs === false) plan.notes.push('이 클러스터는 DRS 가 꺼져 있습니다 — 분리 규칙을 만들어도 저절로 옮기지 않으니 vMotion 으로 직접 옮기세요.');
    else if (cluster.drs && cluster.drsMode && cluster.drsMode !== 'fullyAutomated') plan.notes.push(`DRS 가 '${cluster.drsMode}' 라 분리 규칙은 권장만 띄웁니다 — 옮기기는 직접 하세요.`);
    plan.powercli = powercliOf(svc, plan);
    plans.push(plan);
  }
  return plans;
}

/** PowerCLI 초안 — 이름이 안전한 줄만. 아무 줄도 못 만들면 빈 문자열. */
export function powercliOf(svc, plan) {
  const safe = (s) => typeof s === 'string' && SAFE_NAME.test(s);
  const lines = [];
  const skipped = [];
  for (const m of plan.moves) {
    if (safe(m.vm) && safe(m.to)) lines.push(`Move-VM -VM (Get-VM -Name ${q(m.vm)}) -Destination (Get-VMHost -Name ${q(m.to)})`);
    else skipped.push(m.vm);
  }
  const vmsSafe = plan.vms.every(safe);
  if (plan.cluster && safe(plan.cluster) && vmsSafe && plan.vms.length >= 2) {
    lines.push(`New-DrsRule -Cluster (Get-Cluster -Name ${q(plan.cluster)}) -Name ${q(`dvc-${ruleSlug(svc.key)}-${ruleSlug(plan.role)}-separate`)} -KeepTogether $false -VM (Get-VM -Name ${plan.vms.map(q).join(', ')})`);
  } else if (plan.cluster) skipped.push('DRS 규칙');
  if (!lines.length) return '';
  const vcSafe = safe(plan.vcenter);
  return [
    `# ${clean(svc.corpCode)} ${clean(svc.name)} · 역할 ${clean(plan.role)} — ${clean(plan.host)} 에 몰린 켜진 VM ${plan.vms.length}대 나누기${plan.cluster ? ` (클러스터 ${clean(plan.cluster)})` : ''}`,
    `# 포탈이 만든 초안입니다. ${vcSafe ? `Connect-VIServer ${q(plan.vcenter)}` : '이 vCenter'} 에만 접속한 상태에서 한 줄씩 확인하며 실행하세요.`,
    ...(skipped.length ? [`# 이름에 특수 문자가 있어 뺀 것: ${skipped.length}개 — vSphere Client 에서 직접 하세요.`] : []),
    ...lines,
  ].join('\n');
}
