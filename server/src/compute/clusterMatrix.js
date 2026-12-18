// 클러스터 점검표 — 볼 수 있는 vCenter 의 클러스터마다 신호 칸(호스트 · N+1 여유 · HA · 쏠림 · 과할당 · ESXi 빌드 · 네트워크 구성 · 호스트 점검).
// 판정은 vcenterView 가 이미 붙인 값 그대로(clusters.js N+1·과할당 · balance.js · builds.js · portgroups.js · compute.js hostCells) —
// 여기서는 칸 하나의 색·짧은 글만 고른다. 모르는 칸은 null(정상으로 세지 않는다). 조회 때 계산(저장 없음) — hostMatrix·fleetChecks 와 같은 비용.
// compute.js 밖에 둔다(그 파일이 이미 크고, 이 모듈은 compute.js 를 읽기만 한다 — 순환 없음).
import { vcenterList, vcenterView, hostCells, RUNWAY_WARN_DAYS } from './compute.js';
import { VCPU_RATIO_WARN, VRAM_PCT_WARN, TIGHT_PCT } from '../cluster/clusters.js';
import { balanceText, METRIC_TEXT, SPREAD_PP, HOT_PCT } from '../cluster/balance.js';
import { buildLabel } from '../cluster/builds.js';
import { pgDriftChecks } from '../hostnet/portgroups.js';

export const CLUSTER_CELLS = Object.freeze([['hosts', '호스트'], ['n1', 'N+1 여유'], ['ha', 'HA'], ['balance', '쏠림'], ['oc', '과할당'],
  ['build', 'ESXi 빌드'], ['net', '네트워크 구성'], ['checks', '호스트 점검']]);
// 호스트 점검 칸이 모으는 호스트 칸 — 장비 상태는 '호스트' 칸, 빌드·네트워크는 클러스터 칸이 따로 본다.
const HOST_SIGNALS = Object.freeze([['hw', 'BMC 하드웨어'], ['sensor', 'vCenter 센서'], ['nic', '업링크'], ['path', '스토리지 경로'], ['sec', '보안 구성'], ['boot', '재부팅']]);
const CELL_RANK = { bad: 4, warn: 3, info: 2, ok: 1, stale: 0 };
const TITLE_LINES = 12;
const lines = (xs) => (xs.length > TITLE_LINES ? [...xs.slice(0, TITLE_LINES), `… ${xs.length - TITLE_LINES}줄 더`] : xs).join('\n');

/** 호스트 칸 — 장비 장애·보고 끊김·vCenter 연결 끊김은 문제, 유지보수는 참고. ESXi 장비를 못 맞춘 호스트는 vCenter 연결 상태만으로 본다. */
function hostsCell(c, perHost) {
  const bad = []; const maint = []; let known = 0;
  for (const { h, cells } of perHost) {
    const s = cells.state;
    if (s) {
      known += 1;
      if (s.tone === 'bad') bad.push(`${h.name}: ${s.text}`);
      else if (h.maintenance) maint.push(h.name);
    } else if (h.connection === 'connected') known += 1;
  }
  if (!known) return null;
  const n = `${c.activeCount ?? '—'}/${c.hostCount}대`;
  if (bad.length) return { tone: 'bad', text: `문제 ${bad.length}대`, title: `일하는 호스트 ${n}\n${lines(bad)}` };
  if (maint.length) return { tone: 'info', text: `유지보수 ${maint.length}대`, title: `일하는 호스트 ${n}\n유지보수: ${maint.slice(0, TITLE_LINES).join(', ')}` };
  return { tone: 'ok', text: `${c.hostCount}대`, title: `일하는 호스트 ${n}` };
}

/** N+1 여유 — clusterCapacity status 그대로. 여유가 바닥나는 날(추정)이 RUNWAY_WARN_DAYS 안이면 주의로 올린다(over 면 예측이 없다). */
function n1Cell(c) {
  const [res, n1] = (c.cpuN1 ?? -1) > (c.memN1 ?? -1) ? ['CPU', c.cpuN1] : ['메모리', c.memN1];
  const fc = c.forecast;
  const fcText = fc ? `지금 추세면 약 ${Math.round(fc.daysToFull)}일 뒤 ${fc.resource === 'cpu' ? 'CPU' : '메모리'} 100% (지금 ${fc.current}%, 하루 +${fc.slopePerDay}%p · 추정)` : null;
  const now = `호스트 1대 장애 시 CPU ${c.cpuN1 ?? '—'}% · 메모리 ${c.memN1 ?? '—'}%`;
  if (c.status === 'over') return { tone: 'bad', text: `${res} ${n1}%`, title: `${now} — 남은 호스트가 받지 못합니다${c.admission === false ? ' · 승인 제어 꺼짐' : ''}` };
  if (c.status === 'single') return { tone: 'warn', text: '1대뿐', title: `일하는 호스트 ${c.activeCount}/${c.hostCount}대 — 옮길 곳이 없습니다` };
  if (c.status !== 'tight' && c.status !== 'ok') return null; // unknown·empty — 값을 못 읽음
  const soon = fc && fc.daysToFull <= RUNWAY_WARN_DAYS;
  const title = [now, fcText].filter(Boolean).join('\n');
  if (soon) return { tone: 'warn', text: `${res} ${n1}% · 약 ${Math.round(fc.daysToFull)}일`, title }; // 며칠 뒤 100%(추정) — 글은 title
  return { tone: c.status === 'tight' ? 'warn' : 'ok', text: `${res} ${n1}%`, title };
}

function haCell(c) {
  if (c.ha === false) return { tone: 'warn', text: '꺼짐', title: 'vSphere HA 꺼짐 — 호스트가 멈추면 VM 이 다른 호스트에서 다시 켜지지 않습니다' };
  if (c.ha !== true) return null;
  if (c.admission === false) return { tone: 'info', text: '승인 제어 꺼짐', title: 'HA 켜짐 · 승인 제어 꺼짐 — 장애 때 다시 켤 자리를 예약하지 않습니다' };
  return { tone: 'ok', text: '켜짐', title: null };
}

function balanceCell(c) {
  const b = c.balance;
  if (!b || (!b.cpu && !b.mem)) return null;
  const drs = c.drs === false ? 'DRS 꺼짐' : c.drs && c.drsMode && c.drsMode !== 'fullyAutomated' ? `DRS ${c.drsMode === 'manual' ? '수동' : c.drsMode === 'partiallyAutomated' ? '부분 자동' : c.drsMode}` : null;
  if (b.imbalanced) return { tone: 'warn', text: `${METRIC_TEXT[b.metric]} ${b[b.metric].spread}%p`, title: [balanceText(b), drs].filter(Boolean).join(' · ') };
  const spread = Math.max(b.cpu?.spread ?? 0, b.mem?.spread ?? 0);
  const partial = b.cpu?.partial || b.mem?.partial;
  return { tone: 'ok', text: `차이 ${spread}%p`, title: [`호스트 간 사용률 차이 CPU ${b.cpu?.spread ?? '—'}%p · 메모리 ${b.mem?.spread ?? '—'}%p`, partial ? '값을 못 읽은 호스트 제외' : null, drs].filter(Boolean).join(' · ') };
}

function ocCell(c) {
  const o = c.overcommit;
  if (!o?.known || (o.vcpuRatio === null && o.vramPct === null)) return null;
  const title = `켜진 VM vCPU ${o.vcpuRatio ?? '—'}:1 · 메모리 ${o.vramPct ?? '—'}% (참고 기준 ${VCPU_RATIO_WARN}:1 · ${VRAM_PCT_WARN}%)`;
  const cpuHigh = o.vcpuRatio !== null && o.vcpuRatio > VCPU_RATIO_WARN;
  if (o.high) return { tone: 'warn', text: cpuHigh ? `vCPU ${o.vcpuRatio}:1` : `메모리 ${o.vramPct}%`, title };
  return { tone: 'ok', text: o.vcpuRatio !== null ? `vCPU ${o.vcpuRatio}:1` : `메모리 ${o.vramPct}%`, title };
}

function buildCell(c) {
  const b = c.build;
  if (!b?.groups?.length) return null;
  if (!b.mixed) return { tone: 'ok', text: b.groups[0].version || b.groups[0].build, title: `${buildLabel(b.groups[0])} ${b.groups[0].count}대${b.unknown ? ` · 모름 ${b.unknown}대` : ''}` };
  const when = b.days === null ? '처음 수집 때부터 섞여 있음' : `마지막 빌드 변경 ${b.days}일 전`;
  return { tone: b.level, text: `${b.groups.length}종`, title: `${b.groups.map((g) => `${buildLabel(g)} ${g.count}대`).join('\n')}\n${b.level === 'info' ? '업그레이드 진행 중으로 보임' : '뒤처진 호스트 그대로'} · ${when}` };
}

function netCell(c) {
  const d = c.netDrift;
  if (!d) return null; // 포트그룹을 받은 호스트가 2대 미만 — 비교할 수 없음
  const warn = d.items.filter((x) => x.level === 'warn').length;
  const info = d.items.length - warn;
  if (!d.items.length) return { tone: 'ok', text: '같음', title: `비교한 호스트 ${d.compared}대` };
  const title = pgDriftChecks({ key: c.key, name: c.name }, d, c.hosts).map((k) => k.text.replace(`${c.name}: `, '')).join('\n');
  return warn ? { tone: 'warn', text: `다름 ${warn}건${info ? ` +${info}` : ''}`, title } : { tone: 'info', text: `참고 ${info}건`, title };
}

/** 호스트 점검 — 호스트마다 hostCells 의 하드웨어·센서·업링크·경로·보안·재부팅 칸 중 가장 나쁜 것으로 센다. */
function checksCell(perHost) {
  const by = { bad: [], warn: [], info: [] }; let ok = 0; let stale = 0;
  for (const { h, cells } of perHost) {
    const xs = HOST_SIGNALS.map(([k, label]) => [label, cells[k]]).filter(([, x]) => x);
    if (!xs.length) continue;
    const worst = xs.reduce((m, [, x]) => (CELL_RANK[x.tone] > CELL_RANK[m] ? x.tone : m), 'stale');
    if (worst === 'ok') ok += 1;
    else if (worst === 'stale') stale += 1;
    else by[worst].push(`${h.name}: ${xs.filter(([, x]) => x.tone === worst).map(([l, x]) => `${l} ${x.text}`).join(' · ')}`);
  }
  if (!ok && !stale && !by.bad.length && !by.warn.length && !by.info.length) return null;
  const title = lines([...by.bad, ...by.warn, ...by.info]);
  if (by.bad.length) return { tone: 'bad', text: `문제 ${by.bad.length}대${by.warn.length ? ` · 주의 ${by.warn.length}` : ''}`, title };
  if (by.warn.length) return { tone: 'warn', text: `주의 ${by.warn.length}대`, title };
  if (by.info.length) return { tone: 'info', text: `참고 ${by.info.length}대`, title };
  if (!ok) return { tone: 'stale', text: '오래됨', title: '60분 넘게 새 값 없음 — 판정하지 않음' };
  return { tone: 'ok', text: `${ok}대 정상`, title: stale ? `오래된 값 ${stale}대는 판정하지 않음` : null };
}

/** 순수 — vcenterView 의 클러스터 하나 → 칸들 */
export function clusterCells(c) {
  const perHost = c.hosts.map((h) => ({ h, cells: hostCells(h, c) }));
  return { hosts: hostsCell(c, perHost), n1: n1Cell(c), ha: haCell(c), balance: balanceCell(c), oc: ocCell(c), build: buildCell(c), net: netCell(c), checks: checksCell(perHost) };
}

/**
 * 클러스터 점검표 — 나쁜 칸이 있는 클러스터 먼저(가장 나쁜 칸 → 문제·주의 칸 수 → 이름).
 * → { columns:[{ key, label }], rows:[{ vcenterId, vcenter, corpCode, datacenterCode, key, name, hostCount, activeCount, vmsOn, worst, issues, cells }],
 *     counts:{ clusters, bad, warn, byCell:{ key:{ bad, warn, known } } }, limits:{ tightPct, runwayDays, spreadPp, hotPct, vcpuRatio, vramPct } }
 */
export function clusterMatrix(db, corps, at = Date.now()) {
  const rows = [];
  for (const v of vcenterList(db, corps, at)) {
    const view = vcenterView(db, { id: v.id, corp_id: v.corpId }, at);
    for (const c of view.clusters) {
      if (c.key === null) continue; // '클러스터 밖'
      const cells = clusterCells(c);
      const tones = Object.values(cells).filter(Boolean).map((x) => x.tone);
      const worst = tones.reduce((m, t) => (CELL_RANK[t] > CELL_RANK[m] ? t : m), 'stale');
      rows.push({ vcenterId: v.id, vcenter: v.name, corpCode: v.corpCode, datacenterCode: v.datacenterCode, key: c.key, name: c.name,
        hostCount: c.hostCount, activeCount: c.activeCount, vmsOn: c.hosts.reduce((a, h) => a + (h.vmsOn || 0), 0),
        worst: tones.length ? worst : null, issues: tones.filter((t) => t === 'bad' || t === 'warn').length, cells });
    }
  }
  rows.sort((a, b) => (CELL_RANK[b.worst] ?? -1) - (CELL_RANK[a.worst] ?? -1) || b.issues - a.issues || a.name.localeCompare(b.name, 'en', { numeric: true }) || a.vcenter.localeCompare(b.vcenter));
  const byCell = {};
  for (const [k] of CLUSTER_CELLS) {
    const xs = rows.map((r) => r.cells[k]).filter(Boolean);
    byCell[k] = { bad: xs.filter((x) => x.tone === 'bad').length, warn: xs.filter((x) => x.tone === 'warn').length, known: xs.length };
  }
  return { columns: CLUSTER_CELLS.map(([key, label]) => ({ key, label })), rows,
    counts: { clusters: rows.length, bad: rows.filter((r) => r.worst === 'bad').length, warn: rows.filter((r) => r.worst === 'warn').length, byCell },
    limits: { tightPct: TIGHT_PCT, runwayDays: RUNWAY_WARN_DAYS, spreadPp: SPREAD_PP, hotPct: HOT_PCT, vcpuRatio: VCPU_RATIO_WARN, vramPct: VRAM_PCT_WARN } };
}
