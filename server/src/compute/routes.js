// 컴퓨팅 API — 조회만(쓰기 없음). 범위는 장비와 같다: 조회 범위 밖 법인·장비는 404.
import express from 'express';
import { requireAuth, readableCorpIds, canReadCorp } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, intId, notFound, bad } from '../validate.js';
import { vcenterList, vcenterView, serversView, computeSummary, fleetChecks, hostMatrix } from './compute.js';
import { hardwareMatrix } from './hwMatrix.js';
import { clusterMatrix } from './clusterMatrix.js';
import { infraChanges, CHANGE_DAYS, CHANGE_CATS, GROUP_GAP_MS, REPEAT_BOOTS } from './configChanges.js';
import { annotateVcenterServices } from '../service/services.js';
import { whatIf, MAX_WHATIF_HOSTS } from './whatif.js';
import { vmDetail } from './vm.js';
import { serverDetail } from './server.js';
import { refreshPlan, REFRESH_MONTHS } from './refresh.js';
import { balancePlan } from './rebalance.js';
import { clusterTrend, TREND_DAYS } from '../cluster/forecast.js';
import { datastoreTrend } from '../datastore/datastores.js';

/** ?corpId= 가 있으면 그 법인 하나(범위 밖 404), 없으면 볼 수 있는 법인 전부. */
export function scopeCorps(db, user, corpIdRaw) {
  if (corpIdRaw !== undefined && corpIdRaw !== '') {
    const c = readCorpOr404(db, user, corpIdRaw);
    return [{ id: c.id, code: c.code, name: c.name }];
  }
  const ids = readableCorpIds(user);
  return db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
}

export function computeRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  r.get('/compute/summary', wrap((req, res) => {
    res.json(computeSummary(db, scopeCorps(db, req.user, req.query.corpId)));
  }));
  r.get('/compute/vcenters', wrap((req, res) => {
    res.json({ vcenters: vcenterList(db, scopeCorps(db, req.user, req.query.corpId)) });
  }));
  // ESXi 호스트 점검표 — 호스트마다 신호 칸(compute.js hostMatrix). 화면이 열 때 한 번.
  r.get('/compute/hosts', wrap((req, res) => {
    res.json(hostMatrix(db, scopeCorps(db, req.user, req.query.corpId)));
  }));
  // 클러스터 점검표 — 클러스터마다 N+1·HA·쏠림·과할당·빌드·네트워크·호스트 칸(clusterMatrix.js). 화면이 열 때 한 번.
  r.get('/compute/clusters', wrap((req, res) => {
    res.json(clusterMatrix(db, scopeCorps(db, req.user, req.query.corpId)));
  }));
  // 인프라 구성 변경 — vCenter·ESXi·물리 서버의 구성 변경(config_changes) 묶음. ?days=1|7|30|90 · ?cat= 종류(configChanges.js)
  r.get('/compute/changes', wrap((req, res) => {
    const days = req.query.days === undefined || req.query.days === '' ? 7 : Number(req.query.days);
    if (!CHANGE_DAYS.includes(days)) throw bad(`days 는 ${CHANGE_DAYS.join('·')} 중 하나여야 합니다.`);
    const cat = typeof req.query.cat === 'string' && req.query.cat ? req.query.cat : null;
    if (cat !== null && !Object.hasOwn(CHANGE_CATS, cat)) throw bad('알 수 없는 변경 종류입니다.');
    res.json({ ...infraChanges(db, scopeCorps(db, req.user, req.query.corpId), { days, cat }), cats: CHANGE_CATS, groupGapMin: GROUP_GAP_MS / 60000, repeatBoots: REPEAT_BOOTS });
  }));
  // 하드웨어 점검표 — 물리 서버마다 Redfish 부분·흡기·BMC 기록·보증·EOL 칸(hwMatrix.js). 화면이 열 때 한 번.
  r.get('/compute/hardware', wrap((req, res) => {
    res.json(hardwareMatrix(db, scopeCorps(db, req.user, req.query.corpId)));
  }));
  // vCenter 전체에서 볼 것(문제·주의) — 조회 때 계산. 가상화 화면이 열 때 한 번.
  r.get('/compute/checks', wrap((req, res) => {
    res.json(fleetChecks(db, scopeCorps(db, req.user, req.query.corpId)));
  }));
  const vcenterOr404 = (req) => {
    const id = intId(req.params.id, 'id');
    const vc = db.prepare(`SELECT v.id, v.name, v.corp_id, v.status, k.code AS corp_code, d.code AS dc_code FROM devices v JOIN corporations k ON k.id = v.corp_id
      JOIN datacenters d ON d.id = v.datacenter_id WHERE v.id = ? AND v.type = 'vcenter'`).get(id);
    if (!vc || !canReadCorp(req.user, vc.corp_id)) throw notFound('vcenter');
    return vc;
  };
  // 호스트를 빼면? — ?hosts=이름,이름 (최대 32). 조회만.
  r.get('/compute/vcenters/:id/whatif', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const names = [...new Set(String(req.query.hosts || '').split(',').map((x) => x.trim()).filter(Boolean))];
    if (!names.length) throw bad('hosts 에 호스트 이름을 하나 이상 주세요(쉼표로 구분).');
    if (names.length > MAX_WHATIF_HOSTS || names.some((x) => x.length > 255)) throw bad(`호스트는 ${MAX_WHATIF_HOSTS}대까지, 이름은 255자까지입니다.`);
    res.json(whatIf(db, vc, names));
  }));
  // 클러스터 쏠림 줄이기 이동안 — ?cluster=<key>&metric=cpu|mem(없으면 쏠린 쪽). 조회만. 클러스터가 없으면 404.
  r.get('/compute/vcenters/:id/balance', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const key = String(req.query.cluster || '');
    if (!key || key.length > 80) throw bad('cluster 에 클러스터 key 를 주세요.');
    const metric = req.query.metric === undefined || req.query.metric === '' ? null : String(req.query.metric);
    if (metric !== null && metric !== 'cpu' && metric !== 'mem') throw bad('metric 은 cpu 또는 mem 입니다.');
    const plan = balancePlan(db, vc, key, metric);
    if (!plan) throw notFound('cluster');
    res.json(plan);
  }));
  // 클러스터 N+1 추이(하루 최고값) + 여유가 바닥나는 날 추정선 — ?cluster=&days=30|90
  r.get('/compute/vcenters/:id/cluster-trend', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const key = String(req.query.cluster || '');
    if (!key || key.length > 80) throw bad('cluster 에 클러스터 key 를 주세요.');
    const days = req.query.days === undefined || req.query.days === '' ? 30 : Number(req.query.days);
    if (!TREND_DAYS.includes(days)) throw bad(`days 는 ${TREND_DAYS.join(', ')} 중 하나입니다.`);
    const d = clusterTrend(db, vc.id, key, days);
    if (!d) throw notFound('cluster');
    res.json(d);
  }));
  // 데이터스토어 한 곳 하루 최고 사용률 추이 + 가득 참 추정선 — ?ds=&days=30|90
  r.get('/compute/vcenters/:id/datastore-trend', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const key = String(req.query.ds || '');
    if (!key || key.length > 80) throw bad('ds 에 데이터스토어 key 를 주세요.');
    const days = req.query.days === undefined || req.query.days === '' ? 30 : Number(req.query.days);
    if (!TREND_DAYS.includes(days)) throw bad(`days 는 ${TREND_DAYS.join(', ')} 중 하나입니다.`);
    const d = datastoreTrend(db, vc.id, key, days);
    if (!d) throw notFound('datastore');
    res.json(d);
  }));
  // VM 한 대 — 키는 vCenter 의 VM moref(예 vm-123). 없으면 404.
  r.get('/compute/vcenters/:id/vms/:key', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const key = String(req.params.key || '');
    if (!key || key.length > 80) throw notFound('vm');
    const d = vmDetail(db, vc, key);
    if (!d) throw notFound('vm');
    res.json(d);
  }));
  r.get('/compute/vcenters/:id', wrap((req, res) => {
    const vc = vcenterOr404(req);
    const view = vcenterView(db, vc);
    const services = annotateVcenterServices(db, vc.corp_id, vc.id, view);
    res.json({ vcenter: { id: vc.id, name: vc.name, corpId: vc.corp_id, corpCode: vc.corp_code, datacenterCode: vc.dc_code, retired: vc.status === 'retired' }, ...view, services });
  }));
  // 물리 서버 한 대 — ESXi 호스트·서버 장비만(그 밖·범위 밖·은퇴는 404).
  r.get('/compute/servers/:id(\\d+)', wrap((req, res) => {
    const dev = db.prepare("SELECT id, corp_id, datacenter_id, type FROM devices WHERE id = ? AND type IN ('esxi_host', 'server') AND status != 'retired'").get(intId(req.params.id, 'id'));
    if (!dev || !canReadCorp(req.user, dev.corp_id)) throw notFound('server');
    const d = serverDetail(db, dev);
    if (!d) throw notFound('server');
    res.json(d);
  }));
  // 서버 교체 계획 — ?months=6|12|24(기본 12) ?corpId= ?datacenterId=(범위 밖 404)
  r.get('/compute/refresh', wrap((req, res) => {
    let months = 12;
    if (req.query.months !== undefined && req.query.months !== '') {
      months = Number(req.query.months);
      if (!REFRESH_MONTHS.includes(months)) throw bad(`months 는 ${REFRESH_MONTHS.join('·')} 중 하나입니다.`);
    }
    let corps = scopeCorps(db, req.user, req.query.corpId);
    let datacenterId = null;
    if (req.query.datacenterId !== undefined && req.query.datacenterId !== '') {
      const dc = db.prepare('SELECT id, corp_id FROM datacenters WHERE id = ?').get(intId(req.query.datacenterId, 'datacenterId'));
      if (!dc || !corps.some((c) => c.id === dc.corp_id)) throw notFound('datacenter');
      datacenterId = dc.id;
      corps = corps.filter((c) => c.id === dc.corp_id);
    }
    res.json(refreshPlan(db, corps, { months, datacenterId }));
  }));
  r.get('/compute/servers', wrap((req, res) => {
    const corps = scopeCorps(db, req.user, req.query.corpId);
    const datacenterId = req.query.datacenterId ? intId(req.query.datacenterId, 'datacenterId') : null;
    res.json(serversView(db, corps, Date.now(), { datacenterId }));
  }));
  return r;
}
