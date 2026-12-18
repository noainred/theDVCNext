// 이벤트 찾기 — 전 법인(조회 범위 안) 이벤트를 조건으로 찾고, 시간대별 발생 수와 종류별 수를 함께 준다.
//   GET /api/events/search?corpId=&kind=&state=open|closed&q=&from=&to=&before=&limit=
//     kind 는 정확히 일치, 'breach:' 처럼 콜론으로 끝나면 그 접두어 전체. q 는 장비 이름·내용 부분 일치.
//     from·to 는 발생 시각(ms) — 비우면 지난 7일. 목록은 최신순, before(이벤트 id)로 다음 쪽.
//   GET /api/events/export.csv?… 같은 조건 · 최대 EXPORT_MAX 건(넘으면 X-Truncated: 1)
import express from 'express';
import { requireAuth, readableCorpIds, canReadCorp } from '../auth/access.js';
import { wrap, bad, notFound, intId } from '../validate.js';
import { eventOut } from '../routes/events.js';
import { KIND_LABEL } from '../edge/events.js';
import { toCsv } from '../csv.js';

export const PAGE_MAX = 500;
export const EXPORT_MAX = 50000;
const DAY = 86400000;
const KIND_RE = /^[a-z_]{1,20}(:[a-z_]{0,20})?$/;

const SELECT = `SELECT e.*, d.name AS device_name, d.type AS device_type, c.code AS corp_code, u.username AS acked_by_name, sd.name AS suppressed_by_name
  FROM events e JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id LEFT JOIN users u ON u.id = e.acked_by
  LEFT JOIN events se ON se.id = e.suppressed_by LEFT JOIN devices sd ON sd.id = se.device_id`;

const num = (v) => (v === undefined || v === '' ? null : Number(v));

/** 질의 → 필터. 범위(법인)도 여기서 정한다. 오류는 HttpError. */
export function eventFilter(user, q, nowMs = Date.now()) {
  const f = {};
  const ids = readableCorpIds(user);
  if (q.corpId !== undefined && q.corpId !== '') {
    const id = intId(q.corpId, 'corpId');
    if (!canReadCorp(user, id)) throw notFound('corporation');
    f.corpIds = [id];
  } else f.corpIds = ids; // null = 전 법인
  if (q.kind !== undefined && q.kind !== '') {
    if (typeof q.kind !== 'string' || !KIND_RE.test(q.kind)) throw bad('kind 형식이 올바르지 않습니다.');
    f.kind = q.kind;
  }
  if (q.state !== undefined && q.state !== '') {
    if (!['open', 'closed'].includes(q.state)) throw bad('state 는 open, closed 중 하나입니다.');
    f.state = q.state;
  }
  if (typeof q.q === 'string' && q.q.trim()) f.q = q.q.trim().slice(0, 64);
  for (const k of ['from', 'to', 'before']) {
    const v = num(q[k]);
    if (v !== null && !Number.isSafeInteger(v)) throw bad(`${k} 는 정수여야 합니다.`);
    f[k] = v;
  }
  if (f.to === null) f.to = nowMs;
  if (f.from === null) f.from = f.to - 7 * DAY;
  if (f.from >= f.to) throw bad('from 은 to 보다 앞이어야 합니다.');
  if (f.to - f.from > 400 * DAY) throw bad('기간은 400일까지입니다.');
  return f;
}

function whereOf(f, { cursor = true } = {}) {
  const w = ['e.started_at >= ?', 'e.started_at < ?'];
  const a = [f.from, f.to];
  if (f.corpIds !== null) { w.push(`e.corp_id IN (${f.corpIds.map(() => '?').join(',') || 'NULL'})`); a.push(...f.corpIds); }
  if (f.kind) {
    if (f.kind.endsWith(':')) { w.push("e.kind LIKE ? ESCAPE '\\'"); a.push(`${f.kind.replace(/_/g, '\\_')}%`); } else { w.push('e.kind = ?'); a.push(f.kind); }
  }
  if (f.state === 'open') w.push('e.ended_at IS NULL');
  if (f.state === 'closed') w.push('e.ended_at IS NOT NULL');
  if (f.q) {
    const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    w.push("(d.name LIKE ? ESCAPE '\\' OR e.detail LIKE ? ESCAPE '\\')"); a.push(like, like);
  }
  if (cursor && f.before !== null) { w.push('e.id < ?'); a.push(f.before); }
  return { sql: ` WHERE ${w.join(' AND ')}`, args: a };
}

/** 목록 한 쪽 + (첫 쪽이면) 시간대별·종류별 수 */
export function searchEvents(db, f, limit = 200) {
  const n = Math.min(Math.max(Number(limit) || 200, 1), PAGE_MAX);
  const { sql, args } = whereOf(f);
  const rows = db.prepare(`${SELECT}${sql} ORDER BY e.id DESC LIMIT ?`).all(...args, n + 1);
  const more = rows.length > n;
  if (more) rows.pop();
  const out = { rows: rows.map(eventOut), nextBefore: more ? rows[rows.length - 1].id : null, from: f.from, to: f.to };
  if (f.before === null) {
    const all = whereOf(f, { cursor: false });
    const bucketMs = f.to - f.from <= 2 * DAY ? 3600000 : DAY;
    // 버킷은 from 기준 — 집계 함수는 문장마다 하나만(COUNT)
    const hist = db.prepare(`SELECT CAST((e.started_at - ?) / ? AS INTEGER) AS b, COUNT(*) AS n FROM events e JOIN devices d ON d.id = e.device_id${all.sql} GROUP BY b`).all(f.from, bucketMs, ...all.args);
    const nb = Math.ceil((f.to - f.from) / bucketMs);
    const counts = new Array(nb).fill(0);
    for (const h of hist) if (h.b >= 0 && h.b < nb) counts[h.b] = h.n;
    out.histogram = { bucketMs, start: f.from, counts };
    out.kinds = db.prepare(`SELECT e.kind AS kind, COUNT(*) AS n FROM events e JOIN devices d ON d.id = e.device_id${all.sql} GROUP BY e.kind ORDER BY n DESC`).all(...all.args)
      .map((k) => ({ kind: k.kind, label: KIND_LABEL[k.kind] || k.kind, n: k.n }));
    out.total = counts.reduce((a, b) => a + b, 0);
  }
  return out;
}

export const CSV_HEADER = ['id', 'started_utc', 'ended_utc', 'duration_min', 'corp', 'device', 'device_type', 'kind', 'value', 'threshold', 'detail', 'acked_by', 'incident_id'];

export function exportEvents(db, f) {
  const { sql, args } = whereOf(f);
  const rows = db.prepare(`${SELECT}${sql} ORDER BY e.id DESC LIMIT ?`).all(...args, EXPORT_MAX + 1);
  const truncated = rows.length > EXPORT_MAX;
  if (truncated) rows.pop();
  const iso = (t) => (t ? new Date(t).toISOString() : '');
  return {
    truncated,
    rows: rows.map((e) => [e.id, iso(e.started_at), iso(e.ended_at), e.ended_at ? Math.round((e.ended_at - e.started_at) / 60000) : '', e.corp_code, e.device_name, e.device_type,
      e.kind, e.value ?? '', e.threshold ?? '', e.detail || '', e.acked_by_name || '', e.incident_id ?? '']),
  };
}

export function eventSearchRouter(db) {
  const r = express.Router();
  r.get('/events/search', requireAuth, wrap((req, res) => res.json(searchEvents(db, eventFilter(req.user, req.query), req.query.limit))));
  r.get('/events/export.csv', requireAuth, wrap((req, res) => {
    const { rows, truncated } = exportEvents(db, eventFilter(req.user, req.query));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="events.csv"');
    if (truncated) res.setHeader('X-Truncated', '1');
    res.send(toCsv(CSV_HEADER, rows));
  }));
  return r;
}
