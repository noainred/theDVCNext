// 이벤트 알림 — 중앙이 채널(웹훅)과 대상 법인·이벤트 종류를 정하고, 이벤트가 열리고 닫힐 때 보낸다.
//
//   대기열(notify_outbox)에 넣는 일은 이벤트를 쓰는 트랜잭션 안에서 하고, 실제 발송은 별도 주기 작업이 한다
//   — 엣지 보고 처리가 외부 웹훅 응답을 기다리지 않게. 발송은 건당 10초 시한, 실패하면 1·5·15·60분 뒤 다시(최대 5회).
//   웹훅 URL 은 비밀(토큰 포함)로 보고 API 응답에서는 가린다. 리다이렉트는 따라가지 않는다.
//   저장할 때는 AES-GCM 으로 암호화한다(문맥 notify:<채널 id> — 다른 채널 행으로 옮겨 쓸 수 없다).
import { KIND_LABEL } from '../edge/events.js';
import { GROWTH_MILESTONES } from '../incident/incidents.js';
import { tx } from '../db.js';
import { seal, open, keyFor } from '../auth/secretBox.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { getPortalBase, portalLink, withLink, routes } from './portalLink.js';
import { servicesForDevices, impactText } from '../service/impact.js';
import { busyVms, busyText, BUSY_KINDS } from '../vms/busy.js';

const urlAad = (id) => `notify:${id}`;
export const sealUrl = (db, id, url) => seal(keyFor(db), Buffer.from(url), urlAad(id));
/** 풀 수 없으면 null(서버 키가 바뀜·변조). */
export function openUrl(db, id, stored) {
  const b = open(keyFor(db), stored, urlAad(id));
  return b ? b.toString('utf8') : null;
}
/** 평문으로 남은 주소(이전 판)를 암호화한다. 이미 암호문(v1:)이면 그대로. */
export function sealLegacyUrls(db) {
  const rows = db.prepare("SELECT id, url FROM notify_channels WHERE url NOT LIKE 'v1:%'").all();
  if (!rows.length) return 0;
  db.exec('BEGIN');
  try {
    const up = db.prepare('UPDATE notify_channels SET url = ? WHERE id = ?');
    for (const r of rows) up.run(sealUrl(db, r.id, r.url), r.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return rows.length;
}

export const FORMATS = Object.freeze(['generic', 'slack', 'teams']);
export const EVENT_KINDS = Object.freeze(['down', 'stale', 'breach:cpu', 'breach:memory', 'breach:disk', 'breach:ready', 'breach:latency', 'hardware', 'cert', 'forecast', 'port', 'port_errors', 'check', 'slo', 'policy', 'agent', 'log', 'datastore', 'cluster', 'vcalarm', 'appliance', 'bmclog', 'group', 'service']);
const BACKOFF_MIN = [1, 5, 15, 60];
export const MAX_ATTEMPTS = 5;
export const SEND_TIMEOUT_MS = 10000;

/** 웹훅 URL 검증 — https 만(같은 장비의 시험용 http://127.0.0.1·localhost 만 예외), 계정 정보 금지, 2,000자 이하. */
export function urlProblem(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2000) return '웹훅 URL 을 입력하세요(2,000자 이하).';
  let u;
  try { u = new URL(raw.trim()); } catch { return '웹훅 URL 형식이 올바르지 않습니다.'; }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return '웹훅 URL 은 https:// 여야 합니다.';
  if (u.username || u.password) return 'URL 에 계정 정보를 넣지 마세요.';
  return null;
}

/** 가린 URL — 호스트만 보이고 경로·쿼리(토큰이 들어 있는 곳)는 감춘다. */
export function maskUrl(raw) {
  try { const u = new URL(raw); return `${u.protocol}//${u.host}/…`; } catch { return '…'; }
}

/** 아침 요약 시각 — 분(-1 = 끔) → 'HH:MM' 또는 ''. */
export const dailyAtText = (m) => (m == null || m < 0 ? '' : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);

/** plainUrl: 풀어 둔 주소(풀지 못했으면 null — 화면에 '읽을 수 없음'). */
export function channelOut(row, targets, plainUrl) {
  let kinds = [];
  try { kinds = JSON.parse(row.kinds); } catch { kinds = []; }
  return {
    id: row.id, name: row.name, format: row.format, url: plainUrl == null ? '(읽을 수 없음 — 서버 키 확인)' : maskUrl(plainUrl), urlReadable: plainUrl != null, targetAll: !!row.target_all, targetCorpIds: targets,
    kinds, tagFilter: row.tag_filter || '', onOpen: !!row.on_open, onClose: !!row.on_close, groupIncidents: row.group_incidents !== 0, ratePerMin: row.rate_per_min ?? 20, escalateMin: row.escalate_min ?? 0, dailyAt: dailyAtText(row.daily_minute), dailyTz: row.daily_tz || 'Asia/Seoul', enabled: !!row.enabled, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** 이벤트 값의 단위 — 디스크 지연은 ms, 인증서는 남은 일, 나머지는 %. */
export const valueUnit = (kind) => (kind === 'breach:latency' ? 'ms' : kind === 'cert' || kind === 'forecast' ? '일' : kind === 'port' || kind === 'check' || kind === 'appliance' ? '개' : kind === 'port_errors' || kind === 'log' || kind === 'vcalarm' || kind === 'bmclog' ? '건' : '%');

/** 사건 담당자 이름(없으면 null) — 알림 본문에 '담당 X' 로 붙인다(당번 자동 지정 포함). */
/** 영향 서비스(이 장비에 걸린 서비스 — ESXi 위 VM · vCenter 의 VM · service 태그) — 본문 한 줄과 json 필드. */
function withServices(db, ev, corpId, deviceId, at) {
  const list = servicesForDevices(db, corpId, [deviceId], at);
  ev.services = impactText(list);
  ev.serviceList = list.map((x) => ({ id: x.id, name: x.name, key: x.key, tier: x.tier }));
}

/** 바쁜 VM(ESXi 호스트의 CPU·준비율·메모리 이벤트만, 마지막 표본) — 본문 한 줄과 json 필드. vms/busy.js */
function withBusy(db, ev, deviceId) {
  if (ev.deviceType !== 'esxi_host' || !BUSY_KINDS[ev.kind]) return;
  const list = busyVms(db, deviceId, ev.kind);
  ev.busy = busyText(list);
  ev.busyList = list.map((v) => ({ name: v.name, pct: v.pct, used: v.used, unit: v.unit, sampledAt: v.at }));
}

function assigneeOf(db, incidentId) {
  if (!incidentId) return null;
  return db.prepare('SELECT u.username FROM incidents i JOIN users u ON u.id = i.assignee_id WHERE i.id = ?').get(incidentId)?.username ?? null;
}

/** 알림 본문 — 형식별. 사람이 읽는 한 줄(text)은 모든 형식에 들어간다. */
export function buildPayload(format, phase, ev) {
  const what = KIND_LABEL[ev.kind] || ev.kind;
  const u = valueUnit(ev.kind);
  const val = ev.value == null || ev.kind === 'forecast' ? '' // 예고는 내용(detail)에 날수·지금 값이 다 들어 있다
    : ev.kind === 'cert' ? ` 남은 ${ev.value}일${ev.threshold != null ? `(경고 ${ev.threshold}일)` : ''}`
      : ` ${ev.value}${u}${ev.threshold != null ? `(임계 ${ev.threshold}${u})` : ''}`;
  const tag = phase === 'escalate' ? `미확인 ${ev.unackedMin}분` : phase === 'open' ? (ev.flap ? '플래핑' : '발생') : '복구';
  const flapNote = ev.flap ? ` · ${ev.flap.windowMin}분 동안 ${ev.flap.count}번 열림 — 잦아들 때까지 이 장비의 같은 알림을 멈춥니다` : '';
  const head = phase === 'test' ? '[시험] The DVC Next 알림 채널 시험 발송입니다.'
    : `[${tag}] ${ev.corpCode} ${ev.deviceName} — ${what}${val}${ev.detail ? ` · ${ev.detail}` : ''}${ev.services && phase !== 'close' ? ` · 영향 서비스 ${ev.services}` : ''}${ev.busy && phase !== 'close' ? ` · 바쁜 VM(마지막 표본) ${ev.busy}` : ''}${ev.assignee && phase !== 'close' ? ` · 담당 ${ev.assignee}` : ''}${flapNote}`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return {
    text: head, phase,
    event: phase === 'test' ? null : {
      id: ev.id, kind: ev.kind, corp: ev.corpCode, device: ev.deviceName, deviceType: ev.deviceType,
      startedAt: ev.startedAt, endedAt: ev.endedAt ?? null, value: ev.value ?? null, threshold: ev.threshold ?? null, detail: ev.detail || '', assignee: ev.assignee ?? null, flapping: ev.flap || null,
      services: ev.serviceList || [], busyVms: ev.busyList || [],
    },
  };
}

/** SLO 상태 알림 본문 — phase: open(나빠짐) · close(회복) */
export function buildSloPayload(format, phase, s) {
  const st = { breached: '목표 미달', at_risk: '위험', ok: '정상' }[s.status] || s.status;
  const budget = s.budgetRemaining == null ? '' : s.budgetRemaining < 0 ? ` · 오류 예산 초과 ${Math.round(-s.budgetRemaining * 100)}%` : ` · 오류 예산 ${Math.round(s.budgetRemaining * 100)}% 남음`;
  const head = `[SLO ${phase === 'open' ? st : '회복'}] ${s.corpCode} ${s.name} — 가용성 ${s.availability ?? '—'}% (목표 ${s.target}% / ${s.windowDays}일)${budget}${s.burn6h != null ? ` · 6시간 소진 ${s.burn6h}×` : ''}`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return { text: head, phase: phase === 'open' ? 'slo_open' : 'slo_close', slo: { id: s.sloId ?? null, serviceId: s.serviceId ?? null, name: s.name, corp: s.corpCode, status: s.status, availability: s.availability, target: s.target, windowDays: s.windowDays, budgetRemaining: s.budgetRemaining, burn1h: s.burn1h, burn6h: s.burn6h } };
}

/** SLO 상태 변화를 대기열에 넣는다(이벤트가 아니므로 event_id 없음). 장비 SLO(sloId)·서비스 SLO(serviceId) 둘 다. */
export function enqueueSlo(db, corpId, phase, s, at = Date.now()) {
  const ins = db.prepare('INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)');
  const link = portalLink(getPortalBase(db), s.serviceId ? routes.service(s.serviceId) : routes.slo(corpId, s.sloId)); // 서비스 SLO 는 서비스 상세로
  let n = 0;
  for (const c of matchingChannels(db, corpId, 'slo', phase)) { ins.run(c.id, phase, JSON.stringify(withLink(c.format, buildSloPayload(c.format, phase, s), link)), at, at); n += 1; }
  return n;
}

/** 묶음 감시 알림 본문 — phase: open(발생) · close(복구). g = 감시·묶음 정보(groupmon/groupMonitors.js). */
export function buildGroupPayload(format, phase, g) {
  const what = `${g.metricLabel || g.metric} ${g.agg === 'max' ? '최대' : '평균'}`;
  const val = g.value == null ? '—' : `${g.value}${g.unit}`;
  const head = phase === 'open'
    ? `[묶음 감시 발생] ${g.group} — ${what} ${val} (임계 ${g.op} ${g.threshold}${g.unit}, ${g.forMinutes}분 이어짐) · 감시 '${g.name}'`
    : `[묶음 감시 복구] ${g.group} — ${what} ${val} (임계 ${g.op} ${g.threshold}${g.unit}) · 감시 '${g.name}'${g.minutes != null ? ` · ${g.minutes}분 동안 울림` : ''}${g.peak != null ? ` · 가장 나쁜 값 ${g.peak}${g.unit}` : ''}`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return {
    text: head, phase: phase === 'open' ? 'group_open' : 'group_close',
    group: { monitorId: g.monitorId, monitor: g.name, group: g.group, corp: g.corpCode, datacenterId: g.datacenterId ?? null, type: g.type ?? null, metric: g.metric, agg: g.agg, op: g.op, threshold: g.threshold, forMinutes: g.forMinutes, value: g.value ?? null, peak: g.peak ?? null, since: g.since ?? null },
  };
}

/** 묶음 감시 변화를 대기열에 넣는다(event_id 없음). 링크는 그 묶음을 장비별로 펼친 지표 탐색. */
export function enqueueGroup(db, corpId, phase, g, at = Date.now()) {
  const ins = db.prepare('INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)');
  const link = portalLink(getPortalBase(db), routes.explore({ metric: g.metric, by: 'device', agg: g.agg, range: '6h', corpId, datacenterId: g.datacenterId, type: g.type || g.typeFilter }));
  let n = 0;
  for (const c of matchingChannels(db, corpId, 'group', phase)) { ins.run(c.id, phase, JSON.stringify(withLink(c.format, buildGroupPayload(c.format, phase, g), link)), at, at); n += 1; }
  return n;
}

/** 서비스 상태 알림 본문 — open: 알림 기준(문제 또는 주의부터)에 닿음 · close: 기준 아래로. s = { id, key, name, corpCode, tier, status, reason, minutes? } */
export function buildServicePayload(format, phase, s) {
  const st = { bad: '문제', warn: '주의', ok: '정상' }[s.status] || s.status;
  const head = phase === 'open'
    ? `[서비스 ${st}] ${s.corpCode} ${s.name}${s.tier === 1 ? '(핵심)' : ''}${s.reason ? ` — ${s.reason}` : ''}`
    : `[서비스 복구] ${s.corpCode} ${s.name} — 지금 ${st}${s.minutes != null ? ` · ${s.minutes}분 동안 알림 기준 넘음` : ''}`;
  if (format === 'slack' || format === 'teams') return { text: head.slice(0, 1500) };
  return { text: head.slice(0, 1500), phase: phase === 'open' ? 'service_open' : 'service_close', service: { id: s.id, key: s.key, name: s.name, corp: s.corpCode, tier: s.tier, status: s.status, reason: s.reason || null, minutes: s.minutes ?? null } };
}

/** 서비스 상태 변화를 대기열에 넣는다(event_id 없음). */
export function enqueueService(db, corpId, phase, s, at = Date.now()) {
  const ins = db.prepare('INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)');
  const link = portalLink(getPortalBase(db), routes.service(s.id));
  let n = 0;
  for (const c of matchingChannels(db, corpId, 'service', phase)) { ins.run(c.id, phase, JSON.stringify(withLink(c.format, buildServicePayload(c.format, phase, s), link)), at, at); n += 1; }
  return n;
}

/** 정책 위반 알림 본문 — 법인 단위 요약. */
export function buildPolicyPayload(format, phase, v) {
  const head = phase === 'open'
    ? `[정책 위반] ${v.corpCode} — 새로 위반한 장비 ${v.deviceCount}대(위반 중 전체 ${v.total}대)${v.text ? ` · ${v.text}` : ''}`
    : `[정책 위반 해소] ${v.corpCode} — ${v.deviceCount}대가 모든 정책을 지킴(위반 중 남은 ${v.total}대)`;
  if (format === 'slack' || format === 'teams') return { text: head.slice(0, 1500) };
  return { text: head.slice(0, 1500), phase: phase === 'open' ? 'policy_open' : 'policy_close', policy: { corp: v.corpCode, deviceCount: v.deviceCount, total: v.total, policies: v.policies } };
}

/** 정책 위반 변화를 대기열에 넣는다(event_id 없음). */
export function enqueuePolicy(db, corpId, phase, v, at = Date.now()) {
  const ins = db.prepare('INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)');
  const link = portalLink(getPortalBase(db), routes.policy(corpId));
  let n = 0;
  for (const c of matchingChannels(db, corpId, 'policy', phase)) { ins.run(c.id, phase, JSON.stringify(withLink(c.format, buildPolicyPayload(c.format, phase, v), link)), at, at); n += 1; }
  return n;
}

/** 엣지 연결 알림 본문 — open: 끊김 · close: 다시 연결. */
export function buildAgentPayload(format, phase, a) {
  const head = phase === 'open'
    ? `[엣지 끊김] ${a.corpCode} ${a.name} — 마지막 접속 ${new Date(a.lastSeenAt).toISOString().replace('T', ' ').slice(0, 16)} UTC. 이 엣지가 수집하는 장비는 곧 '보고 끊김' 이 됩니다.`
    : `[엣지 연결 복구] ${a.corpCode} ${a.name}${a.version ? ` (버전 ${a.version})` : ''}`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return { text: head, phase: phase === 'open' ? 'agent_open' : 'agent_close', agent: { id: a.id, name: a.name, corp: a.corpCode, lastSeenAt: a.lastSeenAt, version: a.version || null } };
}

/** 엣지 연결 변화를 대기열에 넣는다(event_id 없음). */
export function enqueueAgent(db, corpId, phase, a, at = Date.now()) {
  const ins = db.prepare('INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)');
  const link = portalLink(getPortalBase(db), routes.agents());
  let n = 0;
  for (const c of matchingChannels(db, corpId, 'agent', phase)) { ins.run(c.id, phase, JSON.stringify(withLink(c.format, buildAgentPayload(c.format, phase, a), link)), at, at); n += 1; }
  return n;
}

/** 사건 알림 본문 — 확대(grow)·전부 복구(close). */
export function buildIncidentPayload(format, phase, inc) {
  const kinds = Object.entries(inc.byKind).map(([k, n]) => `${KIND_LABEL[k] || k} ${n}`).join(', ');
  const head = phase === 'grow'
    ? `[사건 확대] ${inc.corpCode}${inc.dcCode ? ` ${inc.dcCode}` : ''} 사건 #${inc.id} — 이벤트 ${inc.eventCount}건 · 장비 ${inc.deviceCount}대 (${kinds})`
    : `[사건 복구] ${inc.corpCode}${inc.dcCode ? ` ${inc.dcCode}` : ''} 사건 #${inc.id} — 이벤트 ${inc.eventCount}건 · 장비 ${inc.deviceCount}대 모두 복구`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return { text: head, phase: phase === 'grow' ? 'incident_grow' : 'incident_close', incident: { id: inc.id, corp: inc.corpCode, datacenter: inc.dcCode, eventCount: inc.eventCount, deviceCount: inc.deviceCount, byKind: inc.byKind } };
}

/** 사건 단위로 종류를 넓혀 고른 채널이 이 이벤트 종류 자체는 받지 않는 경우(태그 채널은 이벤트 단위로 보내므로 건너뜀). */
function kindsMismatch(c, kind) {
  let kinds = [];
  try { kinds = JSON.parse(c.kinds); } catch { kinds = []; }
  return kinds.length > 0 && !kinds.includes(kind);
}

/** 채널의 태그 범위 → 판정 함수(없으면 null). 못 읽는 필터는 아무것도 맞지 않게(넓히지 않는다). */
function tagMatcher(c) {
  if (!c.tag_filter) return null;
  const tf = parseTagFilter(c.tag_filter);
  return tf.error ? () => false : (tags) => matchTags(tags, tf.terms);
}

/**
 * 보낼 채널 — tags: 이벤트 장비의 태그(장비 이벤트만). 태그 범위가 있는 채널은 장비 이벤트만 받는다(SLO·정책 요약은 tags 가 null 이라 빠짐).
 */
function matchingChannels(db, corpId, kind, phase, tags = null) {
  const rows = db.prepare('SELECT * FROM notify_channels WHERE enabled = 1').all();
  return rows.filter((c) => channelMismatch(db, c, corpId, kind, phase, tags) === null);
}

/**
 * 채널이 이 알림을 받지 않는 이유(한국어) — 받으면 null. 발송(matchingChannels)과 경로 미리보기가 같은 판정을 쓴다.
 * 켜짐 여부는 보지 않는다(부르는 쪽이 따로 본다).
 */
export function channelMismatch(db, c, corpId, kind, phase, tags = null) {
  const tm = tagMatcher(c);
  if (tm && (tags === null || !tm(tags))) return `태그 범위(${c.tag_filter}) 밖`;
  if (phase === 'open' && !c.on_open) return '발생 알림을 끔';
  if (phase === 'close' && !c.on_close) return '복구 알림을 끔';
  let kinds = [];
  try { kinds = JSON.parse(c.kinds); } catch { kinds = []; }
  const want = Array.isArray(kind) ? kind : [kind];
  if (kinds.length && !want.some((k) => kinds.includes(k))) return '이 이벤트 종류를 받지 않음';
  if (!c.target_all && !db.prepare('SELECT 1 FROM notify_targets WHERE channel_id = ? AND corp_id = ?').get(c.id, corpId)) return '대상 법인이 아님';
  return null;
}

/**
 * 이벤트 발생·복구를 대기열에 넣는다 — 이벤트를 쓴 트랜잭션 안에서 부른다.
 * changes: [{ eventId, phase, incident?: { incidentId, count }, incidentClosed? }]
 * 사건 묶기 채널(group_incidents): 사건의 첫 알림만 이벤트로 보내고, 그 뒤는 이벤트 수가 GROWTH_MILESTONES 에 닿을 때 '사건 확대',
 *   사건이 모두 복구되면 한 번 '사건 복구'(이벤트 1건짜리 사건이면 예전 복구 문구 그대로). 알린 적 없는 사건(모두 무음)은 복구도 알리지 않는다.
 */
export function enqueueEvents(db, changes, at = Date.now()) {
  if (!changes.length) return 0;
  const get = db.prepare(
    `SELECT e.*, d.name AS device_name, d.type AS device_type, d.tags AS device_tags, c.code AS corp_code FROM events e
       JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id WHERE e.id = ?`,
  );
  const ins = db.prepare("INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  const incRow = db.prepare('SELECT * FROM incidents WHERE id = ?');
  const base = getPortalBase(db);
  let n = 0;
  for (const ch of changes) {
    // 플래핑 — 첫 판정(open, first)만 이벤트 단위로 한 번 알리고, 그 뒤 열림·닫힘은 보내지 않는다(기록·사건은 그대로).
    if (ch.flap && !(ch.phase === 'open' && ch.flap.first)) continue;
    const e = get.get(ch.eventId);
    if (!e) continue;
    const ev = {
      id: e.id, kind: e.kind, corpCode: e.corp_code, deviceName: e.device_name, deviceType: e.device_type,
      startedAt: e.started_at, endedAt: e.ended_at, value: e.value, threshold: e.threshold, detail: e.detail,
    };
    const inc = e.incident_id ? incRow.get(e.incident_id) : null;
    if (ch.phase === 'open' && inc) ev.assignee = assigneeOf(db, inc.id);
    if (ch.phase === 'open') { withServices(db, ev, e.corp_id, e.device_id, at); withBusy(db, ev, e.device_id); }
    if (ch.flap) {
      ev.flap = { count: ch.flap.count, windowMin: ch.flap.windowMin };
      for (const c of matchingChannels(db, e.corp_id, e.kind, 'open', colToTags(e.device_tags))) {
        ins.run(c.id, e.id, 'open', JSON.stringify(withLink(c.format, buildPayload(c.format, 'open', ev), portalLink(base, routes.event(e.corp_id, e.id)))), at, at);
        n += 1;
      }
      continue;
    }
    let incFirst = false;
    if (inc && ch.phase === 'open') {
      incFirst = inc.notified_count === 0;
      db.prepare('UPDATE incidents SET notified_count = notified_count + 1 WHERE id = ?').run(inc.id);
    }
    const grow = inc && ch.phase === 'open' && !incFirst && GROWTH_MILESTONES.includes(ch.incident?.count); // 붙을 때의 순번(같은 보고 안 여러 건이 모두 확대로 세지 않게)
    const incClose = inc && ch.phase === 'close' && ch.incidentClosed && (inc.notified_count > 0);
    let incInfo = null;
    const incidentInfo = () => {
      if (incInfo) return incInfo;
      const rows = db.prepare('SELECT kind, device_id FROM events WHERE incident_id = ?').all(inc.id);
      const byKind = {};
      for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
      const dc = inc.datacenter_id ? db.prepare('SELECT code FROM datacenters WHERE id = ?').get(inc.datacenter_id)?.code : null;
      incInfo = { id: inc.id, corpCode: e.corp_code, dcCode: dc, eventCount: rows.length, deviceCount: new Set(rows.map((r) => r.device_id)).size, byKind };
      return incInfo;
    };
    const tags = colToTags(e.device_tags);
    for (const c of matchingChannels(db, e.corp_id, inc && (grow || incClose) ? Object.keys(incidentInfo().byKind) : e.kind, ch.phase, tags)) {
      let payload = null;
      let incidentLevel = false; // 사건 단위 알림(확대·여러 건 복구) — 링크는 사건 화면으로
      // 태그 범위 채널은 사건으로 묶지 않고 이벤트마다 보낸다 — 사건의 첫 이벤트가 그 채널 범위 밖일 수 있어서(넘치면 속도 제한이 묶음으로 바꾼다).
      if (!c.group_incidents || !inc || c.tag_filter) {
        if (c.tag_filter && inc && (grow || incClose) && kindsMismatch(c, e.kind)) continue;
        payload = buildPayload(c.format, ch.phase, ev);
      }
      else if (ch.phase === 'open') {
        if (incFirst) payload = buildPayload(c.format, 'open', ev);
        else if (grow) { payload = buildIncidentPayload(c.format, 'grow', incidentInfo()); incidentLevel = true; }
      } else if (incClose) {
        incidentLevel = incidentInfo().eventCount !== 1;
        payload = incidentLevel ? buildIncidentPayload(c.format, 'close', incidentInfo()) : buildPayload(c.format, 'close', ev);
      }
      if (!payload) continue;
      // 사건 단위 알림은 사건 화면으로, 나머지는 그 이벤트의 대응 가이드로.
      const link = portalLink(base, incidentLevel ? routes.incident(e.corp_id, inc.id) : routes.event(e.corp_id, e.id));
      ins.run(c.id, e.id, ch.phase, JSON.stringify(withLink(c.format, payload, link)), at, at);
      n += 1;
    }
  }
  return n;
}

export async function postWebhook(url, payload, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  try { await res.arrayBuffer(); } catch { /* 본문은 쓰지 않는다 */ }
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
}

/** 발송 오류를 사람이 읽을 한 줄로 — fetch 의 'fetch failed' 대신 원인 코드(ECONNREFUSED 등)를 보인다. */
export function errorText(e) {
  if (e?.name === 'TimeoutError') return `${SEND_TIMEOUT_MS}ms 응답 없음`;
  const c = e?.cause;
  const code = c?.code || c?.errors?.[0]?.code || (c?.message ? c.message.slice(0, 60) : null);
  return String(code ? `연결 실패(${code})` : e?.message || '오류').slice(0, 200);
}

/** 기한이 된 대기열을 보낸다. 재진입하지 않는다(진행 중이면 바로 돌아간다). */
let running = false;
export const RATE_WINDOW_MS = 60000;

/** 묶음 알림 본문 — 넘친 알림의 첫 줄들을 모은다. */
export function buildDigestPayload(format, rows) {
  // 첫 줄만 — 링크 줄(포탈에서 보기)은 묶음에 옮기지 않는다.
  const heads = rows.map((r) => { try { return String(JSON.parse(r.payload).text || '').split('\n')[0]; } catch { return ''; } }).filter(Boolean);
  const open = rows.filter((r) => r.phase === 'open' || r.phase === 'grow').length;
  const close = rows.filter((r) => r.phase === 'close').length;
  const sample = heads.slice(0, 5).map((h) => `- ${h.slice(0, 200)}`).join('\n');
  const head = `[알림 묶음] 1분 안에 보낼 알림이 채널 한도를 넘어 ${rows.length}건을 한 번에 보냅니다(발생 ${open} · 복구 ${close} · 기타 ${rows.length - open - close}).`
    + `${sample ? `\n${sample}` : ''}${heads.length > 5 ? `\n… 외 ${heads.length - 5}건 — 전체는 포탈 이벤트·사건 화면에서 보세요.` : ''}`;
  if (format === 'slack' || format === 'teams') return { text: head };
  return { text: head, phase: 'digest', digest: { count: rows.length, open, close, items: heads.slice(0, 50) } };
}

/**
 * 채널 속도 제한 — 지난 1분에 보낸 수 + 이번에 보낼 수가 rate_per_min 을 넘으면, 한도 1건을 남기고 나머지를 한 건의 '묶음' 으로 바꾼다.
 * 묶인 원래 건은 status 'merged'(재시도 대상 아님). rate_per_min 0 = 제한 없음.
 */
export function collapseOverflow(db, at = Date.now()) {
  let merged = 0;
  let link;
  for (const c of db.prepare('SELECT id, format, rate_per_min FROM notify_channels WHERE rate_per_min > 0').all()) {
    const recent = db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND status = 'sent' AND sent_at >= ?").get(c.id, at - RATE_WINDOW_MS).n;
    const due = db.prepare("SELECT id, phase, payload FROM notify_outbox WHERE channel_id = ? AND status = 'pending' AND attempts = 0 AND next_at <= ? ORDER BY next_at, id").all(c.id, at);
    const budget = c.rate_per_min - recent;
    // 한도가 이미 찼으면 묶지 않고 기다린다(발송 쪽이 건너뜀) — 창이 비면 그때 한 번에 묶는다(5초마다 묶음이 쌓이지 않게).
    if (budget <= 0 || due.length <= budget) continue;
    // 한도 안에서 앞 건은 그대로 보내고(budget - 1), 나머지는 묶음 1건으로.
    const rest = due.slice(budget - 1);
    if (rest.length < 2) continue;
    const upd = db.prepare("UPDATE notify_outbox SET status = 'merged', last_error = '묶음 알림으로 보냄' WHERE id = ?");
    for (const r of rest) upd.run(r.id);
    db.prepare("INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, 'digest', ?, ?, ?)")
      .run(c.id, JSON.stringify(withLink(c.format, buildDigestPayload(c.format, rest), link ??= portalLink(getPortalBase(db), routes.events()))), at, at);
    merged += rest.length;
  }
  return merged;
}

export async function deliverDue(db, { at = Date.now(), batch = 20, fetchImpl = fetch } = {}) {
  if (running) return { skipped: true };
  running = true;
  let sent = 0; let failed = 0;
  try {
    tx(db, () => collapseOverflow(db, at));
    // 채널별 남은 한도(제한 있는 채널만) — 다 쓴 채널은 이번 회차 조회에서 빼서 다른 채널을 막지 않게 한다.
    const budget = new Map(db.prepare('SELECT id, rate_per_min FROM notify_channels WHERE rate_per_min > 0').all().map((c) => [c.id,
      c.rate_per_min - db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND status = 'sent' AND sent_at >= ?").get(c.id, at - RATE_WINDOW_MS).n]));
    const full = [...budget].filter(([, n]) => n <= 0).map(([id]) => id);
    const rows = db.prepare(
      `SELECT o.*, c.url FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id
        WHERE o.status = 'pending' AND o.next_at <= ?${full.length ? ` AND o.channel_id NOT IN (${full.map(() => '?').join(',')})` : ''} ORDER BY o.next_at LIMIT ?`,
    ).all(at, ...full, batch);
    const downChannels = new Set();
    for (const o of rows) {
      // 이번 회차에 이미 실패한 채널의 나머지 건은 건너뛴다(죽은 웹훅 하나가 회차를 시한 × N 만큼 붙잡지 않게).
      if (downChannels.has(o.channel_id)) continue;
      if (budget.has(o.channel_id)) {
        if (budget.get(o.channel_id) <= 0) continue;
        budget.set(o.channel_id, budget.get(o.channel_id) - 1);
      }
      try {
        const url = openUrl(db, o.channel_id, o.url);
        if (url == null) throw new Error('웹훅 주소를 풀 수 없음(서버 키 확인)');
        await postWebhook(url, JSON.parse(o.payload), fetchImpl);
        db.prepare("UPDATE notify_outbox SET status = 'sent', attempts = attempts + 1, sent_at = ?, last_error = '' WHERE id = ?").run(at, o.id);
        sent += 1;
      } catch (e) {
        downChannels.add(o.channel_id);
        const attempts = o.attempts + 1;
        const msg = errorText(e);
        if (attempts >= MAX_ATTEMPTS) db.prepare("UPDATE notify_outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?").run(attempts, msg, o.id);
        else db.prepare('UPDATE notify_outbox SET attempts = ?, last_error = ?, next_at = ? WHERE id = ?').run(attempts, msg, Date.now() + BACKOFF_MIN[attempts - 1] * 60000, o.id);
        failed += 1;
      }
    }
  } finally { running = false; }
  return { sent, failed };
}

/** 30일 지난 발송 기록 정리(보낸 것·최종 실패만). */
export function pruneOutbox(db, at = Date.now()) {
  return db.prepare("DELETE FROM notify_outbox WHERE id IN (SELECT id FROM notify_outbox WHERE status != 'pending' AND created_at < ? LIMIT 5000)")
    .run(at - 30 * 24 * 3600 * 1000).changes;
}

export const ESCALATE_LOOKBACK_MS = 24 * 3600000;
const ESCALATE_PER_RUN = 100;

/**
 * 미확인 재알림 — 채널의 escalate_min(분)이 지나도록 아무도 '확인' 하지 않고 열려 있는 이벤트를 그 채널로 한 번 더 보낸다(이벤트·채널당 한 번).
 *   대상: 무음 아님 · 확인 안 됨 · 열린 지 escalate_min 이상 · 최근 24시간 안에 열림(재알림을 켠 순간 옛 이벤트가 한꺼번에 나가지 않게) ·
 *         채널의 대상 법인·이벤트 종류에 맞음. 발생·복구 알림을 끈 채널도 재알림만 받을 수 있다(관리자용 채널).
 *   사건 묶기 채널은 사건마다 한 번만(같은 사건의 다른 이벤트를 이미 재알림했으면 건너뜀).
 * 한 번에 채널당 100건까지. 대기열에 넣는 것까지만 하고 발송은 deliverDue 가 한다(속도 제한도 그대로 적용).
 */
export function escalateUnacked(db, at = Date.now()) {
  const chans = db.prepare('SELECT * FROM notify_channels WHERE enabled = 1 AND escalate_min > 0').all();
  if (!chans.length) return 0;
  const ins = db.prepare("INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, ?, 'escalate', ?, ?, ?)");
  const mark = db.prepare('INSERT OR IGNORE INTO event_escalations (event_id, channel_id, sent_at) VALUES (?, ?, ?)');
  const base = getPortalBase(db);
  return tx(db, () => {
    let n = 0;
    for (const c of chans) {
      let kinds = [];
      try { kinds = JSON.parse(c.kinds); } catch { kinds = []; }
      const kindSql = kinds.length ? ` AND e.kind IN (${kinds.map(() => '?').join(',')})` : '';
      const corpSql = c.target_all ? '' : ' AND e.corp_id IN (SELECT corp_id FROM notify_targets WHERE channel_id = ?)';
      const rows = db.prepare(
        `SELECT e.*, d.name AS device_name, d.type AS device_type, d.tags AS device_tags, co.code AS corp_code FROM events e
           JOIN devices d ON d.id = e.device_id JOIN corporations co ON co.id = e.corp_id
          WHERE e.ended_at IS NULL AND e.acked_at IS NULL AND e.muted = 0 AND e.suppressed_by IS NULL AND e.started_at <= ? AND e.started_at >= ?${kindSql}${corpSql}
            AND NOT EXISTS (SELECT 1 FROM event_escalations x WHERE x.event_id = e.id AND x.channel_id = ?)
          ORDER BY e.started_at LIMIT ?`,
      ).all(at - c.escalate_min * 60000, at - ESCALATE_LOOKBACK_MS, ...kinds, ...(c.target_all ? [] : [c.id]), c.id, ESCALATE_PER_RUN);
      const tm = tagMatcher(c);
      const doneInc = new Set();
      if (c.group_incidents) {
        for (const r of db.prepare('SELECT DISTINCT e.incident_id FROM event_escalations x JOIN events e ON e.id = x.event_id WHERE x.channel_id = ? AND e.incident_id IS NOT NULL AND x.sent_at >= ?').all(c.id, at - ESCALATE_LOOKBACK_MS * 2)) doneInc.add(r.incident_id);
      }
      for (const e of rows) {
        if (tm && !tm(colToTags(e.device_tags))) continue; // 태그 범위 밖 — 표시도 하지 않는다(나중에 태그가 바뀌면 대상이 될 수 있게)
        mark.run(e.id, c.id, at);
        if (c.group_incidents && e.incident_id) {
          if (doneInc.has(e.incident_id)) continue;
          doneInc.add(e.incident_id);
        }
        const ev = {
          id: e.id, kind: e.kind, corpCode: e.corp_code, deviceName: e.device_name, deviceType: e.device_type, startedAt: e.started_at, endedAt: null,
          value: e.value, threshold: e.threshold, detail: e.detail, unackedMin: Math.floor((at - e.started_at) / 60000), assignee: assigneeOf(db, e.incident_id),
        };
        withServices(db, ev, e.corp_id, e.device_id, at); withBusy(db, ev, e.device_id);
        ins.run(c.id, e.id, JSON.stringify(withLink(c.format, buildPayload(c.format, 'escalate', ev), portalLink(base, routes.event(e.corp_id, e.id)))), at, at);
        n += 1;
      }
    }
    return n;
  });
}
