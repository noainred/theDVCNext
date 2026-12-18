// 데이터스토어 API — 조회 범위는 장비와 같다(범위 밖 법인을 지정하면 404). 쓰기 없음(엣지 보고로만 바뀐다).
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, bad } from '../validate.js';
import { hotDatastores, DEFAULT_DATASTORE_PCT } from './datastores.js';

export function datastoresRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  /** 문제 있는 데이터스토어 — ?pct=(1~100, 기본 85) ?corpId= ?limit=(최대 200). 사용률 기준 이상 또는 접근 불가(유지보수 제외). */
  r.get('/datastores/hot', wrap((req, res) => {
    let corpIds = readableCorpIds(req.user);
    if (req.query.corpId !== undefined && req.query.corpId !== '') corpIds = [readCorpOr404(db, req.user, req.query.corpId).id];
    const pct = req.query.pct === undefined || req.query.pct === '' ? DEFAULT_DATASTORE_PCT : Number(req.query.pct);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) throw bad('pct 는 1~100 정수입니다.');
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
    if (corpIds !== null && !corpIds.length) return res.json({ total: 0, all: 0, rows: [], pct });
    res.json(hotDatastores(db, corpIds, pct, limit));
  }));
  return r;
}
