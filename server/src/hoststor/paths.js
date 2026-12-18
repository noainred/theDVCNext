// ESXi 스토리지 경로(멀티패스) 이중화 — 엣지 0.20.0 이 10분마다 읽어 호스트 보고(paths)에 싣는 config.storageDevice.multipathInfo 요약.
// 저장: host_paths(호스트 장비 하나에 한 줄 — 마지막으로 읽은 것). 판정은 pathOf 하나(가상화 화면 · 물리 서버 한 대 · 볼 것이 같이 쓴다).
//
//   LUN 마다 경로 상태(active·standby·disabled·dead·unknown)를 센다.
//     쓸 수 있는 경로(active·standby)가 하나도 없고 끊긴 경로(dead·unknown)가 있음 = 문제(그 LUN 의 데이터스토어·RDM 을 못 씀 — APD/PDL)
//     끊긴 경로가 있지만 남은 경로가 있음 = 주의(남은 것이 하나면 '경로 이중화 끊김', 둘 이상이면 '경로 일부 끊김')
//     관리자가 꺼 둔(disabled) 경로만 있음 = 참고
//     공유 스토리지(FC·FCoE·iSCSI) LUN 인데 경로가 하나뿐 = 참고(이중화 없음 — 로컬 디스크·USB 부팅 장치는 세지 않는다)
//   HBA 하나·패브릭 하나가 끊기면 그 HBA 를 지나는 LUN 이 한꺼번에 경로를 잃는다 — 그래서 끊긴 경로는 HBA 로 묶어 보여 준다(downPaths 'vmhba3:C0:T1:L5').
//   엣지는 문제 LUN 을 MAX_PROBLEMS 개까지만 보내므로 LUN 수는 엣지가 따로 센 downLuns·degradedLuns 를 쓴다.
//   읽은 지 PATH_STALE_MIN 이 넘었으면(엣지가 멈췄거나 호스트 연결이 끊겨 더 오지 않음) 판정하지 않고 stale 로 둔다.
//   경로 상태 요약은 구성 변경 기록에도 남긴다(필드 storPaths — 'LUN 24 · 정상' / 'LUN 24 · 이중화 끊김 24 (vmhba3)') — 언제 끊겼는지가 남는다.
import { numOrNull } from '../numOrNull.js';

export const PATH_STALE_MIN = 60;
const MAX_LUNS = 4096;
const MAX_PROBLEMS = 32;
const MAX_LUN_PATHS = 32;
const MAX_DOWN_PATHS = 4;
const MIN = 60000;
const PATH_RE = /^vmhba\d{1,4}:C\d{1,4}:T\d{1,5}:L\d{1,5}$/;
const ID_RE = /^[^\u0000-\u001f\u007f]{1,80}$/;
export const TRANSPORTS = Object.freeze({ fc: 'FC', fcoe: 'FCoE', iscsi: 'iSCSI', sas: 'SAS', block: '블록', pscsi: '병렬 SCSI', other: '기타' });
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** 0 이상 정수(상한 max) — 아니면 null */
const cnt = (v, max) => { const x = numOrNull(v); return x !== null && Number.isInteger(x) && x >= 0 && x <= max ? x : null; };

/** 'vmhba3:C0:T1:L5' → 'vmhba3' */
export const hbaOf = (path) => path.slice(0, path.indexOf(':'));

/** 엣지가 보낸 paths 정제 — 객체만·아는 필드만·상한. 수는 서로 맞게 자른다(공유 ≤ 전체, 하나뿐 ≤ 공유). 시각은 수신 시각을 넘지 못한다. */
export function sanitizeHostPaths(p, receivedAt = Date.now()) {
  if (!isObj(p)) return null;
  const luns = cnt(p.luns, MAX_LUNS);
  if (luns === null) return null;
  const shared = Math.min(cnt(p.shared, MAX_LUNS) ?? 0, luns);
  const single = Math.min(cnt(p.single, MAX_LUNS) ?? 0, shared);
  const downLuns = Math.min(cnt(p.downLuns, MAX_LUNS) ?? 0, luns);
  const degradedLuns = Math.min(cnt(p.degradedLuns, MAX_LUNS) ?? 0, luns - downLuns);
  const problems = [];
  for (const x of Array.isArray(p.problems) ? p.problems.slice(0, MAX_PROBLEMS) : []) {
    if (!isObj(x)) continue;
    const c = {};
    for (const k of ['active', 'standby', 'dead', 'disabled', 'unknown']) c[k] = cnt(x[k], MAX_LUN_PATHS) ?? 0;
    const total = c.active + c.standby + c.dead + c.disabled + c.unknown;
    if (!total || !(c.dead || c.unknown || c.disabled)) continue; // 문제 없는 줄은 받지 않는다
    const id = typeof x.id === 'string' && ID_RE.test(x.id.trim()) ? x.id.trim() : null;
    const downPaths = Array.isArray(x.downPaths) ? [...new Set(x.downPaths.filter((d) => typeof d === 'string' && PATH_RE.test(d)))].slice(0, MAX_DOWN_PATHS) : [];
    problems.push({ id, lunNo: cnt(x.lunNo, 99999), transport: typeof x.transport === 'string' && Object.hasOwn(TRANSPORTS, x.transport) ? x.transport : null, total, ...c, downPaths });
  }
  const r = numOrNull(p.readAt);
  return { luns, shared, single, downLuns, degradedLuns, problems, readAt: r === null || r > receivedAt || r < receivedAt - 7 * 86400000 ? receivedAt : Math.floor(r) };
}

const lost = (x) => x.dead + x.unknown;
const usable = (x) => x.active + x.standby;
/** LUN 한 줄의 판정 수준 — bad(모든 경로 끊김) · warn(일부 끊김) · info(꺼 둔 경로만) */
const lunLevel = (x) => (lost(x) ? (usable(x) ? 'warn' : 'bad') : 'info');
const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** 끊긴 경로가 지나는 HBA 별 LUN 수 — 'vmhba3 24' 처럼 많은 것 먼저. lvs 수준의 LUN 만. */
function hbasOf(problems, lvs) {
  const m = new Map();
  for (const x of problems) {
    if (!lvs.includes(lunLevel(x))) continue;
    for (const h of new Set(x.downPaths.map(hbaOf))) m.set(h, (m.get(h) || 0) + 1);
  }
  return [...m.entries()].map(([hba, luns]) => ({ hba, luns })).sort((a, b) => b.luns - a.luns || byName(a.hba, b.hba));
}
const hbaText = (hs) => (hs.length ? ` — 끊긴 경로 ${hs.slice(0, 3).map((h) => h.hba).join(', ')}${hs.length > 3 ? ' 외' : ''}` : '');
const lunName = (x) => (x.lunNo !== null ? `LUN ${x.lunNo}` : x.id ? x.id.slice(0, 24) : null);
/** '(LUN 5, LUN 6 외)' — 받은 줄 중 앞 3개, 이름을 모르면 빈 글 */
function lunList(xs, n) {
  const ns = xs.slice(0, 3).map(lunName).filter(Boolean);
  return ns.length ? `(${ns.join(', ')}${n > ns.length ? ' 외' : ''})` : '';
}

/** 구성 변경 추적 값 — 'LUN 24 · 정상' · 'LUN 24 · 모두 끊김 1 · 이중화 끊김 3 (vmhba3)'. LUN 이 없으면 null(추적하지 않음). */
export function storPathsText(data) {
  if (!data || !data.luns) return null;
  const parts = [`LUN ${data.luns}`];
  if (data.downLuns) parts.push(`모두 끊김 ${data.downLuns}`);
  if (data.degradedLuns) parts.push(`일부 끊김 ${data.degradedLuns}`);
  if (!data.downLuns && !data.degradedLuns) parts.push('정상');
  const hs = [...new Set(data.problems.filter((x) => lost(x)).flatMap((x) => x.downPaths.map(hbaOf)))].sort(byName);
  return `${parts.join(' · ')}${hs.length ? ` (${hs.slice(0, 4).join(', ')})` : ''}`.slice(0, 255);
}

const RANK = { bad: 3, warn: 2, info: 1 };

/**
 * 호스트 한 대 판정. row = { data, observedAt } | null.
 * → null(못 받음) | { readAt, observedAt, stale, luns, shared, single, downLuns, degradedLuns, problems:[{ …, level }], hbas:[{ hba, luns }], issues, tone }
 *   tone: bad|warn|info|ok|stale · issues = [{ level, label, text }]
 */
export function pathOf(row, at = Date.now()) {
  if (!row?.data) return null;
  const { data, observedAt } = row;
  const stale = at - observedAt > PATH_STALE_MIN * MIN;
  const problems = data.problems.map((x) => ({ ...x, level: lunLevel(x) }))
    .sort((a, b) => RANK[b.level] - RANK[a.level] || lost(b) - lost(a) || (a.lunNo ?? 1e9) - (b.lunNo ?? 1e9));
  const issues = [];
  if (!stale) {
    if (data.downLuns) {
      const xs = problems.filter((x) => x.level === 'bad');
      issues.push({ level: 'bad', label: '모든 경로 끊김', text: `모든 스토리지 경로가 끊긴 LUN ${data.downLuns}개${lunList(xs, data.downLuns)}${hbaText(hbasOf(problems, ['bad']))}` });
    }
    if (data.degradedLuns) {
      const xs = problems.filter((x) => x.level === 'warn');
      // 남은 경로가 하나뿐인 LUN 이 하나라도 있으면 이중화가 끊긴 것(받은 줄로만 판단 — 상한 밖 LUN 은 모름)
      const one = xs.some((x) => usable(x) === 1);
      issues.push({ level: 'warn', label: one ? '경로 이중화 끊김' : '경로 일부 끊김',
        text: `${one ? '스토리지 경로 이중화가 끊긴' : '스토리지 경로 일부가 끊긴'} LUN ${data.degradedLuns}개${hbaText(hbasOf(problems, ['warn']))}${one ? ' — 남은 경로 하나에 기대고 있습니다' : ''}` });
    }
    const off = problems.filter((x) => x.level === 'info');
    if (off.length) issues.push({ level: 'info', label: '경로 꺼둠', text: `관리자가 꺼 둔 스토리지 경로가 있는 LUN ${off.length}개${lunList(off, off.length)}` });
    if (data.single) issues.push({ level: 'info', label: '경로 하나뿐', text: `공유 스토리지 LUN ${data.single}개가 경로 하나뿐 — 이중화 없음` });
  }
  const top = issues.reduce((m, x) => Math.max(m, RANK[x.level]), 0);
  return {
    readAt: data.readAt ?? null, observedAt, stale,
    luns: data.luns, shared: data.shared, single: data.single, downLuns: data.downLuns, degradedLuns: data.degradedLuns,
    problems, hbas: hbasOf(problems, ['bad', 'warn']),
    issues,
    tone: stale ? 'stale' : top === 3 ? 'bad' : top === 2 ? 'warn' : top === 1 ? 'info' : 'ok',
  };
}

const validData = (d) => d && Number.isInteger(d.luns) && Array.isArray(d.problems);

/** 장비 id 들 → Map(id → { data, observedAt }) — 못 읽는 줄은 뺀다. */
export function hostPathsOf(db, deviceIds) {
  const out = new Map();
  if (!deviceIds.length) return out;
  for (const r of db.prepare('SELECT device_id, data, observed_at FROM host_paths WHERE device_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(deviceIds))) {
    let d = null;
    try { d = JSON.parse(r.data); } catch { d = null; }
    if (validData(d)) out.set(r.device_id, { data: d, observedAt: r.observed_at });
  }
  return out;
}

/** 보고 1건을 쓰는 함수 — 더 새 관측일 때만 덮는다. ESXi 호스트 장비 것만 넘길 것(호출하는 쪽이 거른다). */
export function hostPathsWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO host_paths (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, observed_at = excluded.observed_at WHERE excluded.observed_at >= host_paths.observed_at`);
  return (deviceId, data, at) => { up.run(deviceId, corpId, JSON.stringify(data), at); };
}

const HEAD = { warn: '스토리지 경로 일부가 끊긴 호스트', info: '스토리지 경로 이중화가 없거나 꺼 둔 경로가 있는 호스트' };
const names = (xs) => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ' 외' : ''}`;

/**
 * 클러스터 볼 것 줄(kind storpath) — 모든 경로 끊김은 호스트마다 문제 한 줄(켜진 VM 수와 함께), 주의·참고는 클러스터마다 한 줄씩.
 * 한 대뿐이면 host·deviceId 와 그 호스트의 글을 붙인다. 같은 HBA 가 여러 호스트에서 끊겼으면(패브릭 쪽 문제일 수 있음) 주의 줄에 적는다.
 * hosts = [{ name, deviceId, vmsOn, maintenance, path }].
 */
export function pathChecks(cluster, hosts) {
  const out = [];
  const by = { warn: [], info: [] };
  for (const h of hosts) {
    const p = h.path;
    if (!p || p.stale || !p.issues.length) continue;
    const bad = p.issues.filter((x) => x.level === 'bad');
    if (bad.length) {
      out.push({ level: h.maintenance ? 'warn' : 'bad', kind: 'storpath', cluster: cluster.key, host: h.name, deviceId: h.deviceId ?? null,
        text: `${h.name}: ${bad.map((x) => x.text).join(' · ')}${h.vmsOn && !h.maintenance ? ` — 켜진 VM ${h.vmsOn}대` : ''}${h.maintenance ? ' (유지보수 모드)' : ''}.` });
      continue;
    }
    const lv = p.issues.some((x) => x.level === 'warn') ? 'warn' : 'info';
    by[lv].push({ h, texts: p.issues.filter((x) => x.level === lv).map((x) => x.text) });
  }
  for (const lv of ['warn', 'info']) {
    const xs = by[lv];
    if (!xs.length) continue;
    out.push(xs.length === 1
      ? { level: lv, kind: 'storpath', cluster: cluster.key, host: xs[0].h.name, deviceId: xs[0].h.deviceId ?? null, text: `${xs[0].h.name}: ${xs[0].texts.join(' · ')}.` }
      : { level: lv, kind: 'storpath', cluster: cluster.key, text: `${cluster.name}: ${HEAD[lv]} ${xs.length}대(${names(xs.map((x) => x.h.name))})${lv === 'warn' ? ' — 여러 호스트가 함께 끊겼으면 스위치·패브릭·스토리지 포트 쪽을 먼저 보세요' : ''}.` });
  }
  return out;
}

/** 법인들의 ESXi 호스트(퇴역 제외)마다 판정 — 받은 것만. [{ row: { device_id, name, corp_id, datacenter_id, dc_code }, p }] */
function judgePaths(db, corpIds, at, datacenterIds = []) {
  if (!corpIds.length) return [];
  const out = [];
  for (const r of db.prepare(`SELECT h.device_id, h.data, h.observed_at, d.name, d.corp_id, d.datacenter_id, dc.code AS dc_code FROM host_paths h JOIN devices d ON d.id = h.device_id
    JOIN datacenters dc ON dc.id = d.datacenter_id WHERE d.type = 'esxi_host' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))) {
    if (datacenterIds.length && !datacenterIds.includes(r.datacenter_id)) continue;
    let data = null;
    try { data = JSON.parse(r.data); } catch { data = null; }
    if (!validData(data)) continue;
    out.push({ row: r, p: pathOf({ data, observedAt: r.observed_at }, at) });
  }
  return out;
}

/** 질문 항목 — all: 모든 경로 끊김 · down: 끊김(모두·이중화·일부) · single: 공유 LUN 경로 하나뿐 · off: 꺼 둔 경로 · null: 문제·주의 전부 */
export const PATH_KEYS = Object.freeze({ all: ['모든 경로 끊김'], down: ['모든 경로 끊김', '경로 이중화 끊김', '경로 일부 끊김'], single: ['경로 하나뿐'], off: ['경로 꺼둠'] });

/**
 * 스토리지 경로가 걸린 ESXi 호스트 목록(질문 '경로 끊긴 호스트'·'멀티패스 하나뿐'). 나쁜 것 먼저, 이름 순.
 * → { rows:[{ corpId, deviceId, name, dc, tone, issues, luns, downLuns, degradedLuns, hbas }], total, known(받은 지 60분 안인 호스트) }
 */
export function pathList(db, corpIds, { key = null, datacenterIds = [], names = [], limit = 200 } = {}, at = Date.now()) {
  const all = judgePaths(db, corpIds, at, datacenterIds);
  const want = key ? new Set(PATH_KEYS[key] || []) : null;
  const lows = names.map((x) => x.toLowerCase());
  const rows = [];
  for (const { row, p } of all) {
    if (p.stale) continue;
    const issues = p.issues.filter((i) => (want ? want.has(i.label) : i.level !== 'info'));
    if (!issues.length) continue;
    if (lows.length && !lows.some((x) => row.name.toLowerCase().includes(x))) continue;
    rows.push({ corpId: row.corp_id, deviceId: row.device_id, name: row.name, dc: row.dc_code, tone: issues.some((i) => i.level === 'bad') ? 'bad' : issues.some((i) => i.level === 'warn') ? 'warn' : 'info',
      issues, luns: p.luns, downLuns: p.downLuns, degradedLuns: p.degradedLuns, hbas: p.hbas });
  }
  rows.sort((a, b) => (RANK[b.tone] || 0) - (RANK[a.tone] || 0) || a.name.localeCompare(b.name));
  return { rows: rows.slice(0, limit), total: rows.length, known: all.filter((x) => !x.p.stale).length };
}

/** 요약 수 — 받은 지 60분 안인 호스트 중 모든 경로 끊긴 LUN 이 있는(bad)·경로 일부가 끊긴(warn) 호스트 수. */
export function pathCounts(db, corpIds, at = Date.now()) {
  const all = judgePaths(db, corpIds, at).filter((x) => !x.p.stale);
  return { known: all.length, bad: all.filter((x) => x.p.tone === 'bad').length, warn: all.filter((x) => x.p.tone === 'warn').length };
}
