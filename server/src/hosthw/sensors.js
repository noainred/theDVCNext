// ESXi 하드웨어 센서(vCenter 경유) — 엣지 0.21.0 이 10분마다 읽어 호스트 보고(sensors)에 싣는 runtime.healthSystemRuntime 요약.
// vSphere 클라이언트 '하드웨어 상태' 탭과 같은 값(IPMI 숫자 센서 + 메모리·CPU·저장 장치 요소)이라 BMC(Redfish) 계정이 없는 호스트도 하드웨어 이상을 본다.
// 저장: host_sensors(호스트 장비 하나에 한 줄 — 마지막으로 읽은 것). 판정은 sensorOf 하나(가상화 화면 · 물리 서버 한 대 · 볼 것 · 요약 수가 같이 쓴다).
//
//   빨강 센서·요소 = 문제 '센서 위험' · 노랑 = 주의 '센서 경고'. 상태 모름(임계값 없는 센서 등)은 세기만 하고 판정하지 않는다.
//   엣지는 노랑·빨강 센서를 MAX_PROBLEMS 개까지만 보내므로 수는 엣지가 센 red·yellow 를 쓴다.
//   읽은 지 SENSOR_STALE_MIN 이 넘었으면 판정하지 않고 stale 로 둔다.
//   이벤트는 만들지 않는다 — vCenter 기본 경보 'Host hardware sensor status' 가 같은 상태로 울려 경보 수집으로 이미 보인다. Redfish 하드웨어와는 출처가 달라 따로 보여 준다.
import { numOrNull } from '../numOrNull.js';

export const SENSOR_STALE_MIN = 60;
const MAX_SENSORS = 4096;
const MAX_PROBLEMS = 24;
const MAX_PARTS = 16;
const MIN = 60000;
const TEXT_RE = /^[^\u0000-\u001f\u007f]{1,160}$/;
export const SENSOR_TYPES = Object.freeze({ temperature: '온도', fan: '팬', power: '전원', voltage: '전압', processor: 'CPU', memory: '메모리', storage: '저장 장치', systemBoard: '메인보드',
  battery: '배터리', bios: 'BIOS', cable: '케이블', watchdog: '워치독', other: '기타' });
export const PART_KO = Object.freeze({ memory: '메모리', cpu: 'CPU', storage: '저장 장치' });
const STATES = new Set(['yellow', 'red']);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const cnt = (v) => { const x = numOrNull(v); return x !== null && Number.isInteger(x) && x >= 0 && x <= MAX_SENSORS ? x : null; };
const text = (v, n) => { const t = typeof v === 'string' ? v.trim() : ''; return TEXT_RE.test(t) ? t.slice(0, n) : null; };

/** 엣지가 보낸 sensors 정제 — 객체만·아는 필드만·상한. 상태별 수는 합이 전체를 넘지 않게 자른다. 시각은 수신 시각을 넘지 못한다. */
export function sanitizeHostSensors(s, receivedAt = Date.now()) {
  if (!isObj(s)) return null;
  const total = cnt(s.total);
  if (total === null) return null;
  let left = total;
  const take = (v) => { const x = Math.min(cnt(v) ?? 0, left); left -= x; return x; };
  const red = take(s.red); const yellow = take(s.yellow); const unknown = take(s.unknown); const green = take(s.green);
  const problems = [];
  for (const x of Array.isArray(s.problems) ? s.problems.slice(0, MAX_PROBLEMS) : []) {
    if (!isObj(x) || !STATES.has(x.state)) continue;
    const r = numOrNull(x.reading);
    problems.push({ name: text(x.name, 160), type: typeof x.type === 'string' && Object.hasOwn(SENSOR_TYPES, x.type) ? x.type : 'other', state: x.state,
      reading: r !== null && Math.abs(r) < 1e9 ? Math.round(r * 100) / 100 : null, unit: text(x.unit, 24) });
  }
  const parts = [];
  for (const x of Array.isArray(s.parts) ? s.parts.slice(0, MAX_PARTS) : []) {
    if (!isObj(x) || !STATES.has(x.state) || typeof x.part !== 'string' || !Object.hasOwn(PART_KO, x.part)) continue;
    parts.push({ part: x.part, name: text(x.name, 160), state: x.state });
  }
  const t = numOrNull(s.readAt);
  return { total, green, yellow, red, unknown, problems, parts, readAt: t === null || t > receivedAt || t < receivedAt - 7 * 86400000 ? receivedAt : Math.floor(t) };
}

const RANK = { bad: 3, warn: 2, info: 1 };
/** '1,200 RPM' · '41 Degrees C' — 값을 모르거나 단위가 없으면(상태만 알리는 이산 센서 — 읽음 값에 뜻이 없다) null */
export function readingText(x) {
  if (x.reading === null || x.reading === undefined || !x.unit) return null;
  return `${x.reading.toLocaleString('en-US')}${x.unit ? ` ${x.unit}` : ''}`;
}
/** 'Power Supply 2 PS2 Status --- Power Supply AC lost' 처럼 긴 이름은 앞 60자 */
const short = (n) => (n ? (n.length > 60 ? `${n.slice(0, 59)}…` : n) : '(이름 없음)');
function listText(items, n) {
  const xs = items.slice(0, 2).map((x) => `${x.kind} ${short(x.name)}${x.value ? ` ${x.value}` : ''}`);
  return `${xs.join(', ')}${n > xs.length ? ' 외' : ''}`;
}

/**
 * 호스트 한 대 판정. row = { data, observedAt } | null.
 * → null(못 받음) | { readAt, observedAt, stale, total, green, yellow, red, unknown, problems, parts, issues:[{ level, label, text }], tone }
 *   tone: bad|warn|ok|stale. 빨강 = 센서 빨강 수 + 빨강 요소 수 · 노랑도 같게.
 */
export function sensorOf(row, at = Date.now()) {
  if (!row?.data) return null;
  const { data, observedAt } = row;
  const stale = at - observedAt > SENSOR_STALE_MIN * MIN;
  const items = (lv) => [
    ...data.problems.filter((x) => x.state === lv).map((x) => ({ kind: SENSOR_TYPES[x.type] || '기타', name: x.name, value: readingText(x) })),
    ...data.parts.filter((x) => x.state === lv).map((x) => ({ kind: PART_KO[x.part], name: x.name, value: null })),
  ];
  const issues = [];
  if (!stale) {
    const red = data.red + data.parts.filter((x) => x.state === 'red').length;
    const yellow = data.yellow + data.parts.filter((x) => x.state === 'yellow').length;
    if (red) issues.push({ level: 'bad', label: '센서 위험', count: red, text: `하드웨어 센서 위험 ${red}개(${listText(items('red'), red)})` });
    if (yellow) issues.push({ level: 'warn', label: '센서 경고', count: yellow, text: `하드웨어 센서 경고 ${yellow}개(${listText(items('yellow'), yellow)})` });
  }
  const top = issues.reduce((m, x) => Math.max(m, RANK[x.level]), 0);
  const sortP = (a, b) => (a.state === b.state ? 0 : a.state === 'red' ? -1 : 1);
  return {
    readAt: data.readAt ?? null, observedAt, stale,
    total: data.total, green: data.green, yellow: data.yellow, red: data.red, unknown: data.unknown,
    problems: [...data.problems].sort(sortP), parts: [...data.parts].sort(sortP), issues,
    tone: stale ? 'stale' : top === 3 ? 'bad' : top === 2 ? 'warn' : 'ok',
  };
}

const validData = (d) => d && Number.isInteger(d.total) && Array.isArray(d.problems) && Array.isArray(d.parts);

/** 장비 id 들 → Map(id → { data, observedAt }) — 못 읽는 줄은 뺀다. */
export function hostSensorsOf(db, deviceIds) {
  const out = new Map();
  if (!deviceIds.length) return out;
  for (const r of db.prepare('SELECT device_id, data, observed_at FROM host_sensors WHERE device_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(deviceIds))) {
    let d = null;
    try { d = JSON.parse(r.data); } catch { d = null; }
    if (validData(d)) out.set(r.device_id, { data: d, observedAt: r.observed_at });
  }
  return out;
}

/** 보고 1건을 쓰는 함수 — 더 새 관측일 때만 덮는다. ESXi 호스트 장비 것만 넘길 것(호출하는 쪽이 거른다). */
export function hostSensorsWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO host_sensors (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, observed_at = excluded.observed_at WHERE excluded.observed_at >= host_sensors.observed_at`);
  return (deviceId, data, at) => { up.run(deviceId, corpId, JSON.stringify(data), at); };
}

const names = (xs) => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ' 외' : ''}`;

/**
 * 클러스터 볼 것 줄(kind sensor) — 위험은 호스트마다 문제 한 줄(유지보수 모드면 주의), 경고는 클러스터마다 한 줄(한 대면 그 호스트 글).
 * hosts = [{ name, deviceId, vmsOn, maintenance, sensor }].
 */
export function sensorChecks(cluster, hosts) {
  const out = [];
  const warn = [];
  for (const h of hosts) {
    const s = h.sensor;
    if (!s || s.stale || !s.issues.length) continue;
    const bad = s.issues.filter((x) => x.level === 'bad');
    if (bad.length) {
      out.push({ level: h.maintenance ? 'warn' : 'bad', kind: 'sensor', cluster: cluster.key, host: h.name, deviceId: h.deviceId ?? null,
        text: `${h.name}: ${s.issues.map((x) => x.text).join(' · ')}${h.vmsOn && !h.maintenance ? ` — 켜진 VM ${h.vmsOn}대` : ''}${h.maintenance ? ' (유지보수 모드)' : ''}.` });
      continue;
    }
    warn.push({ h, texts: s.issues.map((x) => x.text) });
  }
  if (warn.length === 1) out.push({ level: 'warn', kind: 'sensor', cluster: cluster.key, host: warn[0].h.name, deviceId: warn[0].h.deviceId ?? null, text: `${warn[0].h.name}: ${warn[0].texts.join(' · ')}.` });
  else if (warn.length) out.push({ level: 'warn', kind: 'sensor', cluster: cluster.key, text: `${cluster.name}: 하드웨어 센서 경고가 있는 호스트 ${warn.length}대(${names(warn.map((x) => x.h.name))}).` });
  return out;
}

/** 요약 수 — 받은 지 60분 안인 ESXi 호스트(퇴역 제외) 중 센서 위험(bad)·경고(warn) 호스트 수. */
export function sensorCounts(db, corpIds, at = Date.now()) {
  if (!corpIds.length) return { known: 0, bad: 0, warn: 0 };
  let known = 0; let bad = 0; let warn = 0;
  for (const r of db.prepare(`SELECT h.data, h.observed_at FROM host_sensors h JOIN devices d ON d.id = h.device_id
    WHERE d.type = 'esxi_host' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))) {
    let data = null;
    try { data = JSON.parse(r.data); } catch { data = null; }
    if (!validData(data)) continue;
    const s = sensorOf({ data, observedAt: r.observed_at }, at);
    if (s.stale) continue;
    known += 1;
    if (s.tone === 'bad') bad += 1; else if (s.tone === 'warn') warn += 1;
  }
  return { known, bad, warn };
}
