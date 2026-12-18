// ESXi 물리 NIC 링크·업링크 이중화 — 엣지 0.16.0 이 10분마다 읽어 호스트 보고(nics)에 싣는 config.network.pnic·vswitch·proxySwitch.
// 저장: host_nics(호스트 장비 하나에 한 줄 — 마지막으로 읽은 것). 판정은 nicOf 하나(가상화 화면 · 물리 서버 한 대 · 볼 것 · 질문이 같이 쓴다).
//
//   스위치(표준 vss · 분산 vds 의 호스트 쪽)마다 업링크로 묶인 NIC 만 본다 — 묶이지 않은 포트가 꺼져 있는 것은 흔해서 보지 않는다.
//     업링크가 모두 끊김 = 문제(그 스위치를 쓰는 VM·VMkernel 이 밖으로 못 나감)
//     일부 끊김 = 주의(하나만 남으면 '이중화 끊김')
//     켜진 업링크끼리 속도가 다름 = 주의(한쪽이 낮은 속도로 협상된 경우가 많다 — 케이블·스위치 포트·SFP)
//     업링크 하나뿐 = 참고(이중화 없음)
//   업링크가 없는 스위치(내부 전용)는 보지 않는다. 링크 상태를 모르는 NIC(up = null)는 끊김에도 정상에도 세지 않는다.
//   읽은 지 NIC_STALE_MIN 이 넘었으면(엣지가 멈췄거나 호스트 연결이 끊겨 더 오지 않음) 판정하지 않고 stale 로 둔다.
//   링크 상태는 구성 변경 기록에도 남긴다(필드 nicLinks — 업링크 NIC 만, 'vmnic0 25G · vmnic1 끊김') — 언제 끊겼는지가 남는다.
import { numOrNull } from '../numOrNull.js';

export const NIC_STALE_MIN = 60;
const MAX_NICS = 32;
const MAX_SWITCHES = 16;
const MAX_UPLINKS = 16;
export const MAX_PORTGROUPS = 256;
const PG_RE = /^[^\u0000-\u001f\u007f]{1,80}$/; // 포트그룹 이름 — 제어 문자 없음
const MIN = 60000;
const DEV_RE = /^[A-Za-z0-9_.:-]{1,32}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const dev = (v) => (typeof v === 'string' && DEV_RE.test(v) ? v : null);

/** 'vmnic2' < 'vmnic10' — 숫자는 수로 비교. */
export const byDevice = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** 25000 → '25G' · 2500 → '2.5G' · 100 → '100M' · null → null */
export function speedText(mb) {
  if (mb === null || mb === undefined) return null;
  return mb >= 1000 ? `${Math.round(mb / 100) / 10}G` : `${mb}M`;
}

/** 엣지가 보낸 nics 정제 — 객체만·아는 필드만·상한. 업링크는 같은 보고의 NIC 이름만. 시각은 수신 시각을 넘지 못한다. */
export function sanitizeHostNics(n, receivedAt = Date.now()) {
  if (!isObj(n) || !Array.isArray(n.nics)) return null;
  const nics = [];
  const seen = new Set();
  for (const x of n.nics.slice(0, MAX_NICS)) {
    if (!isObj(x)) continue;
    const device = dev(x.device);
    if (!device || seen.has(device)) continue;
    seen.add(device);
    const up = x.up === true ? true : x.up === false ? false : null;
    const sp = numOrNull(x.speedMb);
    nics.push({
      device, up,
      speedMb: up && sp !== null && Number.isInteger(sp) && sp > 0 && sp <= 1000000 ? sp : null,
      duplex: up && typeof x.duplex === 'boolean' ? x.duplex : null,
      driver: str(x.driver, 64),
    });
  }
  const switches = [];
  const names = new Set();
  for (const s of Array.isArray(n.switches) ? n.switches.slice(0, MAX_SWITCHES) : []) {
    if (!isObj(s)) continue;
    const name = str(s.name, 80);
    const kind = s.kind === 'vss' || s.kind === 'vds' ? s.kind : null;
    if (!name || !kind || names.has(`${kind}|${name}`)) continue;
    names.add(`${kind}|${name}`);
    const uplinks = Array.isArray(s.uplinks) ? [...new Set(s.uplinks.map(dev).filter((d) => d && seen.has(d)))].slice(0, MAX_UPLINKS) : [];
    switches.push({ name, kind, uplinks });
  }
  // 표준 포트그룹(엣지 0.18.0+) — 보내지 않았으면 null(모름). 이름 중복은 앞의 것, VLAN 0~4095 정수만.
  let portgroups = null;
  if (Array.isArray(n.portgroups)) {
    portgroups = [];
    const pgNames = new Set();
    for (const g of n.portgroups.slice(0, MAX_PORTGROUPS)) {
      if (!isObj(g)) continue;
      const name = typeof g.name === 'string' ? g.name.trim() : '';
      if (!PG_RE.test(name) || pgNames.has(name)) continue;
      pgNames.add(name);
      const v = numOrNull(g.vlan);
      portgroups.push({ name, vlan: v !== null && Number.isInteger(v) && v >= 0 && v <= 4095 ? v : null, vswitch: str(g.vswitch, 80) });
    }
  }
  const r = numOrNull(n.readAt);
  return { nics, switches, portgroups, readAt: r === null || r > receivedAt || r < receivedAt - 7 * 86400000 ? receivedAt : Math.floor(r) };
}

/** 구성 변경 추적 값 — 업링크로 묶인 NIC 만 'vmnic0 25G · vmnic1 끊김'. 업링크가 없으면 null(추적하지 않음). */
export function nicLinksText(data) {
  if (!data) return null;
  const up = new Set(data.switches.flatMap((s) => s.uplinks));
  const parts = data.nics.filter((x) => up.has(x.device) && x.up !== null).sort((a, b) => byDevice(a.device, b.device))
    .map((x) => `${x.device} ${x.up ? speedText(x.speedMb) || '연결' : '끊김'}`);
  return parts.length ? parts.join(' · ').slice(0, 255) : null;
}

/** 스위치 하나 판정 → { level: bad|warn|info|null, label, text } */
function switchVerdict(sw, ups) {
  const live = ups.filter((x) => x.up === true);
  const down = ups.filter((x) => x.up === false);
  const list = (xs) => xs.map((x) => x.device).join(', ');
  if (!ups.length) return { level: null };
  if (!live.length && down.length) return { level: 'bad', label: '업링크 모두 끊김', text: `${sw.name}: 업링크 모두 끊김(${list(down)})` };
  if (down.length) {
    return live.length === 1
      ? { level: 'warn', label: '이중화 끊김', text: `${sw.name}: 이중화 끊김 — ${list(down)} 끊김, ${live[0].device} 하나만 남음` }
      : { level: 'warn', label: '업링크 일부 끊김', text: `${sw.name}: 업링크 ${ups.length}개 중 ${down.length}개 끊김(${list(down)})` };
  }
  const speeds = new Set(live.map((x) => x.speedMb).filter((v) => v !== null));
  if (speeds.size > 1) {
    return { level: 'warn', label: '업링크 속도 다름', text: `${sw.name}: 업링크 속도가 다름(${live.map((x) => `${x.device} ${speedText(x.speedMb) || '모름'}`).join(' · ')}) — 낮은 쪽 케이블·스위치 포트·SFP 를 확인하세요` };
  }
  if (ups.length === 1 && live.length === 1) return { level: 'info', label: '업링크 하나뿐', text: `${sw.name}: 업링크 하나뿐(${ups[0].device}) — 이중화 없음` };
  return { level: null };
}

const RANK = { bad: 3, warn: 2, info: 1 };

/**
 * 호스트 한 대 판정. row = { data, observedAt } | null.
 * → null(못 받음) | { readAt, observedAt, stale, nics, switches:[{ name, kind, uplinks:[{device, up, speedMb}], level, label, text }], issues, tone, up, total }
 *   tone: bad|warn|info|ok|stale · up/total = 업링크 NIC 중 켜진 수/상태를 아는 수
 */
export function nicOf(row, at = Date.now()) {
  if (!row?.data) return null;
  const { data, observedAt } = row;
  const stale = at - observedAt > NIC_STALE_MIN * MIN;
  const byDev = new Map(data.nics.map((x) => [x.device, x]));
  const switches = data.switches.map((sw) => {
    const ups = sw.uplinks.map((d) => byDev.get(d)).filter(Boolean).sort((a, b) => byDevice(a.device, b.device));
    const v = switchVerdict(sw, ups);
    return { name: sw.name, kind: sw.kind, uplinks: ups.map((x) => ({ device: x.device, up: x.up, speedMb: x.speedMb })), level: v.level, label: v.label ?? null, text: v.text ?? null };
  }).sort((a, b) => (RANK[b.level] || 0) - (RANK[a.level] || 0) || a.name.localeCompare(b.name));
  const issues = stale ? [] : switches.filter((s) => s.level).map((s) => ({ level: s.level, label: s.label, text: s.text, switch: s.name }));
  const top = issues.reduce((m, x) => Math.max(m, RANK[x.level]), 0);
  const upl = switches.flatMap((s) => s.uplinks).filter((x) => x.up !== null);
  return {
    readAt: data.readAt ?? null, observedAt, stale,
    nics: [...data.nics].sort((a, b) => byDevice(a.device, b.device)), switches, issues,
    // 표준 포트그룹(엣지 0.18.0+) — 모르면 null
    portgroups: Array.isArray(data.portgroups) ? [...data.portgroups].sort((a, b) => a.name.localeCompare(b.name)) : null,
    tone: stale ? 'stale' : top === 3 ? 'bad' : top === 2 ? 'warn' : top === 1 ? 'info' : 'ok',
    up: upl.filter((x) => x.up).length, total: upl.length,
  };
}

/** 장비 id 들 → Map(id → { data, observedAt }) — 못 읽는 줄은 뺀다. */
export function hostNicsOf(db, deviceIds) {
  const out = new Map();
  if (!deviceIds.length) return out;
  for (const r of db.prepare('SELECT device_id, data, observed_at FROM host_nics WHERE device_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(deviceIds))) {
    let d = null;
    try { d = JSON.parse(r.data); } catch { d = null; }
    if (d && Array.isArray(d.nics) && Array.isArray(d.switches)) out.set(r.device_id, { data: d, observedAt: r.observed_at });
  }
  return out;
}

/** 보고 1건을 쓰는 함수 — 더 새 관측일 때만 덮는다. ESXi 호스트 장비 것만 넘길 것(호출하는 쪽이 거른다). */
export function hostNicsWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO host_nics (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, observed_at = excluded.observed_at WHERE excluded.observed_at >= host_nics.observed_at`);
  return (deviceId, data, at) => { up.run(deviceId, corpId, JSON.stringify(data), at); };
}

const HEAD = { warn: '업링크 이중화가 끊기거나 속도가 다른 호스트', info: '업링크가 하나뿐인 스위치가 있는 호스트' };
const names = (xs) => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ' 외' : ''}`;

/**
 * 클러스터 볼 것 줄 — 모두 끊김은 호스트마다 문제 한 줄(켜진 VM 수와 함께), 주의·참고는 클러스터마다 한 줄씩.
 * 한 대뿐이면 host·deviceId 와 그 호스트의 글을 붙인다. hosts = [{ name, deviceId, vmsOn, maintenance, nic }].
 */
export function nicChecks(cluster, hosts) {
  const out = [];
  const by = { warn: [], info: [] };
  for (const h of hosts) {
    const n = h.nic;
    if (!n || n.stale || !n.issues.length) continue;
    const bad = n.issues.filter((x) => x.level === 'bad');
    if (bad.length) {
      out.push({ level: h.maintenance ? 'warn' : 'bad', kind: 'nic', cluster: cluster.key, host: h.name, deviceId: h.deviceId ?? null,
        text: `${h.name}: ${bad.map((x) => x.text).join(' · ')}${h.vmsOn && !h.maintenance ? ` — 켜진 VM ${h.vmsOn}대` : ''}${h.maintenance ? ' (유지보수 모드)' : ''}.` });
      continue;
    }
    const lv = n.issues.some((x) => x.level === 'warn') ? 'warn' : 'info';
    by[lv].push({ h, texts: n.issues.filter((x) => x.level === lv).map((x) => x.text) });
  }
  for (const lv of ['warn', 'info']) {
    const xs = by[lv];
    if (!xs.length) continue;
    out.push(xs.length === 1
      ? { level: lv, kind: 'nic', cluster: cluster.key, host: xs[0].h.name, deviceId: xs[0].h.deviceId ?? null, text: `${xs[0].h.name}: ${xs[0].texts.join(' · ')}.` }
      : { level: lv, kind: 'nic', cluster: cluster.key, text: `${cluster.name}: ${HEAD[lv]} ${xs.length}대(${names(xs.map((x) => x.h.name))}).` });
  }
  return out;
}

/** 법인들의 ESXi 호스트(퇴역 제외)마다 판정 — 받은 것만. [{ row: { device_id, name, corp_id, datacenter_id, dc_code }, n }] */
function judgeNics(db, corpIds, at, datacenterIds = []) {
  if (!corpIds.length) return [];
  const out = [];
  for (const r of db.prepare(`SELECT h.device_id, h.data, h.observed_at, d.name, d.corp_id, d.datacenter_id, dc.code AS dc_code FROM host_nics h JOIN devices d ON d.id = h.device_id
    JOIN datacenters dc ON dc.id = d.datacenter_id WHERE d.type = 'esxi_host' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))) {
    if (datacenterIds.length && !datacenterIds.includes(r.datacenter_id)) continue;
    let data = null;
    try { data = JSON.parse(r.data); } catch { data = null; }
    if (!data || !Array.isArray(data.nics) || !Array.isArray(data.switches)) continue;
    out.push({ row: r, n: nicOf({ data, observedAt: r.observed_at }, at) });
  }
  return out;
}

/** 질문 항목 — down: 끊김(모두·이중화·일부) · speed: 속도 다름 · single: 업링크 하나뿐 · null: 문제·주의 전부 */
export const NIC_KEYS = Object.freeze({ down: ['업링크 모두 끊김', '이중화 끊김', '업링크 일부 끊김'], speed: ['업링크 속도 다름'], single: ['업링크 하나뿐'] });

/**
 * 업링크가 걸린 ESXi 호스트 목록(질문 '업링크 끊긴 호스트'·'NIC 속도 다른 호스트'). 나쁜 것 먼저, 이름 순.
 * → { rows:[{ corpId, deviceId, name, dc, tone, issues, up, total }], total, known(받은 지 60분 안인 호스트) }
 */
export function nicList(db, corpIds, { key = null, datacenterIds = [], names = [], limit = 200 } = {}, at = Date.now()) {
  const all = judgeNics(db, corpIds, at, datacenterIds);
  const want = key ? new Set(NIC_KEYS[key] || []) : null;
  const lows = names.map((x) => x.toLowerCase());
  const rows = [];
  for (const { row, n } of all) {
    if (n.stale) continue;
    const issues = n.issues.filter((i) => (want ? want.has(i.label) : i.level !== 'info'));
    if (!issues.length) continue;
    if (lows.length && !lows.some((x) => row.name.toLowerCase().includes(x))) continue;
    rows.push({ corpId: row.corp_id, deviceId: row.device_id, name: row.name, dc: row.dc_code, tone: issues.some((i) => i.level === 'bad') ? 'bad' : issues.some((i) => i.level === 'warn') ? 'warn' : 'info', issues, up: n.up, total: n.total });
  }
  rows.sort((a, b) => (RANK[b.tone] || 0) - (RANK[a.tone] || 0) || a.name.localeCompare(b.name));
  return { rows: rows.slice(0, limit), total: rows.length, known: all.filter((x) => !x.n.stale).length };
}

/** 요약 수 — 받은 지 60분 안인 호스트 중 모두 끊김(bad)·주의(warn) 호스트 수. */
export function nicCounts(db, corpIds, at = Date.now()) {
  const all = judgeNics(db, corpIds, at).filter((x) => !x.n.stale);
  return { known: all.length, bad: all.filter((x) => x.n.tone === 'bad').length, warn: all.filter((x) => x.n.tone === 'warn').length };
}
