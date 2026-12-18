// 지표 롤업 — 엣지 보고를 해상도별 버킷(5분·1시간)에 누적하고, 기간별로 읽어 준다.
//
// 규칙
// - 못 읽은 값(null)은 표본으로 세지 않는다(0 으로 평균을 끌어내리지 않게). 표본이 0 인 버킷의 평균은 null.
// - 같은 보고가 다시 와도 두 번 세지 않는다 — 호출자는 device_status 가 실제로 갱신된(더 새 관측) 경우에만 add 를 부른다.
// - 기간이 짧으면 5분, 길면 1시간 해상도. 빈 버킷은 null 로 채워 그래프가 끊겨 보이게 한다(0 으로 메우지 않는다).
export const RES_5M = 300;
export const RES_1H = 3600;
export const RETENTION_MS = { [RES_5M]: 3 * 86400000, [RES_1H]: 35 * 86400000 };
export const RANGES = { '1h': 3600, '6h': 6 * 3600, '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400 };
export const METRICS = ['cpu', 'memory', 'disk'];
// 하드웨어(Redfish) 지표 — 단위가 % 가 아니라서 법인 상위 장비 기준에는 쓰지 않는다. temp = 가장 높은 센서(대개 CPU), inlet = 흡기(°C, 랙 앞 공기).
export const HW_METRICS = ['temp', 'power', 'inlet'];
// vCenter 성능 카운터 — CPU 준비율(%) · 디스크 최대 지연(ms) · 네트워크(Mbps)
export const PERF_METRICS = ['ready', 'latency', 'net'];
export const ALL = [...METRICS, ...HW_METRICS, ...PERF_METRICS];
export const COL = { cpu: 'cpu', memory: 'mem', disk: 'disk', temp: 'temp', power: 'power', ready: 'rdy', latency: 'lat', net: 'net', inlet: 'inlet' };

/** 기간 → { res, from, to, buckets }. 시각은 초 단위 버킷 시작. */
export function rangeSpec(range, nowMs = Date.now()) {
  const span = RANGES[range];
  if (!span) return null;
  const res = span <= 86400 ? RES_5M : RES_1H;
  const to = Math.floor(nowMs / 1000 / res) * res;
  const from = to - span + res;
  return { range, res, from, to, buckets: Math.round(span / res) };
}

// 묶음 롤업 표 — 값 열은 같고 묶는 열만 다르다. of(corpId, meta) 는 그 표의 묶는 열 값(keys 순서).
const GROUP_COLS = ['cpu', 'mem', 'disk', 'temp', 'power', 'rdy', 'lat', 'net', 'inlet'];
const VAL_COLS = ['cpu_sum', 'cpu_n', 'cpu_max', 'mem_sum', 'mem_n', 'mem_max', 'disk_sum', 'disk_n', 'disk_max', 'up_n', 'down_n', 'unknown_n',
  ...['temp', 'power', 'rdy', 'lat', 'net', 'inlet'].flatMap((c) => [`${c}_sum`, `${c}_n`, `${c}_max`])];
export const GROUP_TABLES = Object.freeze([
  { table: 'metrics_group', keys: ['corp_id', 'datacenter_id', 'type'], of: (c, m) => [c, m.datacenterId, m.type] },
  { table: 'metrics_group_dc', keys: ['corp_id', 'datacenter_id'], of: (c, m) => [c, m.datacenterId] },
  { table: 'metrics_group_type', keys: ['type', 'corp_id'], of: (c, m) => [m.type, c] },
]);

/**
 * 묶는 단위에 맞는 묶음 롤업 표 — by: corp|datacenter|type, 거르기 { datacenterId, type }.
 * 종류로 거르면 종류가 있는 표, 종류별인데 데이터센터로 거르면 데이터센터가 있는 표(가장 넓은 metrics_group)를 쓴다.
 */
export function groupTableFor(by, { datacenterId = null, type = null } = {}) {
  if (by === 'type') return datacenterId ? 'metrics_group' : 'metrics_group_type';
  return type ? 'metrics_group' : 'metrics_group_dc';
}

/** 한 트랜잭션 안에서 여러 번 부를 준비된 문장. */
export function rollupWriter(db) {
  const stmt = db.prepare(`
    INSERT INTO metrics_rollup (device_id, res, bucket, corp_id, cpu_sum, cpu_n, cpu_max, mem_sum, mem_n, mem_max, disk_sum, disk_n, disk_max,
      up_n, down_n, unknown_n, temp_sum, temp_n, temp_max, power_sum, power_n, power_max, rdy_sum, rdy_n, rdy_max, lat_sum, lat_n, lat_max, net_sum, net_n, net_max, inlet_sum, inlet_n, inlet_max)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (device_id, res, bucket) DO UPDATE SET
      cpu_sum = cpu_sum + excluded.cpu_sum, cpu_n = cpu_n + excluded.cpu_n,
      cpu_max = CASE WHEN excluded.cpu_max IS NULL THEN cpu_max WHEN cpu_max IS NULL OR excluded.cpu_max > cpu_max THEN excluded.cpu_max ELSE cpu_max END,
      mem_sum = mem_sum + excluded.mem_sum, mem_n = mem_n + excluded.mem_n,
      mem_max = CASE WHEN excluded.mem_max IS NULL THEN mem_max WHEN mem_max IS NULL OR excluded.mem_max > mem_max THEN excluded.mem_max ELSE mem_max END,
      disk_sum = disk_sum + excluded.disk_sum, disk_n = disk_n + excluded.disk_n,
      disk_max = CASE WHEN excluded.disk_max IS NULL THEN disk_max WHEN disk_max IS NULL OR excluded.disk_max > disk_max THEN excluded.disk_max ELSE disk_max END,
      up_n = up_n + excluded.up_n, down_n = down_n + excluded.down_n, unknown_n = unknown_n + excluded.unknown_n,
      temp_sum = temp_sum + excluded.temp_sum, temp_n = temp_n + excluded.temp_n,
      temp_max = CASE WHEN excluded.temp_max IS NULL THEN temp_max WHEN temp_max IS NULL OR excluded.temp_max > temp_max THEN excluded.temp_max ELSE temp_max END,
      power_sum = power_sum + excluded.power_sum, power_n = power_n + excluded.power_n,
      power_max = CASE WHEN excluded.power_max IS NULL THEN power_max WHEN power_max IS NULL OR excluded.power_max > power_max THEN excluded.power_max ELSE power_max END,
      rdy_sum = rdy_sum + excluded.rdy_sum, rdy_n = rdy_n + excluded.rdy_n,
      rdy_max = CASE WHEN excluded.rdy_max IS NULL THEN rdy_max WHEN rdy_max IS NULL OR excluded.rdy_max > rdy_max THEN excluded.rdy_max ELSE rdy_max END,
      lat_sum = lat_sum + excluded.lat_sum, lat_n = lat_n + excluded.lat_n,
      lat_max = CASE WHEN excluded.lat_max IS NULL THEN lat_max WHEN lat_max IS NULL OR excluded.lat_max > lat_max THEN excluded.lat_max ELSE lat_max END,
      net_sum = net_sum + excluded.net_sum, net_n = net_n + excluded.net_n,
      net_max = CASE WHEN excluded.net_max IS NULL THEN net_max WHEN net_max IS NULL OR excluded.net_max > net_max THEN excluded.net_max ELSE net_max END,
      inlet_sum = inlet_sum + excluded.inlet_sum, inlet_n = inlet_n + excluded.inlet_n,
      inlet_max = CASE WHEN excluded.inlet_max IS NULL THEN inlet_max WHEN inlet_max IS NULL OR excluded.inlet_max > inlet_max THEN excluded.inlet_max ELSE inlet_max END`);
  // 묶음(법인·데이터센터·종류) 롤업 — 같은 값을 같은 규칙으로 더한다(최대는 장비 값 중 최대).
  // 같은 값을 좁은 판 두 개(종류를 합친 법인·데이터센터 / 데이터센터를 합친 종류·법인)에도 쓴다 — 읽는 쪽이 묶는 단위에 맞는 표를 고른다.
  const groupStmts = GROUP_TABLES.map((g) => db.prepare(`
    INSERT INTO ${g.table} (res, bucket, ${g.keys.join(', ')}, ${VAL_COLS.join(', ')})
    VALUES (${new Array(2 + g.keys.length + VAL_COLS.length).fill('?').join(', ')})
    ON CONFLICT (res, bucket, ${g.keys.join(', ')}) DO UPDATE SET
      up_n = up_n + excluded.up_n, down_n = down_n + excluded.down_n, unknown_n = unknown_n + excluded.unknown_n,
      ${GROUP_COLS.map((c) => `${c}_sum = ${c}_sum + excluded.${c}_sum, ${c}_n = ${c}_n + excluded.${c}_n,
      ${c}_max = CASE WHEN excluded.${c}_max IS NULL THEN ${c}_max WHEN ${c}_max IS NULL OR excluded.${c}_max > ${c}_max THEN excluded.${c}_max ELSE ${c}_max END`).join(',\n      ')}`));
  const v = (x) => (x === null || x === undefined ? [0, 0, null] : [x, 1, x]);
  // 묶음 값은 보고 하나 안에서 메모리로 먼저 합치고 flush() 때 묶음마다 한 번만 쓴다(장비마다 쓰면 보고가 느려진다).
  // vals 자리: [cpu합,n,최대, mem…, disk…, up, down, unknown, temp…, power…, rdy…, lat…, net…, inlet…] — 합·개수는 더하고 최대는 큰 값.
  const MAX_AT = new Set([2, 5, 8, 14, 17, 20, 23, 26, 29]);
  const pending = new Map();
  /** meta = { datacenterId, type } 를 주면 묶음 롤업에도 더한다(flush 를 불러야 써진다). */
  function add(deviceId, corpId, s, observedAtMs, meta = null) {
    const sec = Math.floor(observedAtMs / 1000);
    const vals = [...v(s.cpu), ...v(s.memory), ...v(s.disk),
      s.state === 'up' ? 1 : 0, s.state === 'down' ? 1 : 0, s.state === 'up' || s.state === 'down' ? 0 : 1,
      ...v(s.hardware?.maxTempC ?? null), ...v(s.hardware?.powerWatts ?? null),
      ...v(s.perf?.cpuReadyPct ?? null), ...v(s.perf?.diskLatencyMs ?? null), ...v(s.perf?.netMbps ?? null),
      ...v(s.hardware?.inletC ?? null)];
    for (const res of [RES_5M, RES_1H]) {
      const bucket = Math.floor(sec / res) * res;
      stmt.run(deviceId, res, bucket, corpId, ...vals);
      if (!meta) continue;
      GROUP_TABLES.forEach((g, ti) => {
        const keys = g.of(corpId, meta);
        const key = `${ti}|${res}|${bucket}|${keys.join('|')}`;
        const cur = pending.get(key);
        if (!cur) { pending.set(key, { ti, head: [res, bucket, ...keys], vals: [...vals] }); return; }
        for (let i = 0; i < vals.length; i += 1) {
          if (MAX_AT.has(i)) { if (vals[i] !== null && (cur.vals[i] === null || vals[i] > cur.vals[i])) cur.vals[i] = vals[i]; } else cur.vals[i] += vals[i];
        }
      });
    }
  }
  /** 묶음 롤업 쓰기 — 반환은 쓴 행 수(표 세 개 합). */
  add.flush = () => {
    for (const p of pending.values()) groupStmts[p.ti].run(...p.head, ...p.vals);
    const n = pending.size;
    pending.clear();
    return n;
  };
  return add;
}

const round1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const avg = (sum, n) => (n > 0 ? round1(sum / n) : null);

/** 빈 버킷을 null 로 채운 시계열 틀. */
export function frame(spec) {
  const out = [];
  for (let b = spec.from; b <= spec.to; b += spec.res) out.push(b);
  return out;
}

/** 장비 한 대의 추이 — 지표별 평균·최대와 가용률(up / (up+down)). */
export function deviceSeries(db, deviceId, spec) {
  const rows = db.prepare('SELECT * FROM metrics_rollup WHERE device_id = ? AND res = ? AND bucket BETWEEN ? AND ?')
    .all(deviceId, spec.res, spec.from, spec.to);
  const byB = new Map(rows.map((r) => [r.bucket, r]));
  const points = frame(spec).map((b) => {
    const r = byB.get(b);
    const p = { t: b * 1000 };
    for (const m of ALL) {
      const c = COL[m];
      p[m] = r ? avg(r[`${c}_sum`], r[`${c}_n`]) : null;
      p[`${m}Max`] = r ? round1(r[`${c}_max`]) : null;
    }
    const known = r ? r.up_n + r.down_n : 0;
    p.availability = known ? round1((r.up_n / known) * 100) : null;
    return p;
  });
  return { ...specOut(spec), points, summary: summarize(rows) };
}

/** 법인 전체 추이 — 버킷별 장비 평균의 평균이 아니라 '표본 합 / 표본 수'(가중 평균) + 최대. 상위 장비 목록 포함. */
export function corpSeries(db, corpId, spec, { top = 10, metric = 'cpu', deviceIds = null } = {}) {
  const c = COL[metric] || 'cpu';
  // 데이터센터·태그로 좁히면 장비 id 목록으로 건넨다(롤업 표에는 데이터센터·태그를 두지 않는다 — 장비가 옮겨 가거나
  // 태그가 바뀌면 과거 칸도 지금 기준으로 묶인다).
  const dcJoin = deviceIds === null ? '' : ` AND m.device_id IN (SELECT value FROM json_each('${JSON.stringify(deviceIds.map(Number).filter(Number.isInteger))}'))`;
  const rows = db.prepare(`SELECT bucket, SUM(cpu_sum) cpu_sum, SUM(cpu_n) cpu_n, SUM(mem_sum) mem_sum, SUM(mem_n) mem_n,
      SUM(disk_sum) disk_sum, SUM(disk_n) disk_n, SUM(up_n) up_n, SUM(down_n) down_n
    FROM metrics_rollup m WHERE corp_id = ? AND res = ? AND bucket BETWEEN ? AND ?${dcJoin} GROUP BY bucket`).all(corpId, spec.res, spec.from, spec.to);
  const maxRows = db.prepare(`SELECT bucket, MAX(cpu_max) cpu, MAX(mem_max) mem, MAX(disk_max) disk FROM metrics_rollup m WHERE corp_id = ? AND res = ? AND bucket BETWEEN ? AND ?${dcJoin} GROUP BY bucket`)
    .all(corpId, spec.res, spec.from, spec.to);
  const byB = new Map(rows.map((r) => [r.bucket, r]));
  const maxB = new Map(maxRows.map((r) => [r.bucket, r]));
  const points = frame(spec).map((b) => {
    const r = byB.get(b);
    const p = { t: b * 1000 };
    const mx = maxB.get(b);
    for (const m of METRICS) {
      p[m] = r ? avg(r[`${COL[m]}_sum`], r[`${COL[m]}_n`]) : null;
      p[`${m}Max`] = mx ? round1(mx[COL[m]]) : null;
    }
    const known = r ? r.up_n + r.down_n : 0;
    p.availability = known ? round1((r.up_n / known) * 100) : null;
    return p;
  });
  const topRows = db.prepare(`SELECT m.device_id, d.name, d.type, SUM(m.${c}_sum) s, SUM(m.${c}_n) n
    FROM metrics_rollup m JOIN devices d ON d.id = m.device_id
    WHERE m.corp_id = ? AND m.res = ? AND m.bucket BETWEEN ? AND ?${dcJoin} GROUP BY m.device_id HAVING n > 0`).all(corpId, spec.res, spec.from, spec.to);
  const peak = db.prepare(`SELECT device_id, MAX(${c}_max) mx FROM metrics_rollup m WHERE corp_id = ? AND res = ? AND bucket BETWEEN ? AND ?${dcJoin} GROUP BY device_id`)
    .all(corpId, spec.res, spec.from, spec.to);
  const peakOf = new Map(peak.map((r) => [r.device_id, r.mx]));
  const topList = topRows.map((r) => ({ deviceId: r.device_id, name: r.name, type: r.type, avg: avg(r.s, r.n), max: round1(peakOf.get(r.device_id) ?? null), samples: r.n }))
    .sort((a, b) => b.avg - a.avg || a.name.localeCompare(b.name)).slice(0, top);
  return { ...specOut(spec), metric, points, top: topList };
}

function specOut(spec) {
  return { range: spec.range, resolutionSec: spec.res, from: spec.from * 1000, to: spec.to * 1000 };
}

function summarize(rows) {
  const s = {};
  for (const m of ALL) {
    const c = COL[m];
    let sum = 0; let n = 0; let mx = null;
    for (const r of rows) {
      sum += r[`${c}_sum`]; n += r[`${c}_n`];
      if (r[`${c}_max`] !== null && (mx === null || r[`${c}_max`] > mx)) mx = r[`${c}_max`];
    }
    s[m] = { avg: avg(sum, n), max: round1(mx), samples: n };
  }
  let up = 0; let down = 0;
  for (const r of rows) { up += r.up_n; down += r.down_n; }
  s.availability = up + down ? round1((up / (up + down)) * 100) : null;
  return s;
}

/** 보관 기간이 지난 버킷 정리 — 해상도별, 한 번에 5000행까지(이벤트 루프를 오래 잡지 않게). */
export function pruneMetrics(db, at = Date.now()) {
  let n = 0;
  for (const res of [RES_5M, RES_1H]) {
    const cutoff = Math.floor((at - RETENTION_MS[res]) / 1000);
    n += db.prepare(`DELETE FROM metrics_rollup WHERE (device_id, res, bucket) IN (SELECT device_id, res, bucket FROM metrics_rollup WHERE res = ? AND bucket < ? LIMIT 5000)`).run(res, cutoff).changes;
    for (const g of GROUP_TABLES) {
      const k = ['res', 'bucket', ...g.keys].join(', ');
      n += db.prepare(`DELETE FROM ${g.table} WHERE (${k}) IN (SELECT ${k} FROM ${g.table} WHERE res = ? AND bucket < ? LIMIT 5000)`).run(res, cutoff).changes;
    }
  }
  return n;
}
