// 감사 로그 — 누가·어느 법인에서·무엇을 했는지. 비밀번호 등 비밀은 detail 에 넣지 않는다.
import { now } from './db.js';

export function audit(db, user, action, { corpId = null, target = '', detail = '' } = {}) {
  db.prepare('INSERT INTO audit_log (ts, user_id, username, corp_id, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(now(), user?.id ?? null, user?.username ?? '', corpId, action, String(target).slice(0, 200),
      typeof detail === 'string' ? detail.slice(0, 2000) : JSON.stringify(detail).slice(0, 2000));
}
