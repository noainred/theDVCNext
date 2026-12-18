// 감사 로그 — 누가·어느 법인에서·무엇을 했는지. 비밀번호 등 비밀은 detail 에 넣지 않는다.
import { now } from './db.js';
import { toCsv } from './csv.js';

export function audit(db, user, action, { corpId = null, target = '', detail = '' } = {}) {
  db.prepare('INSERT INTO audit_log (ts, user_id, username, corp_id, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(now(), user?.id ?? null, user?.username ?? '', corpId, action, String(target).slice(0, 200),
      typeof detail === 'string' ? detail.slice(0, 2000) : JSON.stringify(detail).slice(0, 2000));
}

// ── 감사 로그 검색·내보내기 ─────────────────────────────────────
// 조건: q(사용자·대상·내용 부분 일치) · user(사용자 이름 정확히) · action('device.' 처럼 점으로 끝나면 앞부분, 아니면 정확히) ·
//       from·to(epoch ms, to 는 미포함) · before(id — 이 id 보다 오래된 것, 다음 쪽 커서).
// corpId 가 null 이면 전 법인(중앙 관리자), 숫자면 그 법인만. 권한 판정은 라우트가 한다.
export const AUDIT_PAGE_MAX = 500;
export const AUDIT_EXPORT_MAX = 50000;

const int = (v) => (v === undefined || v === '' ? null : /^\d{1,15}$/.test(String(v)) ? Number(v) : NaN);

/** 쿼리 문자열 → 검사된 조건. 잘못된 값이면 { error }. */
export function auditFilter(query) {
  const f = {};
  if (typeof query.q === 'string' && query.q.trim()) f.q = query.q.trim().slice(0, 64);
  if (typeof query.user === 'string' && query.user.trim()) f.user = query.user.trim().slice(0, 64);
  if (typeof query.action === 'string' && query.action) {
    if (!/^[a-z_]{1,30}(\.[a-z_]{0,30})?$/.test(query.action)) return { error: 'action 형식이 올바르지 않습니다.' };
    f.action = query.action;
  }
  for (const k of ['from', 'to', 'before']) {
    const v = int(query[k]);
    if (Number.isNaN(v)) return { error: `${k} 는 숫자여야 합니다.` };
    if (v !== null) f[k] = v;
  }
  return { filter: f };
}

function whereOf(corpId, f) {
  const w = []; const a = [];
  if (corpId !== null) { w.push('l.corp_id = ?'); a.push(corpId); }
  if (f.user) { w.push('l.username = ?'); a.push(f.user); }
  if (f.action) {
    if (f.action.endsWith('.')) { w.push("l.action LIKE ? ESCAPE '\\'"); a.push(`${f.action.replace(/_/g, '\\_')}%`); } else { w.push('l.action = ?'); a.push(f.action); }
  }
  if (f.from != null) { w.push('l.ts >= ?'); a.push(f.from); }
  if (f.to != null) { w.push('l.ts < ?'); a.push(f.to); }
  if (f.before != null) { w.push('l.id < ?'); a.push(f.before); }
  if (f.q) {
    const q = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    w.push("(l.username LIKE ? ESCAPE '\\' OR l.target LIKE ? ESCAPE '\\' OR l.detail LIKE ? ESCAPE '\\')");
    a.push(q, q, q);
  }
  return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', args: a };
}

const SELECT = 'SELECT l.*, c.code AS corp_code FROM audit_log l LEFT JOIN corporations c ON c.id = l.corp_id';

/** 한 쪽 — { rows, nextBefore }(더 없으면 nextBefore null). */
export function searchAudit(db, corpId, f, limit = 200) {
  const n = Math.min(Math.max(Number(limit) || 200, 1), AUDIT_PAGE_MAX);
  const { sql, args } = whereOf(corpId, f);
  const rows = db.prepare(`${SELECT}${sql} ORDER BY l.id DESC LIMIT ?`).all(...args, n + 1);
  const more = rows.length > n;
  if (more) rows.pop();
  return { rows, nextBefore: more ? rows[rows.length - 1].id : null };
}

/** CSV 용 행 — 최신순 최대 AUDIT_EXPORT_MAX 건. 시각은 ISO(UTC). */
export function exportAudit(db, corpId, f) {
  const { sql, args } = whereOf(corpId, f);
  const rows = db.prepare(`${SELECT}${sql} ORDER BY l.id DESC LIMIT ?`).all(...args, AUDIT_EXPORT_MAX + 1);
  const truncated = rows.length > AUDIT_EXPORT_MAX;
  if (truncated) rows.pop();
  return { truncated, rows: rows.map((r) => [new Date(r.ts).toISOString(), r.username, r.corp_code || '', r.action, r.target, r.detail]) };
}
export const AUDIT_CSV_HEADER = ['ts_utc', 'user', 'corp', 'action', 'target', 'detail'];

/** 감사 로그 CSV 응답 — 상한에 걸려 잘렸으면 머리글 X-Truncated: 1. */
export function sendAuditCsv(res, { rows, truncated }, name) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
  if (truncated) res.setHeader('X-Truncated', '1');
  res.send(toCsv(AUDIT_CSV_HEADER, rows));
}
