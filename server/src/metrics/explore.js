// 지표 탐색 — 여러 장비의 지표를 법인·데이터센터·종류·태그 값·장비로 묶어 기간 추이와 순위를 본다('group by').
//
// 두 길
//   묶음 길: 법인·데이터센터·종류로 묶고 태그 조건이 없으면 묶음 롤업(보고 때 미리 합친 표 — metrics_group·_dc·_type 중 묶는 단위에 맞는 것)만 읽는다.
//            장비 수와 무관하고, 읽는 양은 칸 수 × (법인·데이터센터·종류 수)다.
//            그 표는 이 기능을 넣은 뒤부터 쌓인다(그 전 기간은 비어 보인다).
//   장비 길: 태그 값·장비로 묶거나 태그로 거르면 장비 롤업(metrics_rollup)을 읽는다. 장비 수 × 칸 수가 ROW_BUDGET 을 넘으면
//            1시간 칸으로 바꾸고, 그래도 넘으면 거절한다 — node:sqlite 는 동기라 요청 하나가 이벤트 루프를 오래 잡지 않게.
// 평균은 '표본 합 / 표본 수'(장비 평균의 평균이 아님), 최대는 장비 값 중 최대. 못 읽은 값은 표본에 넣지 않는다.
import { rangeSpec, frame, RANGES, RES_5M, RES_1H, COL, groupTableFor } from './rollup.js';
import { matchTags, colToTags } from '../tags.js';
import { tx } from '../db.js';

export const ROW_BUDGET = 300000;
export const MAX_SERIES = 8;
export const MAX_GROUPS = 200;
export const UNIT = { cpu: '%', memory: '%', disk: '%', ready: '%', temp: '°C', power: 'W', latency: 'ms', net: 'Mbps', inlet: '°C' };
const NONE = '(없음)';
const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);

/** by 문자열 → { kind, key? } 또는 null. tag:<키> 는 태그 키(소문자·숫자·._-/, 40자). */
export function parseBy(raw) {
  const s = String(raw ?? 'corp');
  if (['corp', 'datacenter', 'type', 'device'].includes(s)) return { kind: s };
  const m = /^tag:([a-z0-9][a-z0-9_.\-/]{0,39})$/.exec(s);
  return m ? { kind: 'tag', key: m[1] } : null;
}

/** 같은 기간을 1시간 칸으로. */
function coarse(spec, nowMs) {
  const span = RANGES[spec.range];
  const to = Math.floor(nowMs / 1000 / RES_1H) * RES_1H;
  return { range: spec.range, res: RES_1H, from: to - span + RES_1H, to, buckets: Math.max(1, Math.round(span / RES_1H)) };
}

/**
 * q = { metric, by:{kind,key}, range, agg('avg'|'max'), corpIds(볼 수 있는 법인 — 라우트가 좁혀 넘김), datacenterId?, type?, tagTerms[], top, budget?(시험용) }
 * 반환: { …, t[], groups[], series[] } — 거절이면 { tooWide: { devices, buckets } }.
 */
export function explore(db, q, at = Date.now()) {
  let spec = rangeSpec(q.range, at);
  const c = COL[q.metric];
  const corps = new Map(db.prepare('SELECT id, code, name FROM corporations').all().map((r) => [r.id, r]));
  const dcs = new Map(db.prepare('SELECT id, code, name, corp_id FROM datacenters').all().map((r) => [r.id, r]));
  const corpIds = JSON.stringify(q.corpIds);
  const devWhere = ["status != 'retired'", 'corp_id IN (SELECT value FROM json_each(?))'];
  const devArgs = [corpIds];
  if (q.datacenterId) { devWhere.push('datacenter_id = ?'); devArgs.push(q.datacenterId); }
  if (q.type) { devWhere.push('type = ?'); devArgs.push(q.type); }
  const useGroup = ['corp', 'datacenter', 'type'].includes(q.by.kind) && !q.tagTerms.length;
  // 묶음 길은 장비 행을 읽지 않고 묶음별 장비 수만 센다(3만 대에서 장비 행 읽기만 수십 ms).
  const keyColOf = { corp: 'corp_id', datacenter: 'datacenter_id', type: 'type' };
  const devCounts = useGroup ? db.prepare(`SELECT ${keyColOf[q.by.kind]} AS k, COUNT(*) AS n FROM devices WHERE ${devWhere.join(' AND ')} GROUP BY k`).all(...devArgs) : null;
  const devices = useGroup ? [] : db.prepare(`SELECT id, name, corp_id, datacenter_id, type, tags FROM devices WHERE ${devWhere.join(' AND ')}`).all(...devArgs)
    .filter((d) => !q.tagTerms.length || matchTags(colToTags(d.tags), q.tagTerms));
  let coarsened = false;
  let rows;
  if (useGroup) {
    const keyCol = q.by.kind === 'corp' ? 'corp_id' : q.by.kind === 'datacenter' ? 'datacenter_id' : 'type';
    // 묶는 단위에 맞는 표(종류를 합친 법인·데이터센터 표 / 데이터센터를 합친 종류 표)를 읽고, 묶음 순서를 그 표의 기본 키 순서에 맞춘다(정렬 없이 흘려 합치게).
    const table = groupTableFor(q.by.kind, { datacenterId: q.datacenterId, type: q.type });
    const groupBy = q.by.kind === 'corp' ? 'bucket, corp_id' : q.by.kind === 'datacenter' ? 'bucket, corp_id, datacenter_id' : 'bucket, type';
    const where = ['res = ?', 'bucket BETWEEN ? AND ?', 'corp_id IN (SELECT value FROM json_each(?))'];
    const args = [spec.res, spec.from, spec.to, corpIds];
    if (q.datacenterId) { where.push('datacenter_id = ?'); args.push(q.datacenterId); }
    if (q.type) { where.push('type = ?'); args.push(q.type); }
    rows = db.prepare(`SELECT bucket, ${keyCol} AS k, SUM(${c}_sum) AS s, SUM(${c}_n) AS n, MAX(${c}_max) AS mx FROM ${table}
      WHERE ${where.join(' AND ')} GROUP BY ${groupBy}`).all(...args);
  } else {
    const budget = q.budget || ROW_BUDGET;
    if (devices.length * spec.buckets > budget && spec.res === RES_5M) { spec = coarse(spec, at); coarsened = true; }
    if (devices.length * spec.buckets > budget) return { tooWide: { devices: devices.length, buckets: spec.buckets, budget } };
    const keyOf = (d) => (q.by.kind === 'corp' ? d.corp_id : q.by.kind === 'datacenter' ? d.datacenter_id : q.by.kind === 'type' ? d.type
      : q.by.kind === 'device' ? d.id : tagValue(d.tags, q.by.key));
    // 장비 → 묶음 표를 임시 표로 두고 그 표를 바깥 고리로(CROSS JOIN 은 순서를 고정한다) 장비 롤업 기본 키로 찾는다.
    db.exec('CREATE TEMP TABLE IF NOT EXISTS explore_map (device_id INTEGER PRIMARY KEY, grp TEXT NOT NULL)');
    try {
      tx(db, () => {
        db.exec('DELETE FROM temp.explore_map');
        const ins = db.prepare('INSERT INTO temp.explore_map (device_id, grp) VALUES (?, ?)');
        for (const d of devices) ins.run(d.id, String(keyOf(d)));
      });
      rows = db.prepare(`SELECT m.bucket, g.grp AS k, SUM(m.${c}_sum) AS s, SUM(m.${c}_n) AS n, MAX(m.${c}_max) AS mx
        FROM temp.explore_map g CROSS JOIN metrics_rollup m ON m.device_id = g.device_id AND m.res = ? AND m.bucket BETWEEN ? AND ?
        GROUP BY m.bucket, g.grp`).all(spec.res, spec.from, spec.to);
    } finally { db.exec('DELETE FROM temp.explore_map'); }
  }

  // 묶음별 칸 값과 기간 요약
  const t = frame(spec);
  const idx = new Map(t.map((b, i) => [b, i]));
  const groups = new Map();
  const groupOf = (k) => {
    const key = String(k);
    if (!groups.has(key)) groups.set(key, { key, s: 0, n: 0, mx: null, avgs: new Array(t.length).fill(null), maxs: new Array(t.length).fill(null), devices: 0 });
    return groups.get(key);
  };
  for (const r of rows) {
    const g = groupOf(r.k);
    const i = idx.get(r.bucket);
    if (i === undefined) continue;
    g.s += r.s; g.n += r.n;
    if (r.mx !== null && (g.mx === null || r.mx > g.mx)) g.mx = r.mx;
    g.avgs[i] = r.n > 0 ? round1(r.s / r.n) : null;
    g.maxs[i] = round1(r.mx);
  }
  const devKey = (d) => String(q.by.kind === 'corp' ? d.corp_id : q.by.kind === 'datacenter' ? d.datacenter_id : q.by.kind === 'type' ? d.type
    : q.by.kind === 'device' ? d.id : tagValue(d.tags, q.by.key));
  const devById = new Map(devices.map((d) => [String(d.id), d]));
  if (devCounts) for (const r of devCounts) groupOf(r.k).devices += r.n;
  else for (const d of devices) groupOf(devKey(d)).devices += 1;

  const labelOf = (key) => {
    if (q.by.kind === 'corp') { const k = corps.get(Number(key)); return { label: k ? k.code : '(지워진 법인)', corpId: Number(key) }; }
    if (q.by.kind === 'datacenter') {
      const d = dcs.get(Number(key)); const k = d && corps.get(d.corp_id);
      return { label: d ? `${k ? k.code : '?'} › ${d.code}` : '(지워진 데이터센터)', corpId: d ? d.corp_id : null, datacenterId: Number(key) };
    }
    if (q.by.kind === 'type') return { label: key, type: key };
    if (q.by.kind === 'device') { const d = devById.get(key); return { label: d ? d.name : '(지워진 장비)', deviceId: Number(key), corpId: d ? d.corp_id : null }; }
    return { label: key, tag: key === NONE ? null : `${q.by.key}:${key}` };
  };
  const val = (g) => (q.agg === 'max' ? round1(g.mx) : g.n > 0 ? round1(g.s / g.n) : null);
  const all = [...groups.values()].map((g) => ({ ...labelOf(g.key), key: g.key, devices: g.devices, avg: g.n > 0 ? round1(g.s / g.n) : null, max: round1(g.mx), samples: g.n, _g: g }))
    .sort((a, b) => (val(b._g) ?? -Infinity) - (val(a._g) ?? -Infinity) || a.label.localeCompare(b.label));
  const top = Math.min(Math.max(q.top || MAX_SERIES, 1), MAX_SERIES);
  const shown = all.filter((g) => g.samples > 0).slice(0, top);
  // 색 순서는 이름순(값 순위가 바뀌어도 같은 묶음이면 같은 자리)
  const series = [...shown].sort((a, b) => a.label.localeCompare(b.label)).map((g, i) => ({ key: g.key, label: g.label, slot: i, values: q.agg === 'max' ? g._g.maxs : g._g.avgs }));
  return {
    metric: q.metric, unit: UNIT[q.metric], by: q.by.kind === 'tag' ? `tag:${q.by.key}` : q.by.kind, agg: q.agg, range: spec.range,
    resolutionSec: spec.res, from: spec.from * 1000, to: spec.to * 1000, t: t.map((b) => b * 1000),
    source: useGroup ? 'group' : 'device', coarsened, deviceCount: devCounts ? devCounts.reduce((a, r) => a + r.n, 0) : devices.length, groupCount: all.length,
    groups: all.slice(0, MAX_GROUPS).map(({ _g, ...g }) => g), series,
  };
}

function tagValue(col, key) {
  const t = colToTags(col).find((x) => x.startsWith(`${key}:`));
  return t ? t.slice(key.length + 1) : NONE;
}
