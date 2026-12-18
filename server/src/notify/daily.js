// 아침 요약 — 채널마다 정한 현지 시각(daily_minute, 시간대 daily_tz)에 하루 한 번, 대상 법인의 '지금 볼 것' 을 한 건으로 보낸다.
//   진행 중 사건(담당 없음) · 열린 이벤트(미확인·종류별) · 지난 24시간 발생/복구 · 용량(N+1·데이터스토어·30일 안 가득 참·과할당·쏠림) ·
//   컴퓨팅(하드웨어 경고 서버·보안 구성 주의 호스트·크기 맞출 VM·문제/주의 서비스) · 하드웨어·환경(흡기·BMC 위험 기록·교체 기한) ·
//   구성 변경(지난 24시간 종류별 수·되풀이 재부팅) · 앞으로 24시간 일정 · 지금 당번.
//   수만 보낸다(장비 이름은 넣지 않는다). 기본은 꺼짐 — 중앙 관리자가 채널마다 켠다. 태그 범위·이벤트 종류 거르기는 요약에 적용하지 않는다(법인 단위).
//   정한 시각이 지나고 3시간 안에만 보낸다(서버가 오래 꺼져 있었으면 그날은 건너뛴다). 같은 현지 날짜에는 한 번만.
import { KIND_LABEL } from '../edge/events.js';
import { capacitySummary } from '../capacity/capacity.js';
import { computeSummary } from '../compute/compute.js';
import { hardwareFacts, INLET_ALLOWED_MAX } from '../compute/hwFacts.js';
import { changeFacts, CHANGE_CATS } from '../compute/configChanges.js';
import { rightsizeView } from '../capacity/rightsize.js';
import { buildServices } from '../service/services.js';
import { corpCalendar } from '../calendar/calendar.js';
import { currentOnCall } from '../oncall/rotation.js';
import { getPortalBase, portalLink, withLink, routes } from './portalLink.js';
import { tx } from '../db.js';

const DAY = 86400000;
export const SEND_WINDOW_MIN = 180;

const fmtCache = new Map();
/** at 의 현지 날짜(YYYY-MM-DD)와 자정부터 분. */
export function localClock(at, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    if (fmtCache.size > 200) fmtCache.clear();
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

/** 채널 대상 법인 — [{ id, code, name }] */
export function channelCorps(db, ch) {
  if (ch.target_all) return db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all();
  return db.prepare('SELECT c.id, c.code, c.name FROM notify_targets t JOIN corporations c ON c.id = t.corp_id WHERE t.channel_id = ? ORDER BY c.code').all(ch.id);
}

/** 요약 자료(수만). */
export function dailyBriefing(db, corps, at = Date.now()) {
  const ids = JSON.stringify(corps.map((c) => c.id));
  const inc = db.prepare('SELECT COUNT(*) AS n, SUM(assignee_id IS NULL) AS unassigned FROM incidents WHERE closed_at IS NULL AND corp_id IN (SELECT value FROM json_each(?))').get(ids);
  const byKind = db.prepare(`SELECT kind, COUNT(*) AS n, SUM(acked_at IS NULL) AS unacked FROM events
    WHERE ended_at IS NULL AND muted = 0 AND suppressed_by IS NULL AND corp_id IN (SELECT value FROM json_each(?)) GROUP BY kind ORDER BY n DESC`).all(ids);
  const opened = db.prepare('SELECT COUNT(*) AS n FROM events WHERE started_at >= ? AND muted = 0 AND corp_id IN (SELECT value FROM json_each(?))').get(at - DAY, ids).n;
  const closed = db.prepare('SELECT COUNT(*) AS n FROM events WHERE ended_at >= ? AND muted = 0 AND corp_id IN (SELECT value FROM json_each(?))').get(at - DAY, ids).n;
  const capAll = capacitySummary(db, corps, at);
  const cap = capAll.totals;
  const schedule = { downtime: 0, oncall: 0, cert: 0, lifecycle: 0 };
  const oncall = [];
  for (const c of corps) {
    for (const it of corpCalendar(db, c.id, { from: at, days: 1 }).items) {
      if (it.type === 'downtime' || it.type === 'schedule') schedule.downtime += 1;
      else if (it.type in schedule) schedule[it.type] += 1;
    }
    const oc = currentOnCall(db, c.id, at);
    if (oc?.user) oncall.push({ corp: c.code, user: oc.user.username });
  }
  const rs = rightsizeView(db, corps, at, { top: 0 }).totals;
  const svc = buildServices(db, corps, at).services;
  const cs = corps.length ? computeSummary(db, corps, at) : null;
  // 하드웨어·환경(지난 24시간 흡기 최고·BMC 위험 기록, 지금 교체 기한) — 주간 리포트와 같은 판정(hwFacts). 서버가 없는 법인은 뺀다.
  const hwList = corps.map((c) => hardwareFacts(db, c.id, at - DAY, at, at, 30)).filter(Boolean);
  const hardware = hwList.length ? {
    inletOverAllowed: hwList.reduce((a, h) => a + h.inlet.overAllowed, 0),
    inletMaxC: hwList.flatMap((h) => h.inlet.datacenters.map((d) => d.maxC)).reduce((a, v) => (a === null || v > a ? v : a), null),
    bmcCriticalDevices: hwList.reduce((a, h) => a + (h.bmc?.devices || 0), 0),
    refreshPast: hwList.reduce((a, h) => a + h.refresh.past, 0), refreshSoon: hwList.reduce((a, h) => a + h.refresh.soon, 0), refreshSoonDays: 30,
  } : null;
  return {
    corps: corps.map((c) => c.code),
    incidents: { open: inc.n, unassigned: inc.unassigned || 0 },
    events: { open: byKind.reduce((a, r) => a + r.n, 0), unacked: byKind.reduce((a, r) => a + (r.unacked || 0), 0), byKind: byKind.map((r) => ({ kind: r.kind, n: r.n })) },
    last24h: { opened, closed },
    capacity: { clusterOver: cap.clusters.over, clusterTight: cap.clusters.tight, datastoreHot: cap.datastores.hot, datastoreInaccessible: cap.datastores.inaccessible, soon: cap.datastores.soon + cap.forecasts.soon,
      maintLong: cap.maint.long, maintLongDays: capAll.maintLongDays, clusterOvercommit: cap.clusters.overcommit, clusterImbalanced: cap.clusters.imbalanced, clusterSoon: cap.clusters.soon },
    compute: { hwIssues: cs ? cs.hwIssues : 0, secureWarn: cs ? cs.secureWarn : 0, rebootNeeded: cs ? cs.rebootNeeded : 0, vmOsEol: cs ? cs.vmOsEol : 0,
      vcApplianceIssues: cs ? cs.vcApplianceIssues : 0, vcBackupIssues: cs ? cs.vcBackupIssues : 0, nicIssues: cs ? cs.nicIssues : 0, pathIssues: cs ? cs.pathIssues : 0, sensorIssues: cs ? cs.sensorIssues : 0, netDrift: cs ? cs.netDrift : 0,
      vmMemReclaim: cs ? cs.vmMemReclaim : 0, vmConnBad: cs ? cs.vmConnBad : 0, vmConsolidate: cs ? cs.vmConsolidate : 0, rightsizeOver: rs.over, reclaimVcpu: rs.reclaimVcpu, reclaimMemGb: rs.reclaimMemGb, rightsizeUnder: rs.under,
      servicesBad: svc.filter((x) => x.status === 'bad').length, servicesWarn: svc.filter((x) => x.status === 'warn').length },
    hardware,
    // 지난 24시간 인프라 구성 변경(vCenter·ESXi·서버 — compute/configChanges.js). 법인이 없으면 null
    changes: changeFacts(db, corps, at - DAY, at),
    schedule, oncall,
  };
}

/** 본문 — 사람이 읽는 여러 줄(text)은 모든 형식에 들어간다. */
export function buildDailyPayload(format, b, date) {
  const kinds = b.events.byKind.slice(0, 5).map((k) => `${KIND_LABEL[k.kind] || k.kind} ${k.n}`).join(' · ');
  const capParts = [b.capacity.clusterOver && `N+1 부족 ${b.capacity.clusterOver}`, b.capacity.clusterTight && `빠듯 ${b.capacity.clusterTight}`,
    b.capacity.datastoreHot && `데이터스토어 85%+ ${b.capacity.datastoreHot}`, b.capacity.datastoreInaccessible && `접근 불가 ${b.capacity.datastoreInaccessible}`, b.capacity.soon && `30일 안 가득 참 ${b.capacity.soon}`, b.capacity.clusterSoon && `30일 안 클러스터 N+1 초과 ${b.capacity.clusterSoon}`,
    b.capacity.maintLong && `유지보수 모드 ${b.capacity.maintLongDays}일 넘음 ${b.capacity.maintLong}`, b.capacity.clusterOvercommit && `과할당 클러스터 ${b.capacity.clusterOvercommit}`,
    b.capacity.clusterImbalanced && `쏠린 클러스터 ${b.capacity.clusterImbalanced}`].filter(Boolean);
  const c = b.compute || {};
  const cmpParts = [c.servicesBad && `문제 서비스 ${c.servicesBad}`, c.servicesWarn && `주의 서비스 ${c.servicesWarn}`,
    c.vcApplianceIssues && `vCenter 어플라이언스 이상 ${c.vcApplianceIssues}`, c.vcBackupIssues && `vCenter 파일 백업 실패·오래됨 ${c.vcBackupIssues}`, c.hwIssues && `하드웨어 경고 서버 ${c.hwIssues}`, c.sensorIssues && `vCenter 하드웨어 센서 경고 호스트 ${c.sensorIssues}`, c.nicIssues && `업링크 끊김·속도 다름 호스트 ${c.nicIssues}`, c.pathIssues && `스토리지 경로 끊긴 호스트 ${c.pathIssues}(멀티패스)`, c.netDrift && `네트워크 구성 다른 클러스터 ${c.netDrift}(포트그룹·VLAN)`,
    c.secureWarn && `보안 구성 주의 호스트 ${c.secureWarn}(SSH·Shell·NTP)`, c.rebootNeeded && `재부팅 필요 호스트 ${c.rebootNeeded}`,
    c.vmConnBad && `관리 연결 이상 VM ${c.vmConnBad}(고아·접근 불가)`, c.vmMemReclaim && `메모리 회수 중인 VM ${c.vmMemReclaim}(벌룬·스왑)`, c.vmConsolidate && `디스크 통합 필요 VM ${c.vmConsolidate}`,
    c.vmOsEol && `지원 끝난 OS VM ${c.vmOsEol}`,
    c.rightsizeUnder && `늘릴 VM ${c.rightsizeUnder}`, c.rightsizeOver && `줄일 VM ${c.rightsizeOver}(vCPU ${c.reclaimVcpu}·메모리 ${c.reclaimMemGb}GB 되찾음, 추정)`].filter(Boolean);
  const h = b.hardware;
  const hwParts = h ? [h.inletOverAllowed && `흡기 ${INLET_ALLOWED_MAX}°C 넘은 데이터센터 ${h.inletOverAllowed}(최고 ${h.inletMaxC}°C)`, h.bmcCriticalDevices && `BMC 위험 기록 서버 ${h.bmcCriticalDevices}`,
    h.refreshPast && `교체 기한 지난 서버 ${h.refreshPast}`, h.refreshSoon && `${h.refreshSoonDays}일 안 교체 기한 ${h.refreshSoon}`].filter(Boolean) : [];
  const g = b.changes;
  const chgParts = g ? Object.keys(CHANGE_CATS).filter((k) => g.byCat[k]).map((k) => `${CHANGE_CATS[k]} ${g.byCat[k]}`) : [];
  const chgRep = g?.repeats.length ? ` — 되풀이 재부팅 ${g.repeats.map((x) => `${x.name}(${x.n}번)`).join(', ')}` : '';
  const sch = [b.schedule.downtime && `점검 ${b.schedule.downtime}`, b.schedule.oncall && `당번 교대 ${b.schedule.oncall}`, b.schedule.cert && `인증서 만료 ${b.schedule.cert}`, b.schedule.lifecycle && `보증·EOL ${b.schedule.lifecycle}`].filter(Boolean);
  const lines = [
    `[아침 요약] ${date} · ${b.corps.length > 6 ? `${b.corps.slice(0, 6).join('·')} 외 ${b.corps.length - 6}` : b.corps.join('·') || '대상 법인 없음'}`,
    `- 진행 중 사건 ${b.incidents.open}건${b.incidents.unassigned ? `(담당 없음 ${b.incidents.unassigned})` : ''}`,
    `- 열린 이벤트 ${b.events.open}건${b.events.unacked ? `(미확인 ${b.events.unacked})` : ''}${kinds ? ` — ${kinds}${b.events.byKind.length > 5 ? ' …' : ''}` : ''}`,
    `- 지난 24시간: 발생 ${b.last24h.opened} · 복구 ${b.last24h.closed}`,
    `- 용량: ${capParts.length ? capParts.join(' · ') : '살펴볼 것 없음'}`,
    ...(b.compute ? [`- 컴퓨팅: ${cmpParts.length ? cmpParts.join(' · ') : '살펴볼 것 없음'}`] : []),
    ...(h ? [`- 하드웨어·환경(지난 24시간): ${hwParts.length ? hwParts.join(' · ') : '살펴볼 것 없음'}`] : []),
    ...(g ? [`- 구성 변경(지난 24시간): ${chgParts.length ? chgParts.join(' · ') : '없음'}${chgRep}`] : []),
    `- 앞으로 24시간: ${sch.length ? sch.join(' · ') : '예정 없음'}`,
    ...(b.oncall.length ? [`- 지금 당번: ${b.oncall.map((o) => `${o.corp} ${o.user}`).join(' · ')}`] : []),
  ];
  const text = lines.join('\n');
  if (format === 'slack' || format === 'teams') return { text };
  return { text, phase: 'daily', daily: { date, ...b } };
}

/** 분 주기 — 보낼 때가 된 채널에 요약을 대기열로 넣는다. 반환: 넣은 수. */
export function sendDailyBriefings(db, at = Date.now()) {
  let n = 0;
  for (const ch of db.prepare('SELECT * FROM notify_channels WHERE enabled = 1 AND daily_minute >= 0').all()) {
    let clock;
    try { clock = localClock(at, ch.daily_tz || 'Asia/Seoul'); } catch { continue; } // 시간대를 못 읽으면 건너뛴다
    if (ch.daily_last === clock.date || clock.minute < ch.daily_minute || clock.minute >= ch.daily_minute + SEND_WINDOW_MIN) continue;
    const payload = withLink(ch.format, buildDailyPayload(ch.format, dailyBriefing(db, channelCorps(db, ch), at), clock.date), portalLink(getPortalBase(db), routes.home()));
    tx(db, () => {
      db.prepare("INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, 'daily', ?, ?, ?)").run(ch.id, JSON.stringify(payload), at, at);
      db.prepare('UPDATE notify_channels SET daily_last = ? WHERE id = ?').run(clock.date, ch.id);
    });
    n += 1;
  }
  return n;
}

/** 미리보기 — 지금 보낸다면 나갈 본문(보내지 않는다). */
export function previewDaily(db, ch, at = Date.now()) {
  const tz = ch.daily_tz || 'Asia/Seoul';
  return buildDailyPayload(ch.format, dailyBriefing(db, channelCorps(db, ch), at), localClock(at, tz).date);
}
