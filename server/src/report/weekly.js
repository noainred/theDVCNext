// 주간 리포트 — 한 주(KST 월요일 0시 ~ 다음 월요일 0시) 동안의 법인별 운영 요약. 규칙·통계·템플릿만 쓴다(외부 전송 없음).
//
// 가용률 = 정상 /(정상 + 장애) 보고 수(1시간 롤업 — '모름'·보고 없음은 분모에 넣지 않는다). 롤업 보관(35일)을 넘는 주는 null('자료 없음').
// 장애 시간 = 장애(down) 이벤트가 그 주 안에 걸친 시간의 합(장비별, 겹침 없음 — 장비당 down 은 한 번에 하나만 열린다).
// 대응 지표 = 그 주에 열린 이벤트(무음·인증서 제외)의 확인까지·복구까지 걸린 시간(중앙값·평균). 확인 안 됨·안 닫힘은 표본에서 빼고 따로 센다.
// 서비스 가용률 = 서비스 상태 기록(5분 판정)으로 정상·주의 = 가용, 문제 = 불가, 기록 없음 뺌(서비스 SLO 와 같은 규칙). 기록 보관 30일.
// 위험 장비 = 지금 시점의 용량 예측(30일 안 임계 도달) · 평소와 다름 · 하드웨어 경고/심각. 지난 주를 볼 때도 '지금' 값이다(화면에 밝힌다).
// 하드웨어·환경 = 그 주의 데이터센터 흡기 최고(1시간 묶음 롤업 inlet_max) · 새 하드웨어 이상 이벤트 · BMC 위험 기록(엣지 0.12.0+, 마지막 수집에 남은 것)
//   + 지금 시점의 교체 대상(보증·EOL 중 이른 날이 이미 지남 · 90일 안). 물리 서버(ESXi·서버)가 없는 법인은 null.
// 컴퓨팅 = 그 주의 VM 변경(VM 목록 차이 기록 — 보관 90일) + 지금 시점의 크기 맞추기(추정)·클러스터(N+1·과할당·쏠림). VM 목록도 클러스터 보고도 없는 법인은 null.
import { evaluateDevice } from '../policy/engine.js';
import { listPolicies, policiesForCorp } from '../policy/store.js';
import { deviceOut } from '../routes/corps.js';
import { analyzeIncident } from '../incident/incidents.js';
import { KIND_LABEL } from '../edge/events.js';
import { serviceAvailabilityIn } from '../service/slo.js';
import { capacitySummary } from '../capacity/capacity.js';
import { rightsizeView } from '../capacity/rightsize.js';
import { hardwareFacts, INLET_RECOMMENDED_MAX, INLET_ALLOWED_MAX } from '../compute/hwFacts.js';
import { securityCounts } from '../compute/hostSecurity.js';
import { bootCounts } from '../compute/hostBoot.js';
import { nicCounts } from '../hostnet/nics.js';
import { pathCounts } from '../hoststor/paths.js';
import { sensorCounts } from '../hosthw/sensors.js';
import { driftCounts } from '../hostnet/portgroups.js';
import { osEolCounts, vmSignalCounts } from '../vms/vms.js';
import { OS_SOON_DAYS } from '../vms/guestOs.js';
import { applianceCounts } from '../appliance/appliance.js';
import { changeFacts } from '../compute/configChanges.js';

const METRIC_KO = { cpu: 'CPU', memory: '메모리', disk: '디스크' };
const DAY = 86400000;
const WEEK = 7 * DAY;
const KST = 9 * 3600000;
export const MAX_WEEKS_BACK = 12;

/** 시각 → 그 시각이 든 주의 시작(KST 월요일 0시, epoch ms) */
export function weekStart(t) {
  const local = t + KST;
  const dayIdx = (Math.floor(local / DAY) + 3) % 7; // 1970-01-01 은 목요일 → 월요일 = 0
  return Math.floor(local / DAY) * DAY - dayIdx * DAY - KST;
}

/** 'YYYY-MM-DD'(KST 날짜) → 그 날짜가 든 주의 시작. 형식이 틀리면 null */
export function parseWeek(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00+09:00`);
  return Number.isFinite(t) ? weekStart(t) : null;
}

export const fmtDate = (t) => new Date(t + KST).toISOString().slice(0, 10);

const r3 = (v) => (v === null || v === undefined ? null : Math.round(v * 1000) / 1000);

function availability(db, corpId, from, to) {
  const r = db.prepare('SELECT SUM(up_n) up, SUM(down_n) down FROM metrics_rollup WHERE corp_id = ? AND res = 3600 AND bucket >= ? AND bucket < ?')
    .get(corpId, Math.floor(from / 1000), Math.floor(to / 1000));
  const n = (r?.up || 0) + (r?.down || 0);
  return n ? (100 * r.up) / n : null;
}

function deviceAvailability(db, corpId, from, to) {
  return db.prepare(`SELECT m.device_id, d.name, d.type, SUM(m.up_n) up, SUM(m.down_n) down FROM metrics_rollup m JOIN devices d ON d.id = m.device_id
    WHERE m.corp_id = ? AND m.res = 3600 AND m.bucket >= ? AND m.bucket < ? GROUP BY m.device_id HAVING SUM(m.down_n) > 0`)
    .all(corpId, Math.floor(from / 1000), Math.floor(to / 1000))
    .map((x) => ({ deviceId: x.device_id, name: x.name, type: x.type, availability: r3((100 * x.up) / (x.up + x.down)) }))
    .sort((a, b) => a.availability - b.availability);
}

function eventStats(db, corpId, from, to) {
  const rows = db.prepare(`SELECT e.*, d.name FROM events e JOIN devices d ON d.id = e.device_id
    WHERE e.corp_id = ? AND e.started_at < ? AND (e.ended_at IS NULL OR e.ended_at >= ?)`).all(corpId, to, from);
  const byKind = {};
  let downMs = 0;
  const perDevice = new Map();
  let longest = null;
  for (const e of rows) {
    const opened = e.started_at >= from; // 이 주에 새로 열린 것만 '건수' 로 센다
    if (opened) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    if (e.kind === 'down') {
      const ms = Math.min(e.ended_at ?? to, to) - Math.max(e.started_at, from);
      downMs += ms;
      const p = perDevice.get(e.device_id) || { deviceId: e.device_id, name: e.name, downMinutes: 0, count: 0 };
      p.downMinutes += ms / 60000; if (opened) p.count += 1;
      perDevice.set(e.device_id, p);
      if (!longest || ms > longest.ms) longest = { ms, deviceId: e.device_id, name: e.name, startedAt: e.started_at, endedAt: e.ended_at };
    }
  }
  const opened = Object.values(byKind).reduce((a, b) => a + b, 0);
  return {
    opened, byKind: Object.entries(byKind).map(([kind, count]) => ({ kind, label: KIND_LABEL[kind] || kind, count })).sort((a, b) => b.count - a.count),
    downMinutes: Math.round(downMs / 60000),
    topDown: [...perDevice.values()].map((p) => ({ ...p, downMinutes: Math.round(p.downMinutes) })).sort((a, b) => b.downMinutes - a.downMinutes).slice(0, 5),
    longest: longest ? { ...longest, minutes: Math.round(longest.ms / 60000), ms: undefined } : null,
  };
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const min1 = (ms) => (ms === null ? null : Math.round(ms / 6000) / 10); // 분, 소수 1자리

/**
 * 대응 지표 — 그 주에 열린 이벤트 중 무음·인증서(예고성)를 뺀 것.
 *   확인까지(MTTA) = acked_at - started_at(확인된 것만) · 복구까지(MTTR) = ended_at - started_at(닫힌 것만). 중앙값·평균(분).
 *   아직 열려 있거나 확인 안 된 것은 그 지표의 표본에 넣지 않고 따로 센다(모르는 시간을 0 으로도 '지금까지' 로도 치지 않는다).
 * 원시 표본(_ack·_res)은 전체 합계를 위해 돌려주고, 응답에서는 지운다.
 */
export function responseStats(db, corpId, from, to) {
  const rows = db.prepare("SELECT started_at, acked_at, ended_at FROM events WHERE corp_id = ? AND started_at >= ? AND started_at < ? AND muted = 0 AND suppressed_by IS NULL AND kind NOT IN ('cert', 'forecast', 'datastore', 'cluster')").all(corpId, from, to);
  const ack = []; const res = [];
  let openUnacked = 0;
  for (const e of rows) {
    if (e.acked_at !== null && e.acked_at >= e.started_at) ack.push(e.acked_at - e.started_at);
    if (e.ended_at !== null && e.ended_at >= e.started_at) res.push(e.ended_at - e.started_at);
    else if (e.acked_at === null) openUnacked += 1;
  }
  return summarizeResponse(rows.length, ack, res, openUnacked);
}
function summarizeResponse(n, ack, res, openUnacked) {
  return {
    events: n, acked: ack.length, ackRate: n ? Math.round((ack.length / n) * 1000) / 10 : null, openUnacked,
    mttaMedianMin: min1(median(ack)), mttaAvgMin: min1(avg(ack)), resolved: res.length, mttrMedianMin: min1(median(res)), mttrAvgMin: min1(avg(res)),
    _ack: ack, _res: res,
  };
}
const strip = (r) => { const { _ack, _res, ...rest } = r; return rest; };

function incidentStats(db, corpId, from, to) {
  const rows = db.prepare(`SELECT i.*, dc.code AS dc_code FROM incidents i LEFT JOIN datacenters dc ON dc.id = i.datacenter_id
    WHERE i.corp_id = ? AND i.opened_at >= ? AND i.opened_at < ? ORDER BY i.event_count DESC, i.opened_at LIMIT 200`).all(corpId, from, to);
  const top = rows.slice(0, 5).map((i) => {
    const h = analyzeIncident(db, i).hypotheses[0];
    return { id: i.id, datacenterCode: i.dc_code, openedAt: i.opened_at, closedAt: i.closed_at, eventCount: i.event_count,
      minutes: Math.round(((i.closed_at ?? Math.min(Date.now(), to)) - i.opened_at) / 60000), headline: h ? { title: h.title, confidence: h.confidence } : null };
  });
  return { count: rows.length, top };
}

function risks(db, corpId) {
  const forecasts = db.prepare(`SELECT f.*, d.name FROM device_forecasts f JOIN devices d ON d.id = f.device_id
    WHERE f.corp_id = ? AND f.days_to_threshold IS NOT NULL AND f.days_to_threshold <= 30 ORDER BY f.days_to_threshold LIMIT 10`).all(corpId)
    .map((f) => ({ deviceId: f.device_id, name: f.name, metric: f.metric, current: f.current, daysToThreshold: f.days_to_threshold, threshold: f.threshold }));
  const anomalies = db.prepare('SELECT COUNT(DISTINCT device_id) n FROM device_anomalies WHERE corp_id = ?').get(corpId).n;
  const hardware = db.prepare(`SELECT h.device_id, h.health, d.name FROM device_hardware h JOIN devices d ON d.id = h.device_id
    WHERE h.corp_id = ? AND h.health IN ('warning', 'critical') ORDER BY h.health = 'critical' DESC, d.name LIMIT 10`).all(corpId)
    .map((h) => ({ deviceId: h.device_id, name: h.name, health: h.health }));
  return { forecasts, anomalies, hardware };
}

/** 서비스별 그 주 가용률 — 나쁜 순(문제 시간 긴 순 → 가용률 낮은 순). 목표가 있으면 목표 대비. */
const MAX_SERVICES = 10;
function serviceStats(db, corpId, from, to, prevFrom) {
  const rows = db.prepare('SELECT id, name, tier, slo_target FROM services WHERE corp_id = ? ORDER BY tier, name').all(corpId);
  if (!rows.length) return { count: 0, belowTarget: 0, withProblem: 0, rows: [], more: 0 };
  const ids = rows.map((r) => r.id);
  const now = serviceAvailabilityIn(db, ids, from, to);
  const prev = serviceAvailabilityIn(db, ids, prevFrom, from);
  const all = rows.map((r) => {
    const x = now.get(r.id);
    return {
      id: r.id, name: r.name, tier: r.tier, target: r.slo_target ?? null, ...x, prevAvailability: prev.get(r.id).availability,
      below: r.slo_target !== null && x.availability !== null && x.availability < r.slo_target,
    };
  }).sort((a, b) => b.badMinutes - a.badMinutes || (a.availability ?? 101) - (b.availability ?? 101) || a.tier - b.tier || a.name.localeCompare(b.name));
  return { count: all.length, belowTarget: all.filter((x) => x.below).length, withProblem: all.filter((x) => x.badMinutes > 0).length, rows: all.slice(0, MAX_SERVICES), more: Math.max(0, all.length - MAX_SERVICES) };
}

/** 컴퓨팅 — VM 변경 수는 그 주 안, 크기 맞추기·클러스터는 지금. cap = capacitySummary 의 그 법인 줄. */
function computeStats(db, corp, from, to, at, cap) {
  const vmKnown = !!db.prepare("SELECT 1 FROM vm_sync s JOIN devices d ON d.id = s.vcenter_id WHERE s.corp_id = ? AND d.status != 'retired' LIMIT 1").get(corp.id);
  if (!vmKnown && !cap?.clusters.total) return null;
  const by = Object.fromEntries(db.prepare('SELECT kind, COUNT(*) AS n FROM vm_changes WHERE corp_id = ? AND at >= ? AND at < ? GROUP BY kind').all(corp.id, from, to).map((r) => [r.kind, r.n]));
  const vmChanges = vmKnown ? {
    added: by.added || 0, removed: by.removed || 0, moved: by.host || 0, power: by.power || 0, resized: (by.cpu || 0) + (by.mem || 0), many: by.many || 0,
    total: Object.values(by).reduce((a, n) => a + n, 0),
  } : null;
  const t = vmKnown ? rightsizeView(db, [corp], at, { top: 0 }).totals : null;
  const rightsize = t ? { judged: t.judged, noData: t.noData, over: t.over, under: t.under, reclaimVcpu: t.reclaimVcpu, reclaimMemGb: t.reclaimMemGb } : null;
  const cl = cap?.clusters;
  const clusters = cl?.total ? { total: cl.total, over: cl.over, tight: cl.tight, overcommit: cl.overcommit, imbalanced: cl.imbalanced } : null;
  // 호스트·VM 수명(지금) — ESXi 보안 구성(hostSecurity.js)·재부팅 필요(hostBoot.js)·게스트 OS 지원 종료(vms/guestOs.js). 판정은 각 모듈 그대로.
  const os = vmKnown ? osEolCounts(db, [corp.id], at) : null;
  const sec = securityCounts(db, [corp.id], at);
  const boot = bootCounts(db, [corp.id], at);
  const ap = applianceCounts(db, [corp.id], at);
  const nic = nicCounts(db, [corp.id], at);
  const path = pathCounts(db, [corp.id], at);
  const sensor = sensorCounts(db, [corp.id], at);
  const drift = driftCounts(db, [corp.id], at);
  const sig = vmKnown ? vmSignalCounts(db, [corp.id], at) : null;
  const lifecycle = sec.known || boot.known || os || ap.known || nic.known || path.known || sensor.known || drift.known ? {
    secureKnown: sec.known, secureWarn: sec.warn, bootKnown: boot.known, rebootNeeded: boot.rebootRequired,
    osEol: os ? os.ended : null, osEolSoon: os ? os.soon : null, osSoonDays: OS_SOON_DAYS,
    applianceKnown: ap.known, applianceIssues: ap.health, backupIssues: ap.backup,
    nicKnown: nic.known, nicDown: nic.bad, nicIssues: nic.bad + nic.warn,
    pathKnown: path.known, pathDown: path.bad, pathIssues: path.bad + path.warn,
    sensorKnown: sensor.known, sensorBad: sensor.bad, sensorIssues: sensor.bad + sensor.warn,
    driftKnown: drift.known, netDrift: drift.warn,
    // VM 운영 신호(엣지 0.19.0+, 지금) — 모르면 null
    vmSignalKnown: sig ? sig.known : 0, vmMemReclaim: sig?.known ? sig.memReclaim : null, vmConnBad: sig?.known ? sig.conn : null, vmConsolidate: sig?.known ? sig.consolidate : null,
  } : null;
  return { vmChanges, rightsize, clusters, lifecycle };
}

export { INLET_RECOMMENDED_MAX, INLET_ALLOWED_MAX };
const REFRESH_SOON_DAYS = 90;

/** 하드웨어·환경 — 흡기·이벤트·BMC 기록은 그 주 안, 교체 대상은 지금(90일 안). 서버가 없는 법인이면 null. */
const hardwareStats = (db, corp, from, to, at) => hardwareFacts(db, corp.id, from, to, at, REFRESH_SOON_DAYS);

function changes(db, corpId, from, to) {
  const rows = db.prepare("SELECT action, COUNT(*) n FROM audit_log WHERE corp_id = ? AND ts >= ? AND ts < ? AND action IN ('device.create', 'device.delete', 'device.update', 'device.bulk_update', 'device.import', 'device.fix_applied', 'downtime.create', 'event.note') GROUP BY action").all(corpId, from, to);
  return Object.fromEntries(rows.map((r) => [r.action, r.n]));
}

/** 숫자 비교 문장 — 템플릿 */
function highlights(c) {
  const out = [];
  const a = c.availability; const pa = c.prev.availability;
  if (a !== null && pa !== null && Math.abs(a - pa) >= 0.05) out.push({ tone: a < pa ? 'bad' : 'good', text: `가용률이 지난주보다 ${Math.abs(a - pa).toFixed(2)}%p ${a < pa ? '낮아졌습니다' : '높아졌습니다'}(${pa.toFixed(2)}% → ${a.toFixed(2)}%).` });
  const d = c.events.downMinutes; const pd = c.prev.downMinutes;
  if (d || pd) {
    if (d > pd * 1.5 && d - pd >= 30) out.push({ tone: 'bad', text: `장애 시간이 지난주 ${pd}분 → 이번 주 ${d}분으로 늘었습니다.` });
    else if (pd > d * 1.5 && pd - d >= 30) out.push({ tone: 'good', text: `장애 시간이 지난주 ${pd}분 → 이번 주 ${d}분으로 줄었습니다.` });
  }
  if (c.events.longest && c.events.longest.minutes >= 30) out.push({ tone: 'bad', text: `가장 오래 끈 장애: ${c.events.longest.name} ${c.events.longest.minutes}분.` });
  const rep = c.events.topDown.filter((x) => x.count >= 3);
  if (rep.length) out.push({ tone: 'warn', text: `같은 장비 장애가 3번 이상 반복: ${rep.map((x) => `${x.name}(${x.count}번)`).join(', ')} — 근본 원인 확인 대상입니다.` });
  const r = c.response;
  if (r.events >= 5 && r.ackRate !== null && r.ackRate < 50) out.push({ tone: 'warn', text: `새 이벤트(무음·인증서 제외) ${r.events}건 중 ${r.acked}건(${r.ackRate}%)만 '확인' 됐습니다 — 담당 확인이 빠지면 미확인 재알림 채널을 검토하세요.` });
  const mt = r.mttrMedianMin; const pmt = c.prev.mttrMedianMin;
  if (mt !== null && pmt !== null && r.resolved >= 3) {
    if (mt > pmt * 1.5 && mt - pmt >= 10) out.push({ tone: 'bad', text: `복구까지 걸린 시간(중앙값)이 지난주 ${pmt}분 → ${mt}분으로 늘었습니다.` });
    else if (pmt > mt * 1.5 && pmt - mt >= 10) out.push({ tone: 'good', text: `복구까지 걸린 시간(중앙값)이 지난주 ${pmt}분 → ${mt}분으로 줄었습니다.` });
  }
  const sv = c.services.rows.filter((x) => x.below);
  if (sv.length) out.push({ tone: 'bad', text: `서비스 가용률 목표 미달: ${sv.slice(0, 3).map((x) => `${x.name} ${x.availability}%(목표 ${x.target}%)`).join(', ')}${sv.length > 3 ? ` 외 ${sv.length - 3}개` : ''}.` });
  const worst = c.services.rows[0];
  if (worst && worst.badMinutes >= 30 && !worst.below) out.push({ tone: 'warn', text: `서비스 '문제' 시간이 가장 길었던 것: ${worst.name} ${worst.badMinutes}분.` });
  if (c.risks.forecasts.length) out.push({ tone: 'warn', text: `30일 안에 임계에 닿을 것으로 보이는 지표 ${c.risks.forecasts.length}건(추정) — 가장 빠른 것: ${c.risks.forecasts[0].name} ${METRIC_KO[c.risks.forecasts[0].metric] || c.risks.forecasts[0].metric} 약 ${Math.round(c.risks.forecasts[0].daysToThreshold)}일.` });
  if (c.risks.hardware.length) out.push({ tone: 'warn', text: `하드웨어 경고·심각 장비 ${c.risks.hardware.length}대.` });
  const hw = c.hardware;
  const hot = hw?.inlet.datacenters.filter((x) => x.maxC > INLET_RECOMMENDED_MAX) || [];
  if (hot.length) {
    const over = hot.filter((x) => x.maxC > INLET_ALLOWED_MAX);
    const list = (over.length ? over : hot).slice(0, 3).map((x) => `${x.code} ${x.maxC}°C`).join(', ');
    out.push(over.length ? { tone: 'bad', text: `데이터센터 흡기 온도가 허용 상한(${INLET_ALLOWED_MAX}°C, ASHRAE A1)을 넘은 때가 있습니다: ${list} — 항온항습·랙 기류를 확인하세요.` }
      : { tone: 'warn', text: `데이터센터 흡기 온도가 권장 범위(18~${INLET_RECOMMENDED_MAX}°C) 위로 올라간 때가 있습니다: ${list}.` });
  }
  if (hw?.events.opened) out.push({ tone: 'warn', text: `새 하드웨어 이상 이벤트 ${hw.events.opened}건(장비 ${hw.events.devices}대)${hw.bmc?.critical ? ` — BMC 위험 기록 ${hw.bmc.critical}건(장비 ${hw.bmc.devices}대)` : ''}.` });
  if (hw?.refresh.past || hw?.refresh.soon) out.push({ tone: hw.refresh.past ? 'warn' : '', text: `보증·EOL 이 이미 끝난 서버 ${hw.refresh.past}대 · ${hw.refresh.soonDays}일 안에 끝나는 서버 ${hw.refresh.soon}대 — 컴퓨팅 › 물리 서버의 교체 계획에서 걸린 서비스를 볼 수 있습니다.` });
  const cm = c.compute;
  if (cm?.clusters?.over) out.push({ tone: 'bad', text: `호스트 1대가 빠지면 감당 못 하는 클러스터(N+1 초과) ${cm.clusters.over}곳.` });
  if (cm?.clusters?.imbalanced) out.push({ tone: 'warn', text: `호스트 사이 부하가 쏠린 클러스터 ${cm.clusters.imbalanced}곳 — 컴퓨팅 › 가상화에서 옮길 안을 볼 수 있습니다.` });
  if (cm?.rightsize?.under) out.push({ tone: 'warn', text: `자원이 모자란 VM ${cm.rightsize.under}대(추정) — 늘리기를 먼저 보세요.` });
  if (cm?.rightsize?.over) out.push({ tone: '', text: `줄일 수 있는 VM ${cm.rightsize.over}대 — vCPU ${cm.rightsize.reclaimVcpu}·메모리 ${cm.rightsize.reclaimMemGb}GB 를 되찾을 수 있습니다(추정).` });
  const lc = cm?.lifecycle;
  if (lc?.osEol) out.push({ tone: 'warn', text: `벤더 지원이 끝난 게스트 OS 를 쓰는 VM ${lc.osEol}대 — 무상 보안 업데이트가 나오지 않습니다(유상 연장 지원 계약이 있으면 무시).${lc.osEolSoon ? ` ${lc.osSoonDays}일 안에 끝나는 VM 도 ${lc.osEolSoon}대 있습니다.` : ''}` });
  else if (lc?.osEolSoon) out.push({ tone: '', text: `게스트 OS 지원이 ${lc.osSoonDays}일 안에 끝나는 VM ${lc.osEolSoon}대 — 옮길 계획을 세우세요.` });
  if (lc?.secureWarn) out.push({ tone: 'warn', text: `보안 구성 주의 ESXi 호스트 ${lc.secureWarn}대(SSH·ESXi Shell 오래 켜짐·NTP 없음/멈춤).` });
  if (lc?.applianceIssues) out.push({ tone: 'warn', text: `vCenter 어플라이언스 상태(저장소·메모리·DB 등)가 주황·빨강인 vCenter ${lc.applianceIssues}곳 — 컴퓨팅 › 가상화에서 항목을 보세요.` });
  if (lc?.backupIssues) out.push({ tone: 'warn', text: `vCenter 파일 백업이 실패했거나 7일 넘게 성공하지 못한 vCenter ${lc.backupIssues}곳 — vCenter 를 다시 설치할 때 복원할 백업이 없을 수 있습니다.` });
  if (lc?.netDrift) out.push({ tone: 'warn', text: `같은 클러스터 호스트끼리 포트그룹·VLAN·분산 스위치 연결이 다른 클러스터 ${lc.netDrift}곳 — VM 을 그 호스트로 옮기거나 HA 로 다시 켤 때 실패하거나 다른 VLAN 에 붙을 수 있습니다.` });
  if (lc?.nicIssues) out.push({ tone: lc.nicDown ? 'bad' : 'warn', text: `물리 NIC 업링크가 끊겼거나 속도가 다른 ESXi 호스트 ${lc.nicIssues}대${lc.nicDown ? `(모두 끊김 ${lc.nicDown}대)` : ''} — 남은 링크가 끊기면 그 스위치를 쓰는 VM 이 고립됩니다.` });
  if (lc?.sensorIssues) out.push({ tone: lc.sensorBad ? 'bad' : 'warn', text: `vCenter 하드웨어 센서가 노랑·빨강인 ESXi 호스트 ${lc.sensorIssues}대${lc.sensorBad ? `(빨강 ${lc.sensorBad}대)` : ''} — 전원·팬·온도·메모리 등을 물리 서버 화면에서 보세요.` });
  if (lc?.pathIssues) out.push({ tone: lc.pathDown ? 'bad' : 'warn', text: `스토리지 경로(멀티패스)가 끊긴 ESXi 호스트 ${lc.pathIssues}대${lc.pathDown ? `(모든 경로가 끊긴 LUN 이 있는 호스트 ${lc.pathDown}대)` : ''} — 남은 경로마저 끊기면 그 LUN 의 데이터스토어를 쓰는 VM 이 멈춥니다.` });
  if (lc?.vmConnBad) out.push({ tone: 'bad', text: `vCenter 관리 연결이 고아·접근 불가인 VM ${lc.vmConnBad}대 — 구성 파일·데이터스토어를 잃었거나 등록이 깨졌습니다.` });
  if (lc?.vmMemReclaim) out.push({ tone: 'warn', text: `호스트가 메모리를 회수 중인(벌룬·스왑) VM ${lc.vmMemReclaim}대 — 호스트 메모리 부족이나 VM 메모리 제한으로 느려질 수 있습니다.${lc.vmConsolidate ? ` 디스크 통합이 필요한 VM 도 ${lc.vmConsolidate}대 있습니다.` : ''}` });
  else if (lc?.vmConsolidate) out.push({ tone: '', text: `디스크 통합이 필요한 VM ${lc.vmConsolidate}대 — 지운 스냅숏의 델타 디스크가 남아 있습니다.` });
  if (lc?.rebootNeeded) out.push({ tone: '', text: `재부팅이 필요한 ESXi 호스트 ${lc.rebootNeeded}대 — 설치한 패치·구성이 재부팅 뒤에 적용됩니다.` });
  const loops = c.configChanges?.repeats || [];
  if (loops.length) out.push({ tone: 'warn', text: `같은 호스트가 되풀이해 재부팅했습니다: ${loops.map((x) => `${x.name}(${x.n}번)`).join(', ')} — 계획한 것이 아니면 PSOD·전원·하드웨어를 확인하세요.` });
  const vc = cm?.vmChanges;
  if (vc && vc.added + vc.removed >= 10) out.push({ tone: '', text: `VM 이 많이 바뀐 주입니다 — 새로 보임 ${vc.added}대 · 목록에서 빠짐 ${vc.removed}대.` });
  if (c.policy.violatingDevices) out.push({ tone: '', text: `정책 위반 장비 ${c.policy.violatingDevices}대 — 법인 › 정책의 수정 제안을 확인하세요.` });
  if (!out.length) out.push({ tone: 'good', text: '특이 사항이 없습니다.' });
  return out;
}

/** 법인 목록(행) → 리포트. at 은 '지금'(진행 중인 주는 지금까지만 센다). */
export function buildWeekly(db, corps, start, at = Date.now()) {
  const end = start + WEEK;
  const to = Math.min(end, at);
  const all = listPolicies(db);
  const capBy = new Map(capacitySummary(db, corps, at).corps.map((r) => [r.corpId, r]));
  const out = corps.map((c) => {
    const policies = policiesForCorp(db, c.id, all);
    const devices = db.prepare("SELECT * FROM devices WHERE corp_id = ? AND status != 'retired'").all(c.id).map(deviceOut);
    const violating = devices.filter((d) => evaluateDevice(d, policies).length).length;
    const row = {
      corpId: c.id, corpCode: c.code, corpName: c.name, devices: devices.length,
      availability: r3(availability(db, c.id, start, to)),
      lowestAvailability: deviceAvailability(db, c.id, start, to).slice(0, 5),
      events: eventStats(db, c.id, start, to),
      incidents: incidentStats(db, c.id, start, to),
      risks: risks(db, c.id),
      policy: { violatingDevices: violating },
      changes: changes(db, c.id, start, to),
      response: responseStats(db, c.id, start, to),
      services: serviceStats(db, c.id, start, to, start - WEEK),
      compute: computeStats(db, c, start, to, at, capBy.get(c.id)),
      hardware: hardwareStats(db, c, start, to, at),
      // 인프라 구성 변경(엣지가 관측한 vCenter·ESXi·서버 구성 — compute/configChanges.js), 그 주
      configChanges: changeFacts(db, [c], start, to),
      prev: null,
    };
    const pe = eventStats(db, c.id, start - WEEK, start);
    const pr = responseStats(db, c.id, start - WEEK, start);
    row.prev = { availability: r3(availability(db, c.id, start - WEEK, start)), downMinutes: pe.downMinutes, opened: pe.opened, mttaMedianMin: pr.mttaMedianMin, mttrMedianMin: pr.mttrMedianMin, ackRate: pr.ackRate };
    row.highlights = highlights(row);
    return row;
  });
  const allAck = out.flatMap((c) => c.response._ack); const allRes = out.flatMap((c) => c.response._res);
  const response = strip(summarizeResponse(out.reduce((a, c) => a + c.response.events, 0), allAck, allRes, out.reduce((a, c) => a + c.response.openUnacked, 0)));
  for (const c of out) c.response = strip(c.response);
  const sum = (f) => out.reduce((a, c) => a + f(c), 0);
  // 전체 가용률은 법인 가용률의 평균이 아니라 보고 수 가중 — 법인별 합을 다시 모은다.
  let up = 0; let down = 0;
  for (const c of corps) {
    const r = db.prepare('SELECT SUM(up_n) up, SUM(down_n) down FROM metrics_rollup WHERE corp_id = ? AND res = 3600 AND bucket >= ? AND bucket < ?').get(c.id, Math.floor(start / 1000), Math.floor(to / 1000));
    up += r?.up || 0; down += r?.down || 0;
  }
  return {
    week: { start, end, label: `${fmtDate(start)} ~ ${fmtDate(end - DAY)}`, inProgress: at < end, startDate: fmtDate(start) },
    totals: {
      corporations: out.length, devices: sum((c) => c.devices), availability: up + down ? r3((100 * up) / (up + down)) : null,
      eventsOpened: sum((c) => c.events.opened), downMinutes: sum((c) => c.events.downMinutes), incidents: sum((c) => c.incidents.count),
      response,
      servicesBelowTarget: sum((c) => c.services.belowTarget), servicesWithProblem: sum((c) => c.services.withProblem),
      vmAdded: sum((c) => c.compute?.vmChanges?.added || 0), vmRemoved: sum((c) => c.compute?.vmChanges?.removed || 0),
      rightsizeOver: sum((c) => c.compute?.rightsize?.over || 0), rightsizeUnder: sum((c) => c.compute?.rightsize?.under || 0),
      reclaimVcpu: sum((c) => c.compute?.rightsize?.reclaimVcpu || 0), reclaimMemGb: sum((c) => c.compute?.rightsize?.reclaimMemGb || 0),
      clustersOver: sum((c) => c.compute?.clusters?.over || 0), clustersImbalanced: sum((c) => c.compute?.clusters?.imbalanced || 0),
      vmOsEol: sum((c) => c.compute?.lifecycle?.osEol || 0), hostsSecureWarn: sum((c) => c.compute?.lifecycle?.secureWarn || 0), hostsRebootNeeded: sum((c) => c.compute?.lifecycle?.rebootNeeded || 0),
      vcApplianceIssues: sum((c) => c.compute?.lifecycle?.applianceIssues || 0), vcBackupIssues: sum((c) => c.compute?.lifecycle?.backupIssues || 0), hostsNicIssues: sum((c) => c.compute?.lifecycle?.nicIssues || 0), hostsPathIssues: sum((c) => c.compute?.lifecycle?.pathIssues || 0), hostsSensorIssues: sum((c) => c.compute?.lifecycle?.sensorIssues || 0), clustersNetDrift: sum((c) => c.compute?.lifecycle?.netDrift || 0),
      vmMemReclaim: sum((c) => c.compute?.lifecycle?.vmMemReclaim || 0), vmConnBad: sum((c) => c.compute?.lifecycle?.vmConnBad || 0),
      configChanges: sum((c) => c.configChanges?.total || 0), hostsRebootLoop: sum((c) => c.configChanges?.repeats.length || 0),
      hwEventsOpened: sum((c) => c.hardware?.events.opened || 0), inletOverAllowed: sum((c) => c.hardware?.inlet.overAllowed || 0),
      refreshPast: sum((c) => c.hardware?.refresh.past || 0), refreshSoon: sum((c) => c.hardware?.refresh.soon || 0),
      riskForecasts: sum((c) => c.risks.forecasts.length), hardware: sum((c) => c.risks.hardware.length), violatingDevices: sum((c) => c.policy.violatingDevices),
    },
    corporations: out,
    generatedAt: at,
  };
}

