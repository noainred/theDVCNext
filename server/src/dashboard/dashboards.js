// 사용자 정의 대시보드 — 여러 장비의 같은 지표를 한 그래프에 겹쳐 보거나, 법인(태그로 좁힌) 평균을 나란히 두거나,
// 지표 탐색과 같은 '묶어 보기'(법인·데이터센터·종류·태그 값·장비별 위 8개)를 둔다.
//   소유: 사용자 개인(사람 계정만). 저장할 때 장비·법인이 지금 보이는지 확인하고, 볼 때 다시 판정한다 —
//   소속이 바뀌어 못 보게 된 장비는 이름 없이 '볼 수 없는 장비 n대' 로만 센다(이름·값이 새지 않게).
//   GET/POST /api/dashboards · GET/PUT/DELETE /api/dashboards/:id · GET /api/dashboards/:id/data?range=
import express from 'express';
import { requireAuth, canReadCorp, readableCorpIds } from '../auth/access.js';
import { explore, parseBy, ROW_BUDGET } from '../metrics/explore.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { now } from '../db.js';
import { wrap, bad, notFound, conflict, reqStr, optStr, oneOf, intId } from '../validate.js';
import { rangeSpec, frame, deviceSeries, corpSeries, RANGES, METRICS, HW_METRICS, PERF_METRICS } from '../metrics/rollup.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';

export const MAX_DASHBOARDS = 20;
export const MAX_WIDGETS = 12;
export const MAX_SERIES = 8; // 범주 색 8개 — 9번째 색을 만들지 않는다
export const DEVICE_METRICS = [...METRICS, ...PERF_METRICS, ...HW_METRICS];
export const UNITS = { cpu: '%', memory: '%', disk: '%', ready: '%', latency: 'ms', net: 'Mbps', temp: '°C', power: 'W', inlet: '°C' };
const RANGE_KEYS = Object.keys(RANGES);

/** 위젯 목록 검증·정규화. 알 수 없는 필드는 버린다. 장비·법인이 user 에게 보이는지도 여기서 본다. */
export function normalizeWidgets(db, user, raw) {
  if (!Array.isArray(raw)) throw bad('widgets 는 배열입니다.');
  if (raw.length > MAX_WIDGETS) throw bad(`위젯은 ${MAX_WIDGETS}개까지입니다.`);
  const devStmt = db.prepare('SELECT id, corp_id FROM devices WHERE id = ?');
  return raw.map((w, i) => {
    if (!w || typeof w !== 'object' || Array.isArray(w)) throw bad(`위젯 ${i + 1} 형식이 올바르지 않습니다.`);
    const kind = oneOf(w.kind, ['devices', 'corp', 'explore'], 'kind');
    const title = optStr(w.title, 60, 'title') || '';
    if (kind === 'devices') {
      const metric = oneOf(w.metric, DEVICE_METRICS, 'metric', 'cpu');
      if (!Array.isArray(w.deviceIds) || !w.deviceIds.length) throw bad(`위젯 ${i + 1}: 장비를 하나 이상 고르세요.`);
      const ids = [...new Set(w.deviceIds.map((x) => intId(x, 'deviceId')))];
      if (ids.length > MAX_SERIES) throw bad(`위젯 하나에 장비는 ${MAX_SERIES}대까지입니다.`);
      for (const id of ids) {
        const d = devStmt.get(id);
        if (!d || !canReadCorp(user, d.corp_id)) throw bad(`위젯 ${i + 1}: 찾을 수 없는 장비가 있습니다.`);
      }
      return { kind, title, metric, deviceIds: ids };
    }
    if (kind === 'explore') return exploreWidget(db, user, w, i, title);
    const metric = oneOf(w.metric, METRICS, 'metric', 'cpu');
    const corpId = intId(w.corpId, 'corpId');
    if (!canReadCorp(user, corpId) || !db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(corpId)) throw bad(`위젯 ${i + 1}: 찾을 수 없는 법인입니다.`);
    const tags = optStr(w.tags, 300, 'tags') || '';
    const tf = parseTagFilter(tags);
    if (tf.error) throw bad(tf.error);
    return { kind, title, metric, corpId, tags };
  });
}

/** 묶어 보기 위젯 — 지표 탐색과 같은 조건. 법인·데이터센터는 고르지 않아도 된다(볼 때 그 사람이 볼 수 있는 법인 전부). */
function exploreWidget(db, user, w, i, title) {
  const metric = oneOf(w.metric, DEVICE_METRICS, 'metric', 'cpu');
  const by = optStr(w.by, 50, 'by') || 'corp';
  if (!parseBy(by)) throw bad(`위젯 ${i + 1}: 묶기는 corp·datacenter·type·device 또는 tag:<키> 입니다.`);
  const agg = oneOf(w.agg, ['avg', 'max'], 'agg', 'avg');
  const opt = (v) => (v === undefined || v === null || v === '' ? null : v);
  const corpId = opt(w.corpId) === null ? null : intId(w.corpId, 'corpId');
  if (corpId !== null && (!canReadCorp(user, corpId) || !db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(corpId))) throw bad(`위젯 ${i + 1}: 찾을 수 없는 법인입니다.`);
  const datacenterId = opt(w.datacenterId) === null ? null : intId(w.datacenterId, 'datacenterId');
  if (datacenterId !== null) {
    const dc = db.prepare('SELECT corp_id FROM datacenters WHERE id = ?').get(datacenterId);
    if (!dc || !canReadCorp(user, dc.corp_id) || (corpId !== null && dc.corp_id !== corpId)) throw bad(`위젯 ${i + 1}: 찾을 수 없는 데이터센터입니다.`);
  }
  const type = opt(w.type) === null ? '' : oneOf(w.type, DEVICE_TYPES, 'type');
  const tags = optStr(w.tags, 300, 'tags') || '';
  const tf = parseTagFilter(tags);
  if (tf.error) throw bad(tf.error);
  const top = opt(w.top) === null ? MAX_SERIES : Number(w.top);
  if (!Number.isInteger(top) || top < 1 || top > MAX_SERIES) throw bad(`위젯 ${i + 1}: 그래프 묶음 수는 1~${MAX_SERIES} 입니다.`);
  return { kind: 'explore', title, metric, by, agg, corpId, datacenterId, type, tags, top };
}

/**
 * 묶어 보기 위젯 데이터 — 볼 때 범위를 다시 판정한다(고른 법인·데이터센터를 못 보게 됐으면 hidden). 칸이 바뀔 수 있어 시각 축을 따로 준다.
 * 장비 길(태그·장비별)은 대시보드 한 번 열기에 ctx.budget(장비 × 칸)을 나눠 쓴다 — 위젯 12개가 각각 탐색 한 번만큼 읽지 않게.
 */
function exploreData(db, user, w, spec, ctx) {
  const base = { ...w, unit: UNITS[w.metric], series: [], hidden: 0, missing: 0 };
  let corpIds = readableCorpIds(user);
  let scope = null; // 고른 범위 이름(볼 수 있을 때만)
  if (w.corpId) {
    const c = db.prepare('SELECT code FROM corporations WHERE id = ?').get(w.corpId);
    if (!c) return { ...base, missing: 1 };
    if (!canReadCorp(user, w.corpId)) return { ...base, hidden: 1 };
    corpIds = [w.corpId];
    scope = c.code;
  }
  if (w.datacenterId) {
    const dc = db.prepare('SELECT d.corp_id, d.code, c.code AS corp_code FROM datacenters d JOIN corporations c ON c.id = d.corp_id WHERE d.id = ?').get(w.datacenterId);
    if (!dc) return { ...base, missing: 1 };
    if (!canReadCorp(user, dc.corp_id)) return { ...base, hidden: 1 };
    corpIds = [dc.corp_id];
    scope = `${dc.corp_code} › ${dc.code}`;
  }
  if (corpIds === null) corpIds = db.prepare('SELECT id FROM corporations').all().map((c) => c.id);
  const tf = parseTagFilter(w.tags || '');
  const r = explore(db, { metric: w.metric, by: parseBy(w.by), range: spec.range, agg: w.agg, corpIds, datacenterId: w.datacenterId || null, type: w.type || null, tagTerms: tf.error ? [] : tf.terms, top: w.top || MAX_SERIES, budget: Math.max(1, ctx.budget) });
  if (r.tooWide) return { ...base, error: `장비 ${r.tooWide.devices}대라 이 대시보드에서 더 그릴 수 없습니다 — 위젯을 법인·종류로 좁히거나 기간을 줄이세요(법인·데이터센터·종류별 묶기는 장비 수와 무관합니다).` };
  if (r.source === 'device') ctx.budget -= r.deviceCount * r.t.length;
  return { ...base, scope, unit: r.unit, series: r.series, t: r.t, resolutionSec: r.resolutionSec, coarsened: r.coarsened, source: r.source, deviceCount: r.deviceCount, groupCount: r.groupCount };
}

const parse = (t) => { try { const v = JSON.parse(t); return Array.isArray(v) ? v : []; } catch { return []; } };
const out = (r) => ({ id: r.id, name: r.name, range: r.range, widgets: parse(r.widgets), createdAt: r.created_at, updatedAt: r.updated_at });

/** 위젯 하나의 데이터. 시각 축은 같은 spec 이라 위젯마다 같다(묶어 보기는 1시간 칸으로 바뀔 수 있어 자기 t 를 싣는다). */
export function widgetData(db, user, w, spec, ctx = { budget: ROW_BUDGET }) {
  if (w.kind === 'explore') return exploreData(db, user, w, spec, ctx);
  if (w.kind === 'devices') {
    const series = [];
    let hidden = 0;
    let missing = 0;
    const devStmt = db.prepare('SELECT d.id, d.corp_id, d.name, d.type, c.code FROM devices d JOIN corporations c ON c.id = d.corp_id WHERE d.id = ?');
    for (const id of (w.deviceIds || []).slice(0, MAX_SERIES)) {
      const d = devStmt.get(id);
      if (!d) { missing += 1; continue; }
      if (!canReadCorp(user, d.corp_id)) { hidden += 1; continue; }
      const s = deviceSeries(db, d.id, spec);
      series.push({ key: `d${d.id}`, deviceId: d.id, corpId: d.corp_id, label: d.name, sub: d.code, values: s.points.map((p) => p[w.metric] ?? null) });
    }
    return { ...w, unit: UNITS[w.metric], series, hidden, missing };
  }
  if (!canReadCorp(user, w.corpId)) return { ...w, unit: UNITS[w.metric], series: [], hidden: 1, missing: 0 };
  const c = db.prepare('SELECT id, code, name FROM corporations WHERE id = ?').get(w.corpId);
  if (!c) return { ...w, unit: UNITS[w.metric], series: [], hidden: 0, missing: 1 };
  const tf = parseTagFilter(w.tags || '');
  let deviceIds = null;
  if (!tf.error && tf.terms.length) {
    deviceIds = db.prepare('SELECT id, tags FROM devices WHERE corp_id = ?').all(c.id).filter((d) => matchTags(colToTags(d.tags), tf.terms)).map((d) => d.id);
  }
  const s = corpSeries(db, c.id, spec, { metric: w.metric, deviceIds, top: 5 });
  const label = `${c.code}${w.tags ? ` (${w.tags})` : ''}`;
  return {
    ...w, unit: '%', hidden: 0, missing: 0, deviceCount: deviceIds === null ? null : deviceIds.length,
    series: [
      { key: `c${c.id}avg`, corpId: c.id, label: `${label} 평균`, values: s.points.map((p) => p[w.metric] ?? null) },
      { key: `c${c.id}max`, corpId: c.id, label: `${label} 최대`, values: s.points.map((p) => p[`${w.metric}Max`] ?? null) },
    ],
    top: s.top,
  };
}

export function dashboardsRouter(db) {
  const r = express.Router();
  r.use('/dashboards', requireAuth);
  // API 키 사용자(id 없음)는 개인 대시보드가 없다.
  const uid = (req) => { if (!req.user?.id) throw bad('사람 계정만 대시보드를 씁니다.'); return req.user.id; };
  const own = (req) => {
    const d = db.prepare('SELECT * FROM dashboards WHERE id = ? AND user_id = ?').get(intId(req.params.id), uid(req));
    if (!d) throw notFound('dashboard');
    return d;
  };

  r.get('/dashboards', wrap((req, res) => res.json(db.prepare('SELECT * FROM dashboards WHERE user_id = ? ORDER BY id').all(uid(req)).map(out))));
  r.post('/dashboards', wrap((req, res) => {
    const u = uid(req);
    const name = reqStr(req.body?.name, 60, 'name');
    const range = oneOf(req.body?.range, RANGE_KEYS, 'range', '24h');
    const widgets = normalizeWidgets(db, req.user, req.body?.widgets ?? []);
    if (db.prepare('SELECT COUNT(*) AS n FROM dashboards WHERE user_id = ?').get(u).n >= MAX_DASHBOARDS) throw conflict(`대시보드는 ${MAX_DASHBOARDS}개까지입니다.`);
    const t = now();
    const id = db.prepare('INSERT INTO dashboards (user_id, name, widgets, range, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(u, name, JSON.stringify(widgets), range, t, t).lastInsertRowid;
    res.status(201).json(out(db.prepare('SELECT * FROM dashboards WHERE id = ?').get(id)));
  }));
  r.get('/dashboards/:id', wrap((req, res) => res.json(out(own(req)))));
  r.put('/dashboards/:id', wrap((req, res) => {
    const d = own(req);
    const name = req.body?.name === undefined ? d.name : reqStr(req.body.name, 60, 'name');
    const range = req.body?.range === undefined ? d.range : oneOf(req.body.range, RANGE_KEYS, 'range');
    const widgets = req.body?.widgets === undefined ? parse(d.widgets) : normalizeWidgets(db, req.user, req.body.widgets);
    db.prepare('UPDATE dashboards SET name = ?, range = ?, widgets = ?, updated_at = ? WHERE id = ?').run(name, range, JSON.stringify(widgets), now(), d.id);
    res.json(out(db.prepare('SELECT * FROM dashboards WHERE id = ?').get(d.id)));
  }));
  r.delete('/dashboards/:id', wrap((req, res) => {
    const d = own(req);
    db.prepare('DELETE FROM dashboards WHERE id = ?').run(d.id);
    res.json({ ok: true });
  }));
  r.get('/dashboards/:id/data', wrap((req, res) => {
    const d = own(req);
    const range = req.query.range === undefined ? d.range : String(req.query.range);
    const spec = rangeSpec(range);
    if (!spec) throw bad(`range 는 ${RANGE_KEYS.join(', ')} 중 하나입니다.`);
    const ctx = { budget: ROW_BUDGET };
    const widgets = parse(d.widgets).slice(0, MAX_WIDGETS).map((w) => widgetData(db, req.user, w, spec, ctx));
    res.json({ id: d.id, name: d.name, range: spec.range, resolutionSec: spec.res, t: frame(spec).map((b) => b * 1000), widgets });
  }));
  return r;
}
