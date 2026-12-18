// 전 법인 인프라 요약 — 조회 범위 법인별 스토리지 용량 합계와 스위치 포트 현황(현황 화면용).
//   법인별 값은 법인 화면과 같은 함수(corpStorage·corpNetwork)로 만든다 — 판정이 두 벌이 되지 않게.
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { listPolicies, policiesForCorp } from '../policy/store.js';
import { corpStorage } from '../storage/storage.js';
import { corpNetwork } from '../network/network.js';
import { now } from '../db.js';
import { wrap } from '../validate.js';

/** 순수 조립 — 수집 중인 스토리지·스위치가 하나도 없는 법인은 뺀다. */
export function infraSummary(db, user, at) {
  const ids = readableCorpIds(user);
  const all = listPolicies(db);
  return db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all()
    .filter((c) => ids === null || ids.includes(c.id))
    .map((c) => {
      const st = corpStorage(db, c.id, at, policiesForCorp(db, c.id, all)).total;
      const net = corpNetwork(db, c.id, at).total;
      return { corpId: c.id, code: c.code, name: c.name, storage: st.counted + st.excluded ? st : null, network: net.switches ? net : null };
    })
    .filter((x) => x.storage || x.network);
}

export function infraRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.get('/infra/summary', wrap((req, res) => { res.json(infraSummary(db, req.user, now())); }));
  return r;
}
