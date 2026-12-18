// 클러스터 API — 조회 범위는 장비와 같다(범위 밖 법인을 지정하면 404). 쓰기 없음(엣지 보고로만 바뀐다).
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, bad } from '../validate.js';
import { listClusters } from './clusters.js';

const STATUSES = new Set(['over', 'tight', 'ok', 'single', 'unknown', 'empty']);

export function clustersRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  /** 클러스터 N+1 — ?corpId= ?status=over,tight(쉼표) ?overcommit=1(과할당 많은 것만, 큰 순) ?imbalance=1(호스트 간 쏠린 것만, 차이 큰 순) ?limit=(최대 500, 기본 50). 요약 수는 범위 전체. */
  r.get('/clusters', wrap((req, res) => {
    let corpIds = readableCorpIds(req.user);
    if (req.query.corpId !== undefined && req.query.corpId !== '') corpIds = [readCorpOr404(db, req.user, req.query.corpId).id];
    let status = null;
    if (typeof req.query.status === 'string' && req.query.status) {
      status = req.query.status.split(',').map((x) => x.trim()).filter(Boolean);
      if (!status.length || status.length > 6 || status.some((x) => !STATUSES.has(x))) throw bad('status 는 over·tight·ok·single·unknown·empty 중에서 쉼표로 고릅니다.');
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    if (corpIds !== null && !corpIds.length) return res.json({ summary: { total: 0, over: 0, tight: 0, ok: 0, single: 0, unknown: 0, empty: 0, haOff: 0 }, rows: [] });
    const flag = (v) => v === '1' || v === 'true';
    res.json(listClusters(db, corpIds, { status, overcommit: flag(req.query.overcommit), imbalance: flag(req.query.imbalance), limit }));
  }));
  return r;
}
