// 장비 상태 지도(호스트 맵) — 조회 범위 안 전 법인 장비를 칸 하나씩, 고른 지표 값으로 색칠해 보여 주기 위한 압축 목록.
//   GET /api/hostmap?metric=cpu|memory|disk|ready|latency&tags=&corpId=&type=
//   값은 최신 보고값. 보고 끊김·미보고·장애 장비는 값 대신 상태로 내려 '0' 처럼 보이지 않게 한다(값 null).
//   임계치는 그 장비에 적용되는 감시 정책(태그 범위 포함)의 값.
import express from 'express';
import { requireAuth, readableCorpIds, canReadCorp } from '../auth/access.js';
import { wrap, bad, notFound, oneOf, intId } from '../validate.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { monitoringFor, DEVICE_TYPES } from '../policy/engine.js';
import { loadStatusMap } from '../edge/status.js';
import { deviceHealth, condValue, COND_METRICS } from '../edge/health.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';

export const MAX_DEVICES = 50000;

export function buildHostmap(db, user, { metric = 'cpu', tags = '', corpId = null, type = null } = {}, t = Date.now()) {
  const tf = parseTagFilter(tags);
  if (tf.error) throw bad(tf.error);
  const ids = readableCorpIds(user);
  let corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
  if (corpId !== null) corps = corps.filter((c) => c.id === corpId);
  const all = listPolicies(db);
  const dcs = new Map(db.prepare('SELECT id, code FROM datacenters').all().map((d) => [d.id, d.code]));
  const devStmt = db.prepare(`SELECT id, datacenter_id, type, name, tags FROM devices WHERE corp_id = ?${type ? ' AND type = ?' : ''} ORDER BY name`);
  const out = [];
  let truncated = false;
  for (const c of corps) {
    const resolve = monitoringFor(policiesForCorp(db, c.id, all));
    const statuses = loadStatusMap(db, c.id);
    for (const d of devStmt.all(...(type ? [c.id, type] : [c.id]))) {
      const dt = colToTags(d.tags);
      if (tf.terms.length && !matchTags(dt, tf.terms)) continue;
      if (out.length >= MAX_DEVICES) { truncated = true; break; }
      const mon = resolve(dt);
      const st = statuses.get(d.id) || null;
      const h = deviceHealth(st, mon, t);
      const fresh = h.state === 'up' || h.state === 'unknown';
      const v = fresh && st ? condValue(st, metric) : null;
      out.push({
        id: d.id, c: c.id, dc: dcs.get(d.datacenter_id) || '', n: d.name, ty: d.type, s: h.state,
        v: typeof v === 'number' ? Math.round(v * 10) / 10 : null,
        th: mon?.thresholds?.[metric] ?? null,
        b: h.breaches.length,
      });
    }
    if (truncated) break;
  }
  return { metric, corps: corps.map((c) => ({ id: c.id, code: c.code, name: c.name })), devices: out, truncated, generatedAt: t };
}

export function hostmapRouter(db) {
  const r = express.Router();
  r.get('/hostmap', requireAuth, wrap((req, res) => {
    const metric = oneOf(req.query.metric, COND_METRICS, 'metric', 'cpu');
    let corpId = null;
    if (req.query.corpId) {
      corpId = intId(req.query.corpId, 'corpId');
      if (!canReadCorp(req.user, corpId)) throw notFound('corporation');
    }
    const type = req.query.type ? oneOf(req.query.type, DEVICE_TYPES, 'type') : null;
    res.json(buildHostmap(db, req.user, { metric, tags: typeof req.query.tags === 'string' ? req.query.tags : '', corpId, type }));
  }));
  return r;
}
