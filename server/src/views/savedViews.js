// 저장한 보기(즐겨찾기) — 사용자 개인 소유. 이름 + 앱 안 경로(#/…)만 저장한다.
//   권한은 저장할 때가 아니라 열 때 그 화면이 다시 판정한다(경로만 들고 있으므로 범위가 바뀌어도 새지 않는다).
//   사용자당 최대 MAX 개. 외부 URL·스크립트 경로는 받지 않는다.
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { now } from '../db.js';
import { wrap, bad, notFound, conflict, reqStr, intId } from '../validate.js';

export const MAX = 30;
// '#/' 로 시작하고 공백·따옴표·꺾쇠·백슬래시·제어문자가 없는 앱 안 경로만.
const HASH_RE = /^#\/[^\s"'<>\\\u0000-\u001f]{0,500}$/;
export const validHash = (h) => typeof h === 'string' && HASH_RE.test(h) && !h.startsWith('#//');

const out = (r) => ({ id: r.id, name: r.name, hash: r.hash, createdAt: r.created_at });

export function savedViewsRouter(db) {
  const r = express.Router();
  r.use('/views', requireAuth);
  // API 키 사용자(id 없음)는 개인 보기가 없다.
  const uid = (req) => { if (!req.user?.id) throw bad('사람 계정만 보기를 저장합니다.'); return req.user.id; };
  r.get('/views', wrap((req, res) => res.json(db.prepare('SELECT * FROM saved_views WHERE user_id = ? ORDER BY position, id').all(uid(req)).map(out))));
  r.post('/views', wrap((req, res) => {
    const u = uid(req);
    const name = reqStr(req.body?.name, 60, 'name');
    if (!validHash(req.body?.hash)) throw bad('앱 안 경로(#/…)만 저장할 수 있습니다.');
    if (db.prepare('SELECT COUNT(*) AS n FROM saved_views WHERE user_id = ?').get(u).n >= MAX) throw conflict(`저장한 보기는 ${MAX}개까지입니다.`);
    if (db.prepare('SELECT 1 FROM saved_views WHERE user_id = ? AND hash = ?').get(u, req.body.hash)) throw conflict('이미 저장한 화면입니다.');
    const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM saved_views WHERE user_id = ?').get(u).p;
    const id = db.prepare('INSERT INTO saved_views (user_id, name, hash, position, created_at) VALUES (?, ?, ?, ?, ?)').run(u, name, req.body.hash, pos, now()).lastInsertRowid;
    res.status(201).json(out(db.prepare('SELECT * FROM saved_views WHERE id = ?').get(id)));
  }));
  r.patch('/views/:id', wrap((req, res) => {
    const u = uid(req);
    const v = db.prepare('SELECT * FROM saved_views WHERE id = ? AND user_id = ?').get(intId(req.params.id), u);
    if (!v) throw notFound('view');
    const name = reqStr(req.body?.name, 60, 'name');
    db.prepare('UPDATE saved_views SET name = ? WHERE id = ?').run(name, v.id);
    res.json(out({ ...v, name }));
  }));
  r.delete('/views/:id', wrap((req, res) => {
    const u = uid(req);
    if (!db.prepare('DELETE FROM saved_views WHERE id = ? AND user_id = ?').run(intId(req.params.id), u).changes) throw notFound('view');
    res.json({ ok: true });
  }));
  return r;
}
