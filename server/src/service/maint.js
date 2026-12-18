// 서비스 점검 시간 — 따로 표를 두지 않고 점검 시간(downtimes · 반복 일정 downtime_schedules)을 그대로 쓴다.
//
//   서비스에 걸린 점검 = 법인 전체 점검 · 또는 태그 범위에 service 태그 조건(긍정)이 있고, 그 범위가 서비스 태그 service:<key> 에 맞는 것
//   ('service:shop' · 'service:*' · 'service:shop -env:dev'). 'env:prod' 처럼 service 조건이 없는 범위, 'service:shop env:prod' 처럼
//   서비스 태그만으로는 맞지 않는 범위는 서비스 점검이 아니다(그 장비만 무음).
//   서비스 상세에서 정하면 태그 범위 'service:<key>' 인 점검 시간을 만든다 → 구성원 장비(태그 service:<key>)의 알림도 기존 규칙대로 무음.
//   VM 은 장비가 아니어서 이벤트가 없고, 호스트는 여러 서비스가 함께 쓰므로 서비스 점검으로 무음이 되지 않는다.
//
//   효과(판정은 그대로 — 점검 중에도 문제는 문제로 보인다):
//     · 서비스 상태 알림을 열지 않는다(history.js alertStates — 끝난 뒤에도 기준을 넘고 있으면 그때 연다)
//     · 상태 기록 구간에 점검 표시(service_status_seg.maint = 1)
//     · 서비스 SLO·주간 리포트 가용률에서 그 시간을 뺀다(slo.js msIn — Datadog SLO 의 'status correction' 과 같은 뜻).
//       기록 시점에 걸려 있던 점검을 적어 두므로, 점검 시간을 나중에 지우거나 반복 일정을 바꿔도 지난 가용률은 바뀌지 않는다.
import { activeDowntimes } from '../monitor/downtime.js';
import { matchTags, parseTagFilter } from '../tags.js';
import { scheduleText } from '../monitor/schedule.js';

const DAY = 86400000;
export const UPCOMING_DAYS = 30;
export const RECENT_DAYS = 7;

const hasServiceTerm = (terms) => terms.some((t) => !t.neg && (t.tag !== undefined ? t.tag.startsWith('service:') : t.key === 'service'));

/** 점검 시간(terms 를 풀어 둔 것, activeDowntimes 모양)이 서비스 key 에 걸리는가 → 'corp' | 'service' | null */
export function maintScope(d, key) {
  if (d.device_id) return null;
  if (!d.terms) return 'corp';
  return hasServiceTerm(d.terms) && matchTags([`service:${key}`], d.terms) ? 'service' : null;
}

/** 걸린 것 중 가장 늦게 끝나는 것 → { until, reason, downtimeId, scope } | null */
export function maintOf(key, downtimes) {
  let hit = null;
  for (const d of downtimes) {
    const scope = maintScope(d, key);
    if (scope && (!hit || d.ends_at > hit.until)) hit = { until: d.ends_at, reason: d.reason || '', downtimeId: d.id, scope };
  }
  return hit;
}

/** 서비스 목록(id, corpId|corp_id, key) → Map(id → 점검 정보) — 점검 중인 서비스만. 법인마다 점검 시간을 한 번 읽는다. */
export function serviceMaintMap(db, services, at = Date.now()) {
  const out = new Map();
  const byCorp = new Map();
  for (const s of services) {
    const c = s.corpId ?? s.corp_id;
    if (!byCorp.has(c)) byCorp.set(c, []);
    byCorp.get(c).push(s);
  }
  for (const [corpId, list] of byCorp) {
    const dts = activeDowntimes(db, corpId, at);
    if (!dts.length) continue;
    for (const s of list) {
      const m = maintOf(s.key, dts);
      if (m) out.set(s.id, m);
    }
  }
  return out;
}

const termsOf = (tf) => (tf ? parseTagFilter(tf).terms || [] : null);
const stateOf = (d, at) => (d.starts_at > at ? 'scheduled' : d.ends_at > at ? 'active' : 'ended');

/**
 * 서비스 상세용 — 이 서비스에 걸리는 점검 시간: 1회성(진행 중 · UPCOMING_DAYS 안 예정 · RECENT_DAYS 안 끝남) · 반복 일정(켜진 것).
 * 서비스 상세에서 만든 것(태그 범위가 정확히 service:<key>)은 own = true — 화면에서 취소 단추를 보인다(다른 범위는 법인 › 운영에서).
 */
export function serviceDowntimes(db, svc, at = Date.now()) {
  const own = `service:${svc.key}`;
  const rows = db.prepare(`SELECT * FROM downtimes WHERE corp_id = ? AND device_id IS NULL AND ends_at > ? AND starts_at < ? ORDER BY starts_at`)
    .all(svc.corp_id, at - RECENT_DAYS * DAY, at + UPCOMING_DAYS * DAY);
  const items = [];
  for (const d of rows) {
    const scope = maintScope({ ...d, terms: termsOf(d.tag_filter) }, svc.key);
    if (!scope) continue;
    items.push({ id: d.id, scope, tagFilter: d.tag_filter, own: d.tag_filter === own, startsAt: d.starts_at, endsAt: d.ends_at, reason: d.reason, createdBy: d.created_by_name, state: stateOf(d, at) });
  }
  const order = { active: 0, scheduled: 1, ended: 2 };
  items.sort((a, b) => order[a.state] - order[b.state] || (a.state === 'ended' ? b.endsAt - a.endsAt : a.startsAt - b.startsAt));
  const schedules = [];
  for (const s of db.prepare('SELECT * FROM downtime_schedules WHERE corp_id = ? AND enabled = 1 AND device_id IS NULL ORDER BY id').all(svc.corp_id)) {
    const scope = maintScope({ ...s, terms: termsOf(s.tag_filter) }, svc.key);
    if (!scope) continue;
    let text = '';
    try { text = scheduleText({ ...s, weekdays: s.weekdays.split(',').map(Number).filter((n) => n >= 1 && n <= 7) }); } catch { text = ''; }
    schedules.push({ id: s.id, scope, tagFilter: s.tag_filter, text, reason: s.reason });
  }
  return { items, schedules, tagFilter: own };
}

/** 서비스 key 가 바뀌면 그 서비스용으로 만든 점검 시간(태그 범위가 정확히 service:<옛 key>, 아직 안 끝난 것)·반복 일정도 따라 바꾼다. 부르는 쪽 tx 안에서. */
export function renameServiceDowntimes(db, corpId, oldKey, newKey, at = Date.now()) {
  if (!oldKey || oldKey === newKey) return 0;
  const from = `service:${oldKey}`;
  const to = `service:${newKey}`;
  return db.prepare('UPDATE downtimes SET tag_filter = ? WHERE corp_id = ? AND device_id IS NULL AND tag_filter = ? AND ends_at > ?').run(to, corpId, from, at).changes
    + db.prepare('UPDATE downtime_schedules SET tag_filter = ? WHERE corp_id = ? AND device_id IS NULL AND tag_filter = ?').run(to, corpId, from).changes;
}
