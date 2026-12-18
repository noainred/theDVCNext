// 서비스 — 여러 종류의 서버(VM · 물리 장비)를 업무 단위로 묶어 한 화면에서 본다(컴퓨팅 › 서비스).
//
//   소속 판정(VM 하나는 서비스 하나에만):
//     1) 직접 지정(service_pins)  2) VM 이름 패턴(* 만 쓰는 글롭, 대소문자 무시) — 여러 서비스가 맞으면 패턴의 글자 수(* 뺀)가 긴 것, 같으면 먼저 만든 서비스.
//   물리 장비(서버·스토리지·스위치 등)는 장비 태그 service:<key> 로 들어온다 — 태그가 여럿이면 여러 서비스에 함께 보인다.
//   역할 = VM 이름에서 끝 번호를 뗀 것(kr-erp-web-01 → kr-erp-web, 화면에는 마지막 낱말 web). 끝 번호만 다른 VM 은 같은 역할의 복제본으로 본다.
//
//   살펴볼 것(insights) — 저장하지 않고 조회 때 만든다. 판정은 이 파일 하나:
//     bad  : 같은 역할의 켜진 VM 2대 이상이 모두 한 호스트에 있음(그 호스트가 멈추면 역할 전체가 멈춤) · 구성원 VM 이 놓인 호스트가 장애 ·
//            구성원 장비 장애 · 하드웨어 위험 · 경보 빨강 VM · 접근 불가 데이터스토어
//     warn : 보고 끊긴 호스트·장비 · 유지보수 모드 호스트에 켜진 VM · 하드웨어 경고 · 데이터스토어 DS_WARN% 이상
//     info : 역할의 VM 이 모두 꺼짐 · VM 점검 깃발 수 · 구성원 없음
//   못 읽은 값(null)은 정상에도 문제에도 넣지 않는다.
import { vmCell, healthOf } from '../compute/compute.js';
import { MAINT_FRESH_MS } from '../hostmaint/hostmaint.js';
import { colToTags } from '../tags.js';

export const TIERS = Object.freeze({ 1: '핵심', 2: '중요', 3: '일반' });
export const MAX_SERVICES_PER_CORP = 300;
export const MAX_PATTERNS = 10;
export const MAX_PINS = 200;
export const MAX_DEPS = 20;
export const DS_WARN = 85; // 데이터스토어 사용률 경고 기준(%) — 데이터스토어 이벤트 기본값과 같다
export const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/; // 장비 태그 service:<key> 의 값으로 쓰인다(tags.js 형식의 부분집합)
const MAX_SQUARES = 80;
const SUGGEST_MAX = 8;
const SEP = '-_.';
const LEVEL_RANK = { bad: 0, warn: 1, info: 2 };

/** 글롭 패턴 검사 — 1~100자, 제어 문자 없음, * 를 뺀 글자 2개 이상. 정규화(trim)한 값 또는 null. */
export function cleanPattern(p) {
  if (typeof p !== 'string') return null;
  const s = p.trim();
  if (!s || s.length > 100) return null;
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) < 32 || s.charCodeAt(i) === 127) return null;
  if (s.replaceAll('*', '').length < 2) return null;
  return s;
}

/** 글롭 → 조각. 정규식을 만들지 않는다(입력이 무엇이든 선형 — 앞·뒤 조각 고정 후 가운데 조각을 왼쪽부터 indexOf). */
export function compileGlob(p) {
  const parts = p.toLowerCase().split('*');
  return { parts, lit: parts.reduce((a, x) => a + x.length, 0) };
}
/** name 은 소문자여야 한다. */
export function globMatch(g, name) {
  const { parts } = g;
  if (parts.length === 1) return name === parts[0];
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let pos = first.length;
  const limit = name.length - last.length;
  for (let i = 1; i < parts.length - 1; i += 1) {
    if (!parts[i]) continue;
    const at = name.indexOf(parts[i], pos);
    if (at < 0 || at + parts[i].length > limit) return false;
    pos = at + parts[i].length;
  }
  return true;
}

/** 역할 = 끝 번호(와 그 앞 구분자 하나)를 뗀 이름. 끝 번호가 없으면 이름 그대로. */
export function roleStem(name) {
  let i = name.length;
  while (i > 0 && name.charCodeAt(i - 1) >= 48 && name.charCodeAt(i - 1) <= 57) i -= 1;
  if (i === name.length || i === 0) return name;
  if (SEP.includes(name[i - 1])) i -= 1;
  return i > 0 ? name.slice(0, i) : name;
}
const lastCut = (s) => Math.max(...[...SEP].map((c) => s.lastIndexOf(c)));
/** 화면용 역할 이름 — 역할의 마지막 낱말. */
export function roleLabel(stem) {
  const cut = lastCut(stem);
  return cut >= 0 && cut < stem.length - 1 ? stem.slice(cut + 1) : stem;
}
/** 서비스 미지정 VM 묶기 — 역할의 마지막 낱말을 * 로(kr-erp-web-01 → kr-erp-*). 낱말이 하나뿐이면 null. suggestKey 는 그 앞 낱말. */
export function candidateOf(name) {
  const stem = roleStem(name);
  const cut = lastCut(stem);
  if (cut <= 0) return null;
  const head = stem.slice(0, cut);
  const hc = lastCut(head);
  const word = (hc >= 0 ? head.slice(hc + 1) : head).toLowerCase();
  return { pattern: `${stem.slice(0, cut + 1)}*`, suggestKey: KEY_RE.test(word) ? word : '' };
}

export const parsePatterns = (col) => {
  try { const a = JSON.parse(col || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; }
};
const inCorps = 'IN (SELECT value FROM json_each(?))';

/**
 * VM → 서비스 판정기 — 소속 규칙 그대로(1. 직접 지정 2. 이름 패턴 — 긴 패턴 먼저, 같으면 먼저 만든 서비스, 새 서비스 -1 은 맨 뒤).
 * services: Map(id → 행+patterns). 반환 (v: { corp_id, vcenter_id, vm_key, name }) → { sid|null, pinned }.
 * 지금 VM 목록에 없는 VM(변경 기록의 '빠짐')도 같은 규칙으로 판정할 수 있다.
 */
function vmMatcher(db, corpIds, services) {
  const arg = JSON.stringify(corpIds);
  const globs = new Map(); // corp → [{ sid, g }]
  for (const s of services.values()) {
    for (const p of s.patterns) {
      if (!globs.has(s.corp_id)) globs.set(s.corp_id, []);
      globs.get(s.corp_id).push({ sid: s.id, g: compileGlob(p) });
    }
  }
  const order = (x) => (x.sid < 0 ? Number.MAX_SAFE_INTEGER : x.sid);
  for (const list of globs.values()) list.sort((a, b) => b.g.lit - a.g.lit || order(a) - order(b));
  const pins = new Map(db.prepare(`SELECT vcenter_id, vm_key, service_id FROM service_pins WHERE corp_id ${inCorps}`).all(arg).map((r) => [`${r.vcenter_id}|${r.vm_key}`, r.service_id]));
  return (v) => {
    const pin = pins.get(`${v.vcenter_id}|${v.vm_key}`);
    if (pin !== undefined && services.has(pin)) return { sid: pin, pinned: true };
    const list = globs.get(v.corp_id);
    if (list) {
      const n = v.name.toLowerCase();
      for (const x of list) if (globMatch(x.g, n)) return { sid: x.sid, pinned: false };
    }
    return { sid: null, pinned: false };
  };
}
/** 저장된 서비스로 만든 VM → 서비스 판정기(변경 기록 등 조회용). */
export function vmServiceMatcher(db, corpIds) {
  const services = new Map(db.prepare(`SELECT id, corp_id, vm_patterns FROM services WHERE corp_id ${inCorps} ORDER BY id`).all(JSON.stringify(corpIds))
    .map((s) => [s.id, { ...s, patterns: parsePatterns(s.vm_patterns) }]));
  return vmMatcher(db, corpIds, services);
}

/**
 * 소속 계산. override = { corpId, id, patterns } 를 주면 그 서비스(id 가 없으면 새 서비스 -1)의 패턴을 바꿔 계산한다(미리보기).
 * 반환 { services: Map(id → 행+patterns), vms: [행+sid+pinned], devices: [{ 행, sids }] }
 */
export function membership(db, corpIds, override = null) {
  const arg = JSON.stringify(corpIds);
  const services = new Map();
  for (const s of db.prepare(`SELECT * FROM services WHERE corp_id ${inCorps} ORDER BY id`).all(arg)) services.set(s.id, { ...s, patterns: parsePatterns(s.vm_patterns) });
  if (override) {
    const id = override.id ?? -1;
    const cur = services.get(id);
    services.set(id, { ...(cur || { id, corp_id: override.corpId, name: '' }), key: override.key || cur?.key || '', patterns: override.patterns });
  }
  const match = vmMatcher(db, corpIds, services);
  const vms = db.prepare(`SELECT v.*, d.name AS vcenter_name, dc.code AS dc_code FROM vms v JOIN devices d ON d.id = v.vcenter_id JOIN datacenters dc ON dc.id = d.datacenter_id
    WHERE v.corp_id ${inCorps} AND d.status != 'retired' ORDER BY v.name`).all(arg);
  for (const v of vms) {
    const m = match(v);
    v.pinned = m.pinned;
    v.sid = m.sid;
  }
  const byKey = new Map([...services.values()].map((s) => [`${s.corp_id}|${s.key}`, s.id]));
  const devices = [];
  for (const d of db.prepare(`SELECT d.id, d.corp_id, d.datacenter_id, d.name, d.type, d.tags, dc.code AS dc_code FROM devices d JOIN datacenters dc ON dc.id = d.datacenter_id
      WHERE d.corp_id ${inCorps} AND d.status != 'retired' AND (' ' || d.tags) LIKE '% service:%' ORDER BY d.name`).all(arg)) {
    const sids = colToTags(d.tags).filter((t) => t.startsWith('service:')).map((t) => byKey.get(`${d.corp_id}|${t.slice(8)}`)).filter((x) => x !== undefined);
    if (sids.length) devices.push({ ...d, sids });
  }
  return { services, vms, devices };
}

/** 장비 하나의 색 — 장애 빨강 · 보고 끊김 주황 · 보고 없음 회색 · 하드웨어 위험 빨강/경고 주황. */
function deviceTone(state, hwHealth) {
  if (state === 'down' || hwHealth === 'critical') return 'bad';
  if (state === 'stale' || hwHealth === 'warning') return 'warn';
  return state === 'up' ? 'ok' : 'off';
}

/** 볼 수 있는 법인의 서비스 전부를 펼친다(목록·상세 공용). onlyId 를 주면 그 서비스만. */
export function buildServices(db, corps, at = Date.now(), { onlyId = null } = {}) {
  const corpIds = corps.map((c) => c.id);
  const corpCode = new Map(corps.map((c) => [c.id, c.code]));
  const m = membership(db, corpIds);
  const arg = JSON.stringify(corpIds);
  const health = healthOf(db, corps, at);
  // 호스트(ESXi 장비 · 소속 클러스터 · 유지보수) — 이름으로 맞춘다(VM 목록의 host 는 vCenter 의 호스트 이름).
  const hostDev = new Map(db.prepare(`SELECT d.id, d.corp_id, d.name, d.tags FROM devices d WHERE d.corp_id ${inCorps} AND d.type = 'esxi_host' AND d.status != 'retired'`).all(arg)
    .map((d) => [`${d.corp_id}|${d.name}`, d]));
  const clusterOf = new Map();
  for (const c of db.prepare(`SELECT corp_id, name, hosts_json FROM clusters WHERE corp_id ${inCorps}`).all(arg)) {
    let hs = [];
    try { hs = JSON.parse(c.hosts_json) || []; } catch { hs = []; }
    for (const h of hs) if (h && typeof h.name === 'string') clusterOf.set(`${c.corp_id}|${h.name}`, c.name);
  }
  const maint = new Map(db.prepare(`SELECT device_id, since, seen_at FROM host_maintenance WHERE corp_id ${inCorps}`).all(arg)
    .filter((r) => r.seen_at >= at - MAINT_FRESH_MS).map((r) => [r.device_id, r.since]));
  const hw = new Map(db.prepare(`SELECT device_id, health FROM device_hardware WHERE corp_id ${inCorps}`).all(arg).map((r) => [r.device_id, r.health]));
  const ds = new Map(db.prepare(`SELECT vcenter_id, ds_key, name, used_pct, accessible, capacity_gb FROM datastores WHERE corp_id ${inCorps}`).all(arg)
    .map((r) => [`${r.vcenter_id}|${r.ds_key}`, r]));

  // 의존 관계 — 상위 서비스의 상태가 하위로 번지므로, 한 서비스만 볼 때도 의존이 걸려 있으면 그 법인 서비스를 모두 판정한다.
  const deps = depsOf(db, arg);
  const touched = onlyId !== null && deps.some((e) => e.s === onlyId || e.d === onlyId);
  const out = [];
  for (const s of m.services.values()) {
    if (s.id < 0 || (onlyId !== null && !touched && s.id !== onlyId)) continue;
    if (touched && s.corp_id !== m.services.get(onlyId)?.corp_id) continue;
    const vms = m.vms.filter((v) => v.sid === s.id);
    const devs = m.devices.filter((d) => d.sids.includes(s.id));
    out.push(expand(s, vms, devs, { at, corpCode, health, hostDev, clusterOf, maint, hw, ds }));
  }
  propagate(out, deps);
  const unassigned = m.vms.filter((v) => v.sid === null);
  return { services: onlyId !== null ? out.filter((x) => x.id === onlyId) : out, unassigned, totalVms: m.vms.length };
}

/** 의존 관계(같은 법인 안) — s 가 d 를 쓴다(d 가 상위). */
export function depsOf(db, arg) {
  return db.prepare(`SELECT service_id AS s, depends_on_id AS d FROM service_deps WHERE corp_id IN (SELECT value FROM json_each(?))`).all(arg);
}

/** 상위(쓰는 서비스를 따라 끝까지)에서 자기 판정이 문제인 것이 있으면 주의, 주의인 것이 있으면 참고를 더한다.
 *  번진 상태가 다시 번지지 않게 '자기 판정'(번지기 전)만 본다 — 원인은 하나로 세고, 경로는 사유에 적는다. */
export function propagate(list, deps) {
  const byId = new Map(list.map((x) => [x.id, x]));
  const up = new Map(); const down = new Map();
  for (const e of deps) {
    if (!up.has(e.s)) up.set(e.s, []); up.get(e.s).push(e.d);
    if (!down.has(e.d)) down.set(e.d, []); down.get(e.d).push(e.s);
  }
  const brief = (id) => { const x = byId.get(id); return x ? { id: x.id, key: x.key, name: x.name, status: x.status } : null; };
  const own = new Map(list.map((x) => [x.id, x.status]));
  for (const x of list) {
    const seen = new Set([x.id]);
    const queue = (up.get(x.id) || []).map((d) => [d, []]);
    const hits = [];
    while (queue.length) {
      const [id, path] = queue.shift();
      if (seen.has(id)) continue;
      seen.add(id);
      const u = byId.get(id);
      if (!u) continue;
      if (own.get(id) !== 'ok') hits.push({ u, path });
      for (const d of up.get(id) || []) queue.push([d, [...path, u.name]]);
    }
    for (const { u, path } of hits) {
      const why = u.insights.find((i) => i.level === own.get(u.id));
      const via = path.length ? `(${path.join(' → ')} 를 거쳐)` : '';
      x.insights.push({ level: own.get(u.id) === 'bad' ? 'warn' : 'info', text: `상위 서비스 ${u.name}${via} ${own.get(u.id) === 'bad' ? '문제' : '주의'}${why ? ` — ${why.text}` : ''}`, upstream: u.id });
    }
    if (hits.length) {
      x.insights.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
      if (x.status === 'ok' && x.insights.some((i) => i.level === 'warn')) x.status = 'warn';
    }
    // 계층 칸 '상위 서비스' — 상위가 문제면 주의, 주의면 참고(번짐과 같은 단계). 상위가 없으면 null
    if (x.layers && (up.get(x.id) || []).length) {
      const badUp = hits.filter((h) => own.get(h.u.id) === 'bad');
      x.layers.deps = badUp.length ? { tone: 'warn', n: hits.length, bad: 0, warn: badUp.length, text: `상위 문제 ${badUp.length}`, names: badUp.map((h) => h.u.name).slice(0, 5) }
        : hits.length ? { tone: 'info', n: hits.length, bad: 0, warn: 0, text: `상위 주의 ${hits.length}`, names: hits.map((h) => h.u.name).slice(0, 5) }
          : { tone: 'ok', n: (up.get(x.id) || []).length, bad: 0, warn: 0, text: '정상', names: [] };
    }
  }
  // 목록·상세의 위·아래 서비스 — 번진 뒤 상태로
  for (const x of list) {
    x.dependsOn = (up.get(x.id) || []).map(brief).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
    x.usedBy = (down.get(x.id) || []).map(brief).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  }
}

// 계층 칸(#182) — 서비스 한 줄 × 계층(VM·호스트·배치·데이터스토어·물리 서버·스토리지·네트워크·기타·상위 서비스). 목록 '계층' 보기.
// 칸 = 그 계층 구성원의 가장 나쁜 색(문제·주의 수 / 전체). 구성원이 없는 계층은 null(화면 '—'). 판정은 아래 살펴볼 것과 같은 색(vmCell·deviceTone·데이터스토어 85%).
export const LAYER_KEYS = Object.freeze(['vm', 'host', 'place', 'ds', 'server', 'storage', 'network', 'other', 'deps']);
const DEVICE_LAYER = { server: 'server', esxi_host: 'server', storage: 'storage', san_switch: 'storage', network: 'network' };
const TONE_RANK = { bad: 3, warn: 2, ok: 1, off: 0 };
export function layerOf(items, unit = '대') {
  if (!items.length) return null;
  const c = { bad: 0, warn: 0, ok: 0, off: 0 };
  for (const x of items) c[x.tone in c ? x.tone : 'off'] += 1;
  const tone = c.bad ? 'bad' : c.warn ? 'warn' : c.ok ? 'ok' : 'off';
  const text = c.bad || c.warn ? `${[c.bad && `문제 ${c.bad}`, c.warn && `주의 ${c.warn}`].filter(Boolean).join(' · ')} / ${items.length}` : `${items.length}${unit}`;
  const names = items.filter((x) => x.tone === 'bad' || x.tone === 'warn').sort((a, b) => TONE_RANK[b.tone] - TONE_RANK[a.tone]).slice(0, 5).map((x) => x.name);
  return { tone, n: items.length, bad: c.bad, warn: c.warn, text, names };
}

function expand(s, vmRows, devRows, ctx) {
  const { at, health, hostDev, clusterOf, maint, hw, ds } = ctx;
  const insights = [];
  const add = (level, text) => insights.push({ level, text });
  // VM 구성원
  const vms = vmRows.map((r) => ({
    ...vmCell(r, at), vcenterId: r.vcenter_id, vcenter: r.vcenter_name, dc: r.dc_code, host: r.host_name || null, role: roleStem(r.name), pinned: r.pinned,
    dsKeys: r.ds_keys === null || r.ds_keys === undefined ? null : r.ds_keys ? r.ds_keys.split(' ') : [],
  }));
  // 물리 장비 구성원
  const devices = devRows.map((d) => {
    const { state, status } = health(d.corp_id, d.id, d.tags);
    const h = hw.get(d.id) ?? null;
    return { id: d.id, name: d.name, type: d.type, dc: d.dc_code, state, hwHealth: h, tone: deviceTone(state, h), cpu: status?.cpu ?? null, memory: status?.memory ?? null,
      role: colToTags(d.tags).find((t) => t.startsWith('role:'))?.slice(5) || roleStem(d.name) };
  });
  // 실행 위치(호스트) — 구성원 VM 이 놓인 호스트별
  const hostMap = new Map();
  for (const v of vms) {
    if (!v.host) continue;
    const k = `${v.vcenterId}|${v.host}`;
    if (!hostMap.has(k)) {
      const dev = hostDev.get(`${s.corp_id}|${v.host}`) || null;
      const hs = dev ? health(s.corp_id, dev.id, dev.tags) : { state: 'unreported', status: null };
      const mSince = dev ? maint.get(dev.id) : undefined;
      const h = dev ? hw.get(dev.id) ?? null : null;
      hostMap.set(k, {
        key: k, name: v.host, deviceId: dev?.id ?? null, vcenterId: v.vcenterId, vcenter: v.vcenter, cluster: clusterOf.get(`${s.corp_id}|${v.host}`) || null, state: hs.state, hwHealth: h,
        maint: mSince !== undefined, cpu: hs.status?.cpu ?? null, memory: hs.status?.memory ?? null, count: 0, on: 0, roles: {}, tone: 'ok',
      });
    }
    const h = hostMap.get(k);
    h.count += 1;
    if (v.power === 'on') h.on += 1;
    h.roles[v.role] = (h.roles[v.role] || 0) + 1;
  }
  const hosts = [...hostMap.values()].map((h) => ({ ...h, tone: h.maint ? 'warn' : deviceTone(h.state, h.hwHealth), concentrated: [] }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  // 저장소 — 구성원 VM 이 쓰는 데이터스토어(엣지 0.9.0+)
  const dsMap = new Map();
  let dsKnown = false;
  for (const v of vms) {
    if (v.dsKeys === null) continue;
    dsKnown = true;
    for (const key of v.dsKeys) {
      const k = `${v.vcenterId}|${key}`;
      if (!dsMap.has(k)) {
        const d = ds.get(k);
        dsMap.set(k, { key, focusKey: k, vcenter: v.vcenter, name: d?.name || key, usedPct: d?.used_pct ?? null, accessible: d ? (d.accessible === null ? null : d.accessible === 1) : null, capacityGb: d?.capacity_gb ?? null, count: 0 });
      }
      dsMap.get(k).count += 1;
    }
  }
  const datastores = [...dsMap.values()].map((d) => ({ ...d, tone: d.accessible === false ? 'bad' : d.usedPct !== null && d.usedPct >= DS_WARN ? 'warn' : d.usedPct === null ? 'off' : 'ok' }))
    .sort((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1));

  // 역할별 묶음 — 화면은 마지막 낱말로 묶는다(kr-icn1-erp-web · kr-pus1-erp-web → web). 쏠림 판정은 역할 이름(stem) 하나하나로.
  const roleMap = new Map();
  for (const v of vms) {
    const label = roleLabel(v.role);
    if (!roleMap.has(`vm:${label}`)) roleMap.set(`vm:${label}`, { label, kind: 'vm', vms: [], devices: [] });
    roleMap.get(`vm:${label}`).vms.push(v);
  }
  for (const d of devices) {
    const label = roleLabel(d.role);
    if (!roleMap.has(`dev:${label}`)) roleMap.set(`dev:${label}`, { label, kind: 'device', vms: [], devices: [] });
    roleMap.get(`dev:${label}`).devices.push(d);
  }
  const roles = [...roleMap.values()].sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'vm' ? -1 : 1));

  // 살펴볼 것
  const stems = new Map();
  for (const v of vms) {
    if (!stems.has(v.role)) stems.set(v.role, []);
    stems.get(v.role).push(v);
  }
  for (const [stem, list] of stems) {
    const on = list.filter((v) => v.power === 'on');
    const where = new Set(on.map((v) => `${v.vcenterId}|${v.host}`));
    if (on.length >= 2 && where.size === 1 && on[0].host) {
      const h = hosts.find((x) => x.key === `${on[0].vcenterId}|${on[0].host}`);
      if (h) h.concentrated.push(stem);
      add('bad', `${stem} 의 켜진 VM ${on.length}대가 모두 ${on[0].host} 한 호스트에 있습니다 — 그 호스트가 멈추면 이 역할이 통째로 멈춥니다(DRS 반선호도 규칙 권장).`);
    }
  }
  for (const r of roles) if (r.kind === 'vm' && r.vms.length && !r.vms.some((v) => v.power === 'on')) add('info', `역할 '${r.label}' 의 VM ${r.vms.length}대가 모두 꺼져 있습니다.`);
  for (const h of hosts) {
    if (h.state === 'down') add('bad', `호스트 ${h.name} 장애 — 마지막 VM 목록에서 이 서비스 VM ${h.count}대가 그 위에 있었습니다.`);
    else if (h.state === 'stale') add('warn', `호스트 ${h.name} 보고 끊김 — 이 서비스 VM ${h.count}대가 그 위에 있습니다.`);
    if (h.maint && h.on) add('warn', `호스트 ${h.name} 이 유지보수 모드인데 이 서비스의 켜진 VM ${h.on}대가 남아 있습니다.`);
    if (h.hwHealth === 'critical') add('bad', `호스트 ${h.name} 하드웨어 위험 — 이 서비스 VM ${h.count}대가 그 위에 있습니다.`);
    else if (h.hwHealth === 'warning') add('warn', `호스트 ${h.name} 하드웨어 경고 — 이 서비스 VM ${h.count}대가 그 위에 있습니다.`);
  }
  for (const d of devices) {
    if (d.state === 'down') add('bad', `${d.name} 장애.`);
    else if (d.state === 'stale') add('warn', `${d.name} 보고 끊김.`);
    if (d.hwHealth === 'critical') add('bad', `${d.name} 하드웨어 위험(Redfish).`);
    else if (d.hwHealth === 'warning') add('warn', `${d.name} 하드웨어 경고(Redfish).`);
  }
  const red = vms.filter((v) => v.status === 'red').length;
  if (red) add('bad', `vCenter 경보 빨강 VM ${red}대.`);
  // 관리 연결 이상(고아·접근 불가) · 메모리 회수(벌룬·스왑) — 엣지 0.19.0+ (vms.js 점검 항목)
  const lost = vms.filter((v) => v.flags.includes('conn'));
  if (lost.length) add('bad', `관리 연결 이상 VM ${lost.length}대(${lost.slice(0, 3).map((v) => v.name).join(', ')}${lost.length > 3 ? ' 외' : ''}) — 고아·접근 불가.`);
  const rec = vms.filter((v) => v.flags.includes('memReclaim'));
  if (rec.length) add('warn', `메모리 회수(벌룬·스왑) 중인 VM ${rec.length}대(${rec.slice(0, 3).map((v) => v.name).join(', ')}${rec.length > 3 ? ' 외' : ''}) — 호스트 메모리 부족이나 VM 메모리 제한으로 느려질 수 있습니다.`);
  for (const d of datastores) {
    if (d.accessible === false) add('bad', `데이터스토어 ${d.name} 접근 불가 — 이 서비스 VM ${d.count}대가 씁니다.`);
    else if (d.usedPct !== null && d.usedPct >= DS_WARN) add('warn', `데이터스토어 ${d.name} ${d.usedPct}% 사용 — 이 서비스 VM ${d.count}대가 씁니다.`);
  }
  const flagCount = (f) => vms.filter((v) => v.flags.includes(f)).length;
  const flagParts = [['snapshot', '오래된 스냅숏'], ['consolidate', '디스크 통합 필요'], ['tools', 'Tools 꺼짐·없음'], ['toolsOld', 'Tools 업그레이드'], ['offLong', '오래 꺼짐'], ['osEol', '지원 끝난 OS']].map(([f, l]) => [l, flagCount(f)]).filter(([, n]) => n);
  if (flagParts.length) add('info', `VM 점검: ${flagParts.map(([l, n]) => `${l} ${n}대`).join(' · ')}.`);
  if (!vms.length && !devices.length) add('info', `구성원이 없습니다 — VM 이름 패턴이나 장비 태그 service:${s.key} 를 확인하세요.`);
  insights.sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  const status = insights.some((x) => x.level === 'bad') ? 'bad' : insights.some((x) => x.level === 'warn') ? 'warn' : 'ok';

  const on = vms.filter((v) => v.power === 'on');
  const squares = [...roles.flatMap((r) => [...r.vms.map((v) => ({ s: 'vm', t: v.tone })), ...r.devices.map((d) => ({ s: 'dev', t: d.tone }))])];
  const tones = { ok: 0, warn: 0, bad: 0, off: 0 };
  for (const q of squares) tones[q.t] += 1;
  const where = [...new Set([...vms.map((v) => v.dc), ...devices.map((d) => d.dc)])].sort();
  const conc = [...new Set(hosts.flatMap((h) => h.concentrated))];
  const devLayer = (k) => layerOf(devices.filter((d) => (DEVICE_LAYER[d.type] || 'other') === k));
  const layers = {
    vm: layerOf(vms), host: layerOf(hosts),
    place: conc.length ? { tone: 'bad', n: conc.length, bad: conc.length, warn: 0, text: `쏠림 ${conc.length}`, names: conc.slice(0, 5) }
      : on.length && hosts.length ? { tone: 'ok', n: hosts.length, bad: 0, warn: 0, text: `호스트 ${hosts.length}대`, names: [] } : null,
    ds: dsKnown ? layerOf(datastores, '곳') : null,
    server: devLayer('server'), storage: devLayer('storage'), network: devLayer('network'), other: devLayer('other'), deps: null,
  };
  return {
    id: s.id, corpId: s.corp_id, corpCode: ctx.corpCode.get(s.corp_id) || '', key: s.key, name: s.name, tier: s.tier, tierText: TIERS[s.tier] || '', owner: s.owner, note: s.note, alertLevel: s.alert_level || 'off', alertOpen: s.alert_open_at ?? null,
    sloTarget: s.slo_target ?? null, sloDays: s.slo_days || 30,
    patterns: s.patterns, status, insights, where,
    counts: { vms: vms.length, vmsOn: on.length, devices: devices.length, hosts: hosts.length, pinned: vms.filter((v) => v.pinned).length },
    resources: { vcpuOn: on.reduce((a, v) => a + (v.cpu || 0), 0), memGbOn: Math.round(on.reduce((a, v) => a + (v.memMb || 0), 0) / 1024), ...usageNow(on) },
    tones, squares: squares.slice(0, MAX_SQUARES), moreSquares: Math.max(0, squares.length - MAX_SQUARES),
    roles, hosts, datastores, dsKnown, layers, updatedAt: s.updated_at,
  };
}

/**
 * 지금 사용률 — 켜진 VM 의 마지막 표본(엣지 0.10.0+)을 CPU 는 vCPU, 메모리는 설정 메모리로 가중한 평균.
 * 표본이나 크기를 못 읽은 VM 은 분자·분모 모두에서 뺀다(0 으로 치지 않음). 표본 있는 VM 이 없으면 null. sampled = 표본 있는 켜진 VM 수(CPU 기준).
 */
export function usageNow(on) {
  const w = (pick, size) => {
    let sum = 0; let den = 0; let n = 0;
    for (const v of on) {
      const p = pick(v); const x = size(v);
      if (typeof p !== 'number' || !Number.isFinite(p) || typeof x !== 'number' || !(x > 0)) continue;
      sum += p * x; den += x; n += 1;
    }
    return { pct: den ? Math.round((10 * sum) / den) / 10 : null, n };
  };
  const cpu = w((v) => v.cpuPct, (v) => v.cpu);
  const mem = w((v) => v.memPct, (v) => v.memMb);
  return { cpuUsePct: cpu.pct, memUsePct: mem.pct, usageSampled: cpu.n };
}

/** 목록용 — 무거운 칸(roles·hosts·datastores)을 뺀 요약. 나쁜 순 → 등급 → 이름. */
export function summarize(svc) {
  const { roles, hosts, datastores, insights, ...rest } = svc;
  return { ...rest, roleCount: roles.length, insightCount: insights.filter((x) => x.level !== 'info').length, topInsight: insights[0] || null };
}
const STATUS_RANK = { bad: 0, warn: 1, ok: 2 };
export const byBadness = (a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.tier - b.tier || a.name.localeCompare(b.name);

/** 서비스 미지정 VM 을 이름 앞부분으로 묶어 '서비스로 만들기' 후보를 낸다(법인 안에서만 묶음). */
export function suggestGroups(unassigned, corpCode) {
  const groups = new Map();
  let loose = 0;
  for (const v of unassigned) {
    const c = candidateOf(v.name);
    if (!c) { loose += 1; continue; }
    const k = `${v.corp_id}|${c.pattern.toLowerCase()}`;
    if (!groups.has(k)) groups.set(k, { corpId: v.corp_id, corpCode: corpCode.get(v.corp_id) || '', pattern: c.pattern, suggestKey: c.suggestKey, count: 0, sample: [], stems: new Map() });
    const g = groups.get(k);
    g.count += 1;
    if (g.sample.length < 3) g.sample.push(v.name);
    const stem = roleStem(v.name);
    if (!g.stems.has(stem)) g.stems.set(stem, v.name);
  }
  // 묶음 안 역할이 하나뿐이고 앞 낱말에 숫자가 있으면(iad1 같은 위치 코드) 마지막 낱말이 서비스 이름일 가능성이 크다
  // (us-iad1-dev-01·02 → us-iad1-dev-*, 키 dev). hr-web-01·02 처럼 앞 낱말에 숫자가 없으면 그대로 hr-*. 어느 쪽이든 만들기 전에 고칠 수 있다.
  for (const g of groups.values()) {
    if (g.stems.size === 1 && /[0-9]/.test(g.suggestKey || '0')) {
      const [[stem, name]] = [...g.stems];
      const sep = SEP.includes(name[stem.length]) ? name[stem.length] : '';
      const word = roleLabel(stem).toLowerCase();
      g.pattern = `${stem}${sep}*`;
      g.suggestKey = KEY_RE.test(word) ? word : '';
    }
    delete g.stems;
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern));
  // 한 대뿐인 묶음은 후보로 내지 않는다(이름 규칙이 아니라 우연일 수 있음)
  const top = sorted.filter((g) => g.count >= 2).slice(0, SUGGEST_MAX);
  const shown = top.reduce((a, g) => a + g.count, 0);
  return { count: unassigned.length, groups: top, other: unassigned.length - shown, loose };
}

/** 미리보기 — 이 패턴이면 VM 몇 대가 들어오는지, 패턴은 맞지만 다른 서비스(직접 지정·더 긴 패턴)가 가져가는 VM 은 몇 대인지. */
export function previewPatterns(db, corpId, { id = null, key = '', patterns }) {
  const sid = id ?? -1;
  const m = membership(db, [corpId], { corpId, id: sid, key, patterns });
  const globs = patterns.map(compileGlob);
  const mine = m.vms.filter((v) => v.sid === sid);
  const taken = m.vms.filter((v) => v.sid !== sid && v.sid !== null && globs.some((g) => globMatch(g, v.name.toLowerCase())));
  const devices = key ? m.devices.filter((d) => d.sids.includes(sid)).length : 0;
  return { vms: mine.length, sample: mine.slice(0, 12).map((v) => v.name), pinned: mine.filter((v) => v.pinned).length, taken: taken.length, takenSample: taken.slice(0, 5).map((v) => v.name), devices };
}

/** vCenter 하나의 VM → 서비스(가상화 화면 'VM 색: 서비스'). view 의 VM 칸마다 svc(서비스 id 또는 null)를 붙이고, 이 vCenter 에 있는 서비스 목록(id 순)을 돌려준다. */
export function annotateVcenterServices(db, corpId, vcenterId, view) {
  const m = membership(db, [corpId]);
  const sid = new Map(m.vms.filter((v) => v.vcenter_id === vcenterId).map((v) => [v.vm_key, v.sid]));
  const count = new Map();
  for (const c of view.clusters) {
    for (const h of c.hosts) {
      for (const vm of h.vms) {
        vm.svc = sid.get(vm.key) ?? null;
        if (vm.svc !== null) count.set(vm.svc, (count.get(vm.svc) || 0) + 1);
      }
    }
  }
  return [...count.entries()].sort((a, b) => a[0] - b[0]).map(([id, n]) => ({ id, name: m.services.get(id)?.name || '', key: m.services.get(id)?.key || '', count: n }));
}
