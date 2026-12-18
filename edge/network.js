// 네트워크 스위치 수집기 — Arista EOS eAPI · Cisco NX-OS NX-API(둘 다 HTTPS 위 JSON-RPC). Node 내장 모듈만 쓴다.
//
//   Arista eAPI : POST /command-api { jsonrpc:'2.0', method:'runCmds', params:{ version:1, cmds:[…], format:'json' } } → { result:[…] }
//                 명령 하나가 실패하면 묶음 전체가 실패하므로 명령마다 따로 부른다(못 읽은 것만 partial).
//                 show version(modelName·serialNumber·version·memTotal·memFree) · show interfaces status(interfaceStatuses.*.linkStatus) ·
//                 show interfaces counters errors(interfaceErrorCounters) · show system environment cooling/power/temperature(systemStatus·powerSupplies).
//   Cisco NX-API: POST /ins (content-type application/json-rpc) [{ jsonrpc:'2.0', method:'cli', params:{ cmd, version:1 }, id }] → result.body
//                 show version(chassis_id·nxos_ver_str·proc_board_id) · show system resources(cpu_state_idle·memory_usage_*) ·
//                 show interface brief(TABLE_interface.ROW_interface — 한 줄이면 배열이 아니라 객체) · show interface counters errors.
// 오류 카운터는 누적값이라 엣지가 직전 값을 기억해 '이번 주기 증가분' 만 보낸다(첫 회·재부팅으로 줄어든 경우는 null).
// 규칙은 storage.js 와 같다: 자격증명은 엣지 파일에만 · TLS 검증 끄는 옵션 없음 · 시한 · 401/403 은 authFailed · 못 읽은 값은 null.
// 실제 장비로는 시험하지 않았다(벤더 API 문서 기준). 응답 모양이 다르면 partial 로 드러난다.
import { StClient, StError } from './storage.js';

const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v, max = 64) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const rows = (t, row) => { const r = t?.[row]; return Array.isArray(r) ? r : r && typeof r === 'object' ? [r] : []; };
const pct1 = (x) => (x === null ? null : Math.round(x * 10) / 10);
const MAX_LIST = 20;

/** 포트 상태 → 분류. up·down(케이블 없음 등)·adminDown(관리자가 끔)·errDisabled(보호 기능이 끔) */
export function portClass(vendor, p) {
  if (vendor === 'arista') {
    const s = String(p.linkStatus || '').toLowerCase();
    if (s === 'connected') return 'up';
    if (s === 'disabled') return 'adminDown';
    if (s === 'errdisabled') return 'errDisabled';
    return s ? 'down' : null;
  }
  const s = String(p.state || '').toLowerCase();
  const why = String(p.state_rsn_desc || p.state_rsn || '').toLowerCase();
  if (s === 'up') return 'up';
  if (why.includes('err-disabled') || why.includes('errdisabled') || why.includes('error disabled')) return 'errDisabled';
  if (why.includes('administratively down')) return 'adminDown';
  return s ? 'down' : null;
}

/** 물리 포트만 센다(Ethernet·Management 는 포함, Port-Channel·Vlan·Loopback 등 논리 인터페이스는 뺌). */
export const isPhysical = (name) => /^(ethernet|eth|management|mgmt)/i.test(String(name));

/** 누적 오류 카운터 → 직전 대비 증가분(첫 회·감소(재부팅·초기화)는 null). */
export function errorDeltas(prev, cur) {
  const out = {};
  for (const [k, v] of Object.entries(cur)) {
    const p = prev?.[k];
    out[k] = v === null || p === null || p === undefined || v < p ? null : v - p;
  }
  return out;
}

/** 원시 응답 → 요약(순수). raw: { version, status, errors, cooling, power, temp, resources } 각각 본문 또는 null */
export function summarizeSwitch(vendor, raw) {
  const ports = { up: 0, down: 0, adminDown: 0, errDisabled: 0 };
  const errDisabled = [];
  let portList = [];
  if (vendor === 'arista') portList = Object.entries(raw.status?.interfaceStatuses || {}).map(([name, p]) => ({ name, cls: portClass('arista', p) }));
  else portList = rows(raw.status?.TABLE_interface, 'ROW_interface').map((p) => ({ name: String(p.interface || ''), cls: portClass('cisco', p) }));
  for (const p of portList) {
    if (!isPhysical(p.name) || !p.cls) continue;
    ports[p.cls] += 1;
    if (p.cls === 'errDisabled' && errDisabled.length < MAX_LIST) errDisabled.push(p.name.slice(0, 64));
  }
  const counters = {};
  if (vendor === 'arista') {
    for (const [name, c] of Object.entries(raw.errors?.interfaceErrorCounters || {})) {
      if (!isPhysical(name)) continue;
      const a = num(c.inErrors); const b = num(c.outErrors);
      counters[name.slice(0, 64)] = a === null && b === null ? null : (a || 0) + (b || 0);
    }
  } else {
    for (const c of rows(raw.errors?.TABLE_interface, 'ROW_interface')) {
      const name = String(c.interface || '');
      if (!isPhysical(name)) continue;
      const v = ['eth_rcv_err', 'eth_xmit_err', 'eth_fcs_err'].map((k) => num(c[k]));
      counters[name.slice(0, 64)] = v.every((x) => x === null) ? null : v.reduce((s, x) => s + (x || 0), 0);
    }
  }

  let model = null; let serial = null; let version = null; let memory = null; let cpu = null;
  const components = [];
  if (vendor === 'arista') {
    const v = raw.version || {};
    model = str(v.modelName); serial = str(v.serialNumber); version = str(v.version, 32);
    const t = num(v.memTotal); const f = num(v.memFree);
    memory = t && f !== null ? pct1(((t - f) / t) * 100) : null;
    const env = (body, kind, okWord) => {
      if (!body || typeof body.systemStatus !== 'string') return;
      components.push({ kind, name: kind === 'fan' ? '냉각' : '온도', health: body.systemStatus === okWord ? 'ok' : 'warning' });
    };
    env(raw.cooling, 'fan', 'coolingOk');
    env(raw.temp, 'temp', 'temperatureOk');
    for (const [slot, ps] of Object.entries(raw.power?.powerSupplies || {}).slice(0, 8)) {
      const st = String(ps?.state || '').toLowerCase();
      components.push({ kind: 'psu', name: `PSU ${slot}`, health: st === 'ok' ? 'ok' : st ? 'warning' : null });
    }
  } else {
    const v = raw.version || {};
    model = str(v.chassis_id); serial = str(v.proc_board_id); version = str(v.nxos_ver_str || v.kickstart_ver_str || v.sys_ver_str, 32);
    const r = raw.resources || {};
    const idle = num(r.cpu_state_idle);
    cpu = idle === null || idle < 0 || idle > 100 ? null : pct1(100 - idle);
    const mt = num(r.memory_usage_total); const mu = num(r.memory_usage_used);
    memory = mt && mu !== null ? pct1((mu / mt) * 100) : null;
  }
  const hw = components.filter((c) => c.health);
  return {
    vendor: vendor === 'arista' ? 'Arista' : 'Cisco', model, serial, version, cpu, memory,
    ports: portList.length ? ports : null, errDisabled, counters,
    health: hw.length ? (hw.some((c) => c.health !== 'ok') ? 'warning' : 'ok') : null, components,
  };
}

async function aristaCmd(c, cmd) {
  const r = await c.request('POST', '/command-api', { jsonrpc: '2.0', method: 'runCmds', params: { version: 1, cmds: [cmd], format: 'json' }, id: 'dvc' });
  if (r.body?.error) throw new StError(`eAPI 오류: ${String(r.body.error.message || r.body.error.code).slice(0, 80)}`);
  const out = r.body?.result?.[0];
  if (!out || typeof out !== 'object') throw new StError('eAPI 응답 형식이 다릅니다');
  return out;
}

async function nxCmd(c, cmd) {
  const r = await c.request('POST', '/ins', [{ jsonrpc: '2.0', method: 'cli', params: { cmd, version: 1 }, id: 1 }], { 'content-type': 'application/json-rpc' });
  const one = Array.isArray(r.body) ? r.body[0] : r.body;
  if (one?.error) throw new StError(`NX-API 오류: ${String(one.error.message || one.error.code).slice(0, 80)}`);
  const body = one?.result?.body;
  if (!body || typeof body !== 'object') throw new StError('NX-API 응답 형식이 다릅니다');
  return body;
}

/** 장비 1대 수집. conf: { kind: 'arista'|'nxos', url, username, password|passwordEnv, caFile? } */
export async function collectSwitch(conf, { deadlineMs = 60000, readFile } = {}) {
  const password = conf.password ?? (conf.passwordEnv ? process.env[conf.passwordEnv] : undefined);
  if (!conf.url || !conf.username || !password) throw new StError('url·username·password(또는 passwordEnv)가 필요합니다.');
  if (conf.kind !== 'arista' && conf.kind !== 'nxos') throw new StError("kind 는 'arista' 또는 'nxos' 입니다.");
  const vendor = conf.kind === 'arista' ? 'arista' : 'cisco';
  const c = new StClient({
    url: conf.url, username: conf.username, password, ca: conf.caFile ? readFile(conf.caFile) : undefined, timeoutMs: conf.timeoutMs,
    pathPrefix: vendor === 'arista' ? '/command-api' : '/ins',
  });
  const timer = setTimeout(() => c.abort(), deadlineMs);
  timer.unref?.();
  const partial = [];
  const run = vendor === 'arista' ? aristaCmd : nxCmd;
  const soft = async (what, cmd) => { try { return await run(c, cmd); } catch (e) { if (e.authFailed || c.aborted) throw e; partial.push(what); return null; } };
  try {
    const raw = vendor === 'arista' ? {
      version: await soft('version', 'show version'),
      status: await soft('ports', 'show interfaces status'),
      errors: await soft('errors', 'show interfaces counters errors'),
      cooling: await soft('cooling', 'show system environment cooling'),
      power: await soft('power', 'show system environment power'),
      temp: await soft('temperature', 'show system environment temperature'),
    } : {
      version: await soft('version', 'show version'),
      resources: await soft('resources', 'show system resources'),
      status: await soft('ports', 'show interface brief'),
      errors: await soft('errors', 'show interface counters errors'),
    };
    if (!raw.version && !raw.status) throw new StError(`응답에서 읽은 값이 없습니다(${partial.join(', ')})`);
    return { ...summarizeSwitch(vendor, raw), partial };
  } finally { clearTimeout(timer); }
}
