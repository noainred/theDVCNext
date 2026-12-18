// 용량 API — 조회 범위는 법인 조회 규칙과 같다(범위 밖 법인을 지정하면 404). 읽기만.
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, bad, notFound } from '../validate.js';
import { capacitySummary, soonForecasts, SOON_DAYS } from './capacity.js';
import { findDatastores } from '../datastore/datastores.js';
import { soonClusters } from '../cluster/clusters.js';
import { listMaintHosts } from '../hostmaint/hostmaint.js';
import { getAlerting } from '../settings.js';
import { reclaimView } from './reclaim.js';
import { rightsizeView } from './rightsize.js';
import { headroomView, SIZE_DEFAULT } from './headroom.js';

export function capacityRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  const scope = (req) => {
    if (req.query.corpId !== undefined && req.query.corpId !== '') {
      const c = readCorpOr404(db, req.user, req.query.corpId);
      return [{ id: c.id, code: c.code, name: c.name }];
    }
    const ids = readableCorpIds(req.user);
    const all = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all();
    return ids === null ? all : all.filter((c) => ids.includes(c.id));
  };
  const days = (req) => {
    if (req.query.days === undefined || req.query.days === '') return SOON_DAYS;
    const n = Number(req.query.days);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw bad('days 는 1~365 정수입니다.');
    return n;
  };

  /** 법인별 용량 요약 — ?corpId= */
  r.get('/capacity/summary', wrap((req, res) => res.json(capacitySummary(db, scope(req)))));

  /** 곧 가득 찰 것 — 장비(디스크·메모리 예측)와 데이터스토어. ?corpId= ?days=(1~365, 기본 30) */
  r.get('/capacity/soon', wrap((req, res) => {
    const corps = scope(req); const d = days(req);
    const ids = corps.map((c) => c.id);
    if (!ids.length) return res.json({ days: d, devices: [], datastores: [], clusters: [] });
    res.json({ days: d, devices: soonForecasts(db, ids, d), datastores: findDatastores(db, ids, { mode: 'forecast', days: d, limit: 50 }).rows, clusters: soonClusters(db, ids, d) });
  }));

  /** 줄일 수 있는 것(추정) — 클러스터 여유 호스트 · 오래 꺼진 VM · 오래된 스냅숏. ?corpId= */
  r.get('/capacity/reclaim', wrap((req, res) => res.json(reclaimView(db, scope(req)))));
  // VM 크기 맞추기(추정) — 켜진 VM 의 최근 30일 사용률 표본(엣지 0.10.0+)
  r.get('/capacity/rightsize', wrap((req, res) => res.json(rightsizeView(db, scope(req)))));

  /**
   * VM 놓을 곳(추정) — 크기가 정해진 새 VM 을 클러스터마다 몇 대 더 놓을 수 있는가. ?vcpu=(1~128, 기본 4) ?memGb=(1~4096, 기본 16) ?count=(1~1000, 기본 1)
   * ?corpId= ?datacenterId=(볼 수 있는 법인의 데이터센터 — 아니면 404)
   */
  r.get('/capacity/headroom', wrap((req, res) => {
    const int = (k, lo, hi, dflt) => {
      const v = req.query[k];
      if (v === undefined || v === '') return dflt;
      const n = Number(v);
      if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${k} 는 ${lo}~${hi} 정수입니다.`);
      return n;
    };
    const size = { vcpu: int('vcpu', 1, 128, SIZE_DEFAULT.vcpu), memGb: int('memGb', 1, 4096, SIZE_DEFAULT.memGb) };
    const count = int('count', 1, 1000, 1);
    let corps = scope(req);
    let datacenterId = null;
    if (req.query.datacenterId !== undefined && req.query.datacenterId !== '') {
      const dc = db.prepare('SELECT id, corp_id FROM datacenters WHERE id = ?').get(int('datacenterId', 1, Number.MAX_SAFE_INTEGER, null));
      if (!dc || !corps.some((c) => c.id === dc.corp_id)) throw notFound();
      datacenterId = dc.id;
      corps = corps.filter((c) => c.id === dc.corp_id);
    }
    res.json(headroomView(db, corps, size, { count, datacenterId }));
  }));

  /** vCenter 유지보수 모드 호스트 — 오래된 것 먼저. ?corpId= ?long=1(기준 일수 넘은 것만) */
  r.get('/capacity/maintenance', wrap((req, res) => {
    const ids = scope(req).map((c) => c.id);
    const alerting = getAlerting(db);
    const out = { longDays: alerting.maintLongDays, muting: alerting.vcMaintMute };
    if (!ids.length) return res.json({ ...out, rows: [] });
    res.json({ ...out, rows: listMaintHosts(db, ids, Date.now(), { longOnly: req.query.long === '1' }, alerting) });
  }));
  return r;
}
