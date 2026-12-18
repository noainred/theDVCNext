// 지표 추이 조회. 범위: readCorpOr404(범위 밖 법인 404) — 조회 전용이라 쓰기 판정은 없다.
//   GET /api/corps/:corpId/metrics?range=24h&metric=cpu&datacenterId=&tags=   법인(또는 데이터센터·태그) 추이 + 상위 장비
//   GET /api/corps/:corpId/devices/:id/metrics?range=24h               장비 추이
//   GET /api/metrics/explore?metric=&by=&range=&agg=&corpId=&datacenterId=&type=&tags=&top=   지표 탐색(볼 수 있는 법인 안에서 묶어 보기)
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from './corps.js';
import { policiesForCorp } from '../policy/store.js';
import { monitoringFor } from '../policy/engine.js';
import { rangeSpec, deviceSeries, corpSeries, METRICS, RANGES, HW_METRICS } from '../metrics/rollup.js';
import { deviceBaseline } from '../insight/insights.js';
import { wrap, bad, notFound, intId } from '../validate.js';
import { toCsv } from '../csv.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { explore, parseBy, UNIT, MAX_SERIES } from '../metrics/explore.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { deviceOverlays } from '../metrics/overlays.js';

function specOf(q) {
  const range = q.range === undefined ? '24h' : String(q.range);
  const spec = rangeSpec(range);
  if (!spec) throw bad(`range 는 ${Object.keys(RANGES).join(', ')} 중 하나입니다.`);
  return spec;
}

/**
 * 임계치와 '이어 그릴 빈 칸 수' — 수집 주기가 해상도보다 길면(예: 10분 주기 · 5분 칸) 칸이 하나씩 비는 게 정상이므로
 * 주기의 1.5배까지는 이어 그리고, 그보다 긴 공백만 끊김으로 보인다.
 */
function withMonitoring(db, corpId, spec, out, deviceTags = null) {
  const mon = monitoringFor(policiesForCorp(db, corpId))(deviceTags);
  const poll = mon.pollIntervalSec || 300;
  return { ...out, thresholds: mon.thresholds, pollIntervalSec: poll, gapBuckets: Math.max(1, Math.ceil((poll * 1.5) / spec.res) - 1) };
}

export function metricsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  /** 지표 탐색 — 법인·데이터센터·종류·태그 값(tag:키)·장비로 묶은 추이와 순위. 범위 밖 법인·데이터센터는 404. */
  r.get('/metrics/explore', wrap((req, res) => {
    const q = req.query;
    const metric = q.metric === undefined || q.metric === '' ? 'cpu' : String(q.metric);
    if (!UNIT[metric]) throw bad(`metric 은 ${Object.keys(UNIT).join(', ')} 중 하나입니다.`);
    const by = parseBy(q.by === undefined || q.by === '' ? 'corp' : q.by);
    if (!by) throw bad('by 는 corp·datacenter·type·device 또는 tag:<키> 입니다.');
    const range = q.range === undefined || q.range === '' ? '24h' : String(q.range);
    if (!RANGES[range]) throw bad(`range 는 ${Object.keys(RANGES).join(', ')} 중 하나입니다.`);
    const agg = q.agg === undefined || q.agg === '' ? 'avg' : String(q.agg);
    if (!['avg', 'max'].includes(agg)) throw bad('agg 는 avg 또는 max 입니다.');
    let corpIds = readableCorpIds(req.user);
    if (q.corpId !== undefined && q.corpId !== '') corpIds = [readCorpOr404(db, req.user, q.corpId).id];
    let datacenterId = null;
    if (q.datacenterId !== undefined && q.datacenterId !== '') {
      datacenterId = intId(q.datacenterId, 'datacenterId');
      const dc = db.prepare('SELECT corp_id FROM datacenters WHERE id = ?').get(datacenterId);
      if (!dc || (corpIds !== null && !corpIds.includes(dc.corp_id))) throw notFound();
      corpIds = [readCorpOr404(db, req.user, dc.corp_id).id];
    }
    if (corpIds === null) corpIds = db.prepare('SELECT id FROM corporations').all().map((c) => c.id);
    let type = null;
    if (q.type !== undefined && q.type !== '') { type = String(q.type); if (!DEVICE_TYPES.includes(type)) throw bad('type 이 올바르지 않습니다.'); }
    const tf = parseTagFilter(q.tags);
    if (tf.error) throw bad(tf.error);
    const top = q.top === undefined || q.top === '' ? MAX_SERIES : Number(q.top);
    if (!Number.isInteger(top) || top < 1 || top > MAX_SERIES) throw bad(`top 은 1~${MAX_SERIES} 입니다.`);
    const out = explore(db, { metric, by, range, agg, corpIds, datacenterId, type, tagTerms: tf.terms, top });
    if (out.tooWide) {
      throw bad(`장비 ${out.tooWide.devices}대 × ${out.tooWide.buckets}칸은 한 번에 볼 수 있는 양(${out.tooWide.budget})을 넘습니다 — 법인·데이터센터·종류로 좁히거나 기간을 줄이세요(법인·데이터센터·종류별 보기는 장비 수와 무관합니다).`);
    }
    res.json(out);
  }));

  r.get('/corps/:corpId/metrics', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const metric = req.query.metric === undefined ? 'cpu' : String(req.query.metric);
    if (!METRICS.includes(metric)) throw bad(`metric 은 ${METRICS.join(', ')} 중 하나입니다.`);
    let dcId = null;
    if (req.query.datacenterId !== undefined && req.query.datacenterId !== '') {
      dcId = intId(req.query.datacenterId, 'datacenterId');
      if (!db.prepare('SELECT 1 FROM datacenters WHERE id = ? AND corp_id = ?').get(dcId, c.id)) throw notFound();
    }
    const tf = parseTagFilter(req.query.tags);
    if (tf.error) throw bad(tf.error);
    let deviceIds = null;
    if (dcId !== null || tf.terms.length) {
      deviceIds = db.prepare('SELECT id, datacenter_id, tags FROM devices WHERE corp_id = ?').all(c.id)
        .filter((d) => (dcId === null || d.datacenter_id === dcId) && matchTags(colToTags(d.tags), tf.terms)).map((d) => d.id);
    }
    const spec = specOf(req.query);
    const out = corpSeries(db, c.id, spec, { metric, deviceIds });
    res.json({ ...withMonitoring(db, c.id, spec, out), deviceCount: deviceIds === null ? null : deviceIds.length });
  }));

  /** 장비 추이 CSV — 화면과 같은 기간·해상도. 시각은 ISO UTC, 값이 없는 칸은 빈 칸('못 읽음' 은 0 이 아니다). */
  r.get('/corps/:corpId/devices/:id(\\d+)/metrics.csv', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT id, name FROM devices WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!d) throw notFound();
    const spec = specOf(req.query);
    const out = deviceSeries(db, d.id, spec);
    const cols = [['cpu', 'cpu_pct'], ['memory', 'memory_pct'], ['disk', 'disk_pct'], ['ready', 'cpu_ready_pct'], ['latency', 'disk_latency_ms'], ['net', 'net_mbps'], ['temp', 'temp_c'], ['power', 'power_w'], ['inlet', 'inlet_c']];
    const header = ['ts_utc', ...cols.flatMap(([, n]) => [`${n}_avg`, `${n}_max`]), 'availability_pct'];
    const cell = (v) => (v === null || v === undefined ? '' : v);
    const rows = out.points.map((p) => [new Date(p.t).toISOString(), ...cols.flatMap(([m]) => [cell(p[m]), cell(p[`${m}Max`])]), cell(p.availability)]);
    const safe = d.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'device';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="metrics-${c.code}-${safe}-${spec.range}.csv"`);
    res.send(toCsv(header, rows));
  }));

  r.get('/corps/:corpId/devices/:id(\\d+)/metrics', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT id, tags FROM devices WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!d) throw notFound();
    const spec = specOf(req.query);
    const out = deviceSeries(db, d.id, spec);
    // 평소 범위(같은 UTC 시의 지난 14일 중앙값 ± 4·MAD) — 이상 탐지와 같은 기준. 7일·30일 보기에서도 칸의 시각으로 찾는다.
    const all = [...METRICS, ...HW_METRICS];
    const base = deviceBaseline(db, d.id, all);
    for (const p of out.points) {
      const b = base.get(Math.floor(p.t / 3600000) % 24);
      for (const m of all) {
        const x = b?.[m];
        p[`${m}Lo`] = x ? Math.round(Math.max(x.lower, 0) * 10) / 10 : null;
        p[`${m}Hi`] = x ? Math.round(x.upper * 10) / 10 : null;
      }
    }
    out.overlays = deviceOverlays(db, c.id, d.id, spec.from * 1000, (spec.to + spec.res) * 1000); // 그래프 위 이벤트·구성 변경·조치 기록
    res.json(withMonitoring(db, c.id, spec, out, colToTags(d.tags))); // 장비 임계선은 태그 범위 정책까지 반영
  }));

  return r;
}
