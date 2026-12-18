// 인프라 구성 변경 — vCenter · ESXi 호스트 · 물리 서버에서 엣지가 관측한 구성 변경(config_changes)을 기간·종류로 모아 본다(조회만).
//
//   '어젯밤 무엇이 바뀌었나' 를 한 화면에서: ESXi·vCenter 버전/빌드, BIOS·BMC 펌웨어, 보안 구성(SSH·Shell·NTP·잠금 모드·syslog·MOB…),
//   재부팅(부팅 시각이 바뀜)·재부팅 필요, 업링크·스토리지 경로 링크, 하드웨어 구성. 사람이 포탈에서 바꾼 것(감사 기록)은 장비 타임라인에 있다.
//   묶음: 같은 법인에서 같은 항목이 같은 값으로(old→new) 바뀐 줄이 GROUP_GAP_MS 안에 이어지면 한 묶음(롤링 업그레이드·NTP 일괄 변경).
//   부팅 시각은 값이 호스트마다 달라 항목만으로 묶는다('재부팅 N대'). 시각은 엣지가 바뀐 값을 받은 때(실제 변경은 그 앞 수집 이후 어느 때).
//   범위: 장비가 지금 속한 법인(은퇴 장비 제외). 읽는 줄은 MAX_ROWS 까지(넘으면 truncated) — 최근 것부터.
import { CONFIG_FIELDS } from '../inventory/inventory.js';

const DAY = 86400000;
const KST = 9 * 3600000;
export const CHANGE_DAYS = Object.freeze([1, 7, 30, 90]);
export const GROUP_GAP_MS = 2 * 3600000;
const MAX_ROWS = 20000;
const MAX_GROUPS = 300;
const MAX_DEVICES = 60;
const TYPES = ['vcenter', 'esxi_host', 'server'];

export const CHANGE_CATS = Object.freeze({ version: '버전·빌드', firmware: '펌웨어', security: '보안 구성', boot: '재부팅', link: '링크·경로', hardware: '하드웨어', cert: '인증서', other: '기타' });
const CAT_OF = {
  vcVersion: 'version', vcBuild: 'version', esxiVersion: 'version', esxiBuild: 'version', storageVersion: 'version', netVersion: 'version',
  bios: 'firmware', bmcFirmware: 'firmware',
  sshRunning: 'security', sshPolicy: 'security', shellRunning: 'security', shellPolicy: 'security', ntpServers: 'security', ntpdRunning: 'security', lockdown: 'security',
  syslogHost: 'security', mobEnabled: 'security', lockFailures: 'security', shellIdleTimeout: 'security', shellTimeout: 'security',
  rebootRequired: 'boot', bootTime: 'boot',
  nicLinks: 'link', storPaths: 'link',
  vendor: 'hardware', model: 'hardware', serial: 'hardware', cpuCount: 'hardware', memoryGiB: 'hardware',
  certFingerprint: 'cert',
};
export const catOf = (field) => CAT_OF[field] || 'other';
const kstDay = (ms) => new Date(ms + KST).toISOString().slice(0, 10);

// 버전과 빌드가 같은 장비·같은 시각에 함께 바뀌면 한 줄로('ESXi 8.0.2 (22380479) → 8.0.3 (24022510)')
const PAIRS = Object.freeze({ esxiBuild: ['esxiVersion', 'ESXi'], vcBuild: ['vcVersion', 'vCenter'] });
export const REPEAT_BOOTS = 3; // 기간 안에 같은 장비가 이만큼(이상) 재부팅하면 한 줄('재부팅 N번 — 되풀이')
const MAX_TIMES = 24;

function mergePairs(rows) {
  const ver = new Map();
  for (const r of rows) for (const [, [vf]] of Object.entries(PAIRS)) if (r.field === vf) ver.set(`${r.deviceId}|${r.ts}|${vf}`, r);
  const drop = new Set();
  const out = rows.map((r) => {
    const p = PAIRS[r.field];
    const v = p ? ver.get(`${r.deviceId}|${r.ts}|${p[0]}`) : null;
    if (!v) return r;
    drop.add(v);
    const both = (a, b) => (a == null && b == null ? null : `${a ?? '—'} (${b ?? '—'})`);
    return { ...r, label: p[1], old: both(v.old, r.old), new: both(v.new, r.new) };
  });
  return out.filter((r) => !drop.has(r));
}

/**
 * 순수 — 시각 오름차순 줄 [{ id, ts, field, old, new, corpCode, deviceId, deviceName, type, dc }] → 묶음(최근 것 먼저).
 * 묶음 { id, cat, field, label, old, new, at(첫 줄), last(마지막 줄), corpCode, count, hosts, devices:[{ id, name, type, dc, ts, new }], repeat?, times? }
 * 같은 장비가 기간 안에 REPEAT_BOOTS 번 이상 재부팅했으면 그 장비의 부팅 줄은 한 묶음(repeat = 횟수, times = 부팅 시각 최근 것부터).
 */
export function groupChanges(rows) {
  const boots = new Map();
  for (const r of rows) if (r.field === 'bootTime') boots.set(r.deviceId, (boots.get(r.deviceId) || 0) + 1);
  const open = new Map();
  const groups = [];
  const repeats = new Map();
  for (const r of mergePairs(rows)) {
    if (r.field === 'bootTime' && boots.get(r.deviceId) >= REPEAT_BOOTS) {
      let g = repeats.get(r.deviceId);
      if (!g) {
        g = { id: r.id, cat: 'boot', field: 'bootTime', label: CONFIG_FIELDS.bootTime, old: null, new: null, at: r.ts, last: r.ts, corpCode: r.corpCode, count: 0,
          devices: [{ id: r.deviceId, name: r.deviceName, type: r.type, dc: r.dc, ts: r.ts, new: r.new }], seen: new Set([r.deviceId]), repeat: 0, times: [] };
        repeats.set(r.deviceId, g);
        groups.push(g);
      }
      g.last = r.ts; g.count += 1; g.repeat += 1; g.devices[0].ts = r.ts; g.devices[0].new = r.new;
      g.times.unshift(r.new);
      continue;
    }
    const key = r.field === 'bootTime' ? `${r.corpCode}|bootTime` : `${r.corpCode}|${r.field}|${r.label || ''}|${r.old ?? ''}|${r.new ?? ''}`;
    let g = open.get(key);
    if (!g || r.ts - g.last > GROUP_GAP_MS) {
      g = { id: r.id, cat: catOf(r.field), field: r.field, label: r.label || CONFIG_FIELDS[r.field] || r.field, old: r.field === 'bootTime' ? null : r.old, new: r.field === 'bootTime' ? null : r.new,
        at: r.ts, last: r.ts, corpCode: r.corpCode, count: 0, devices: [], seen: new Set() };
      open.set(key, g);
      groups.push(g);
    }
    g.last = r.ts;
    g.count += 1;
    if (!g.seen.has(r.deviceId) && g.devices.length < MAX_DEVICES) g.devices.push({ id: r.deviceId, name: r.deviceName, type: r.type, dc: r.dc, ts: r.ts, new: r.field === 'bootTime' ? r.new : undefined });
    g.seen.add(r.deviceId);
  }
  return groups.map(({ seen, times, ...g }) => ({ ...g, hosts: seen.size, ...(times ? { times: times.slice(0, MAX_TIMES) } : {}) })).sort((a, b) => b.last - a.last || b.id - a.id);
}

/**
 * corps: 볼 수 있는 법인 [{ id, code }], days ∈ CHANGE_DAYS, cat: CHANGE_CATS 키 또는 null.
 * → { from, to, days, groups(거른 뒤, 최근 MAX_GROUPS), counts:{ total(줄), groups, byCat:{ cat: 줄 수 } }, byDay:[{ day, n, byCat }], truncated, more }
 */
/** 기간 [from, to] 의 변경 줄(시각 오름차순, 최근 MAX_ROWS 줄) — infraChanges·changeFacts 공용. */
function changeRows(db, corps, from, to) {
  const code = new Map(corps.map((c) => [c.id, c.code]));
  const raw = db.prepare(`SELECT c.id, c.ts, c.field, c.old_value, c.new_value, d.id AS device_id, d.name, d.type, d.corp_id, dc.code AS dc_code
    FROM config_changes c JOIN devices d ON d.id = c.device_id LEFT JOIN datacenters dc ON dc.id = d.datacenter_id
    WHERE c.ts >= ? AND c.ts <= ? AND d.status != 'retired' AND d.type IN (SELECT value FROM json_each(?)) AND d.corp_id IN (SELECT value FROM json_each(?))
    ORDER BY c.ts DESC, c.id DESC LIMIT ?`).all(from, to, JSON.stringify(TYPES), JSON.stringify(corps.map((c) => c.id)), MAX_ROWS + 1);
  const rows = raw.slice(0, MAX_ROWS).reverse().map((r) => ({ id: r.id, ts: r.ts, field: r.field, old: r.old_value, new: r.new_value,
    corpCode: code.get(r.corp_id) || '?', deviceId: r.device_id, deviceName: r.name, type: r.type, dc: r.dc_code || null }));
  return { rows, truncated: raw.length > MAX_ROWS };
}

export function infraChanges(db, corps, { days = 7, cat = null } = {}, at = Date.now()) {
  const from = at - days * DAY;
  const empty = { from, to: at, days, groups: [], counts: { total: 0, groups: 0, byCat: {} }, byDay: [], truncated: false, more: false };
  if (!corps.length) return empty;
  const { rows, truncated } = changeRows(db, corps, from, at);
  const byCat = {};
  const dayMap = new Map();
  const first = Date.parse(`${kstDay(from)}T00:00:00Z`); // KST 날짜를 UTC 자정으로 놓고 하루씩 — 첫날은 기간 시작부터라 일부만
  for (let i = 0; i <= days; i += 1) {
    const t = new Date(first + i * DAY).toISOString().slice(0, 10);
    if (t > kstDay(at)) break;
    dayMap.set(t, { day: t, n: 0, byCat: {} });
  }
  for (const r of rows) {
    const k = catOf(r.field);
    byCat[k] = (byCat[k] || 0) + 1;
    const d = dayMap.get(kstDay(r.ts));
    if (d) { d.n += 1; d.byCat[k] = (d.byCat[k] || 0) + 1; }
  }
  const all = groupChanges(rows);
  const picked = cat ? all.filter((g) => g.cat === cat) : all;
  return { from, to: at, days, groups: picked.slice(0, MAX_GROUPS), counts: { total: rows.length, groups: all.length, byCat }, byDay: [...dayMap.values()], truncated, more: picked.length > MAX_GROUPS };
}

/**
 * 아침 요약·주간 리포트용 수 — 기간 [from, to] 의 변경 줄 수(종류별)·묶음 수·되풀이 재부팅 장비(많은 순 5)·버전/빌드 묶음(최근 5).
 * → { total, groups, byCat, cats:[{ key, label, n }], repeats:[{ name, deviceId, n }], upgrades:[{ label, old, new, hosts }] } — 법인이 없으면 null.
 */
export function changeFacts(db, corps, from, to) {
  if (!corps.length) return null;
  const { rows } = changeRows(db, corps, from, to);
  const byCat = {};
  for (const r of rows) { const k = catOf(r.field); byCat[k] = (byCat[k] || 0) + 1; }
  const groups = groupChanges(rows);
  return {
    total: rows.length, groups: groups.length, byCat,
    cats: Object.keys(CHANGE_CATS).filter((k) => byCat[k]).map((k) => ({ key: k, label: CHANGE_CATS[k], n: byCat[k] })), // 화면용(종류 순서·이름)
    repeats: groups.filter((g) => g.repeat).sort((a, b) => b.repeat - a.repeat).slice(0, 5).map((g) => ({ name: g.devices[0].name, deviceId: g.devices[0].id, n: g.repeat })),
    upgrades: groups.filter((g) => g.cat === 'version').slice(0, 5).map((g) => ({ label: g.label, old: g.old, new: g.new, hosts: g.hosts })),
  };
}
