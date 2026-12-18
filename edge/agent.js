// 법인 엣지 에이전트 — 법인 네트워크 안에서 돌며 장비 상태를 모아 중앙에 요약만 보낸다.
//
//   1) 중앙 GET /api/agent/v1/config 로 이 법인의 장비 목록과 감시 설정(수집 주기·임계치)을 받는다.
//   2) 장비의 관리 주소로 TCP 연결을 시도해 도달 여부(up/down)를 잰다. 주소가 없으면 unknown.
//   2-1) VCENTERS_FILE 이 있으면 그 vCenter 들에 vSphere API 로 로그인해 호스트·VM·데이터스토어 요약을 읽는다.
//        vCenter 장비에는 전체 사용률을, 이름이 같은 ESXi 호스트 장비에는 호스트별 상태·사용률을 싣는다.
//        자격증명은 이 파일에만 있고 중앙으로 보내지 않는다. 인증에 실패한 vCenter 는 파일이 바뀔 때까지 다시 시도하지 않는다.
//   2-2) TLS 인증서 점검: 관리 주소(포트가 없으면 PROBE_PORT)로 TLS 핸드셰이크만 해서 서버 인증서의 만료일·발급자·신뢰 여부를 읽는다.
//        데이터는 보내지 않는다. 장비마다 TLS_CHECK_HOURS(기본 6)시간에 한 번만 하고, 그 회차 보고에만 tls 를 싣는다. TLS_CHECK=0 이면 끔.
//   2-3) STORAGE_FILE 이 있으면 스토리지(Dell Unity · PowerStore)에 REST 로 용량·상태·버전·미해결 경보를 읽는다(용량은 disk 사용률로도 싣는다).
//   2-5) SNMP_FILE 이 있으면 SNMP v2c 로 표준 MIB(시스템·HOST-RESOURCES·IF-MIB)에서 CPU·메모리·디스크·포트·재부팅을 읽는다.
//   2-4) NETWORK_FILE 이 있으면 스위치(Arista eAPI · Cisco NX-API)에서 포트 상태·오류 증가분·환경(팬·전원·온도)·버전을 읽는다.
//   2-5) 서비스 점검(HTTP): 중앙 설정의 checks(장비에 붙은 URL 점검)를 GET 으로 돌려 응답 코드·시간·키워드 포함 여부를 보고한다(판정은 중앙).
//   3) METRICS_FILE(JSON — { "장비이름": { "cpu": 41, "memory": 63, "disk": 70 } })이 있으면 지표를 붙인다.
//      vCenter·스토리지 등 다른 수집기의 결과를 이 파일로 넘기면 된다. 못 읽은 지표는 null 로 보낸다(0 이 아니다).
//   3-1) 수집 연결 시험: 쉬는 동안 CONNTEST_POLL_SEC(기본 15)초마다 중앙에 시험 요청이 있는지 묻고, 있으면 단계별로 시험해 요약만 보낸다(conntest.js).
//   2-6) vCenter 보고에는 데이터스토어별 용량(이름·종류·용량·남은 양·씬 미할당·접근 가능·유지보수)을 함께 싣는다(합계에 가려진 '한 곳만 가득 참' 을 잡으려고).
//   2-7) vCenter 의 VM 목록(이름·전원·호스트·크기·게스트·Tools·스냅숏 만든 시각)은 따로 POST /api/agent/v1/vms 로 보낸다.
//        목록이 바뀌었을 때나 VM_REFRESH_MIN(기본 60)분이 지났을 때만 보낸다(디스크 사용량 변화만으로는 다시 보내지 않음). vcenters 파일에서 "vms": false 면 끔.
//   3-2) SYSLOG_PORT 가 있으면 syslog(UDP)를 받아 장비별 심각도 수·패턴(가변 값 가림)만 보고에 싣는다(syslog.js — 원문은 보내지 않음).
//   4) POST /api/agent/v1/report 로 보내고, 감시 설정의 수집 주기만큼 쉰 뒤 반복한다.
//
// 장비 데이터는 법인 밖으로 나가지 않고, 중앙에는 상태 요약만 간다. 의존성 없음(Node 22 내장 모듈만).
//
// 환경 변수: VM_REFRESH_MIN(기본 60) · HTTP_CHECK(0=끔) · HTTP_CHECK_CONCURRENCY(기본 16) · TLS_CHECK(0=끔) · TLS_CHECK_HOURS(기본 6) · TLS_TIMEOUT_MS(기본 5000) · VCENTERS_FILE · REDFISH_FILE · RF_DEADLINE_MS · STORAGE_FILE · ST_DEADLINE_MS · NETWORK_FILE · NET_DEADLINE_MS · SNMP_FILE · SNMP_DEADLINE_MS · CENTRAL_URL(필수, https 권장) · AGENT_TOKEN(필수, 중앙에서 발급한 dvce_…) · METRICS_FILE · PROBE_PORT(기본 443)
//           PROBE_TIMEOUT_MS(기본 3000) · PROBE_CONCURRENCY(기본 32) · ONCE=1(한 번만 돌고 끝)
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { collectVcenter } from './vcenter.js';
import { collectRedfish } from './redfish.js';
import { collectStorage } from './storage.js';
import { collectSwitch, errorDeltas } from './network.js';
import { runChecks } from './httpcheck.js';
import { runConnTest } from './conntest.js';
import { ensureSyslogListener } from './syslog.js';
import { collectSnmp } from './snmp.js';

export const VERSION = '0.23.0';

/** '10.0.0.1' · 'host:8443' · '[fe80::1]:443' · 'https://vc.local/ui' → { host, port } */
export function parseAddress(addr, defaultPort = 443) {
  let s = String(addr || '').trim();
  if (!s || s.length > 255) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  s = s.split('/')[0];
  let m = s.match(/^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/);
  if (m) return { host: m[1], port: m[2] ? Number(m[2]) : defaultPort };
  if ((s.match(/:/g) || []).length > 1) return { host: s, port: defaultPort }; // 괄호 없는 IPv6
  m = s.match(/^([^:]+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defaultPort;
  return port > 0 && port < 65536 ? { host: m[1], port } : null;
}

export function probeTcp({ host, port }, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const sock = net.connect({ host, port });
    const done = (state, detail) => { sock.destroy(); resolve({ state, detail }); };
    sock.setTimeout(timeoutMs, () => done('down', `TCP ${port} 응답 없음(${timeoutMs}ms)`));
    sock.once('connect', () => done('up', `TCP ${port} 연결 ${Date.now() - started}ms`));
    sock.once('error', (e) => done('down', `TCP ${port} ${e.code || '오류'}`));
  });
}

const cn = (o) => (o && typeof o === 'object' ? String(o.CN || o.O || '').slice(0, 128) : '');

/**
 * TLS 핸드셰이크만 해서 서버 인증서를 읽는다. 신뢰 검사는 결과로만 기록하고 연결은 거부하지 않는다
 * (사설 인증서를 쓰는 관리 포트의 만료일도 읽어야 하므로) — 이 연결로는 아무것도 보내지 않는다.
 */
export function probeTls({ host, port }, timeoutMs, connect = tls.connect) {
  return new Promise((resolve) => {
    const started = Date.now();
    const ip = net.isIP(host) !== 0;
    let settled = false;
    const sock = connect({ host, port, servername: ip ? undefined : host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    const done = (r) => { if (settled) return; settled = true; sock.destroy(); resolve(r); };
    sock.setTimeout(timeoutMs, () => done({ error: `TLS ${port} 응답 없음(${timeoutMs}ms)` }));
    sock.once('error', (e) => done({ error: `TLS ${port} ${e.code || '핸드셰이크 실패'}` }));
    sock.once('secureConnect', () => {
      const c = sock.getPeerCertificate();
      if (!c || !c.valid_to) { done({ error: '서버 인증서 없음' }); return; }
      const notAfter = Date.parse(c.valid_to);
      const notBefore = Date.parse(c.valid_from);
      done({
        notAfter: Number.isFinite(notAfter) ? notAfter : null,
        notBefore: Number.isFinite(notBefore) ? notBefore : null,
        subject: cn(c.subject), issuer: cn(c.issuer),
        san: String(c.subjectaltname || '').slice(0, 300),
        fingerprint: String(c.fingerprint256 || '').slice(0, 100),
        selfSigned: !!c.subject && !!c.issuer && JSON.stringify(c.subject) === JSON.stringify(c.issuer),
        trusted: sock.authorized === true,
        authError: sock.authorized ? '' : String(sock.authorizationError || '').slice(0, 64),
        protocol: String(sock.getProtocol() || '').slice(0, 16),
        handshakeMs: Date.now() - started,
      });
    });
  });
}

// 장비별 마지막 TLS 점검 시각 — 이름 + 주소가 바뀌면 다시 본다.
const tlsCheckedAt = new Map();

/** 이번 회차에 TLS 점검할 장비만 골라 점검한다 → { 장비이름: tls 결과 }. */
export async function collectTls(config, { port = 443, timeoutMs = 5000, everyMs = 6 * 3600000, concurrency = 16, at = Date.now(), probe = probeTls } = {}) {
  const due = [];
  for (const d of config.devices) {
    const addr = parseAddress(d.mgmtAddress, port);
    if (!addr) continue;
    const key = `${d.name}|${addr.host}:${addr.port}`;
    const last = tlsCheckedAt.get(key);
    if (last && at - last < everyMs) continue;
    due.push({ d, addr, key });
  }
  const out = {};
  await pool(due, concurrency, async ({ d, addr, key }) => {
    out[d.name] = { ...(await probe(addr, timeoutMs)), checkedAt: Date.now() };
    tlsCheckedAt.set(key, at);
  });
  if (tlsCheckedAt.size > 50000) tlsCheckedAt.clear();
  return out;
}
export const _resetTlsCache = () => tlsCheckedAt.clear();

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

function readMetrics(file) {
  if (!file) return {};
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (e) {
    console.warn(`[edge] METRICS_FILE 를 읽지 못했습니다: ${e.code || e.name}`); // 파일 내용은 찍지 않는다
    return {};
  }
}

const metric = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// 인증 실패한 vCenter — 키: 장비 이름 + 설정 파일 수정 시각. 파일을 고치면 다시 시도한다.
const authBlocked = new Set();

function readCredFile(file, label = 'VCENTERS_FILE') {
  if (!file) return { list: [], mtime: 0 };
  try {
    const st = fs.statSync(file);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { list: Array.isArray(j) ? j.filter((x) => x && typeof x === 'object' && typeof x.device === 'string') : [], mtime: st.mtimeMs };
  } catch (e) {
    console.warn(`[edge] ${label} 를 읽지 못했습니다: ${e.code || e.name}`); // 내용(비밀번호)은 찍지 않는다
    return { list: [], mtime: 0 };
  }
}
const readVcenters = (file) => readCredFile(file, 'VCENTERS_FILE');

const HW_LABEL = { warning: '하드웨어 경고', critical: '하드웨어 심각' };
const KIND_KO = { temp: '온도', fan: '팬', psu: '전원공급장치', drive: '디스크', controller: '스토리지 컨트롤러', cpu: '프로세서', memory: '메모리' };

/** Redfish 수집 → { 장비이름: 보고 항목(hardware 포함) }. 인증 실패는 설정 파일을 고칠 때까지 다시 로그인하지 않는다. */
export async function collectRedfishAll(config, file, { concurrency = 8, deadlineMs = 60000 } = {}) {
  const { list, mtime } = readCredFile(file, 'REDFISH_FILE');
  const known = new Map(config.devices.map((d) => [d.name, d]));
  const out = {};
  await pool(list.filter((v) => known.has(v.device)), concurrency, async (v) => {
    const key = `rf:${v.device}@${mtime}`;
    if (authBlocked.has(key)) {
      out[v.device] = { name: v.device, state: 'unknown', detail: 'BMC 인증 실패로 수집 중지 — 설정 파일을 고치면 다시 시도합니다', cpu: null, memory: null, disk: null };
      return;
    }
    try {
      const hw = await collectRedfish(v, { deadlineMs, readFile: (f) => fs.readFileSync(f) });
      const bad = hw.components.filter((x) => x.health === 'warning' || x.health === 'critical');
      const notes = [];
      if (hw.powerState) notes.push(`전원 ${hw.powerState}`);
      if (bad.length) notes.push(`${HW_LABEL[hw.health] || '이상'}: ${bad.slice(0, 5).map((x) => `${KIND_KO[x.kind] || x.kind} ${x.name}`).join(', ')}${bad.length > 5 ? ` 외 ${bad.length - 5}` : ''}`);
      if (hw.partial.length) notes.push(`일부 못 읽음(${hw.partial.join(', ')})`);
      const { partial, requests, ...hardware } = hw; // eslint-disable-line no-unused-vars
      out[v.device] = {
        name: v.device, state: hw.powerState === 'Off' ? 'down' : 'up', detail: notes.join(' · ') || 'BMC 정상 응답',
        cpu: null, memory: null, disk: null, hardware: { ...hardware, partial: hw.partial.length > 0 },
      };
    } catch (e) {
      if (e.authFailed) authBlocked.add(key);
      out[v.device] = { name: v.device, state: e.authFailed ? 'unknown' : 'down', detail: `BMC: ${String(e.message).slice(0, 180)}`, cpu: null, memory: null, disk: null };
    }
  });
  return out;
}

const TIB = 1024 ** 4;
const tib = (b) => (b === null || b === undefined ? '—' : (b / TIB).toFixed(1));

/** 스토리지 REST 수집 → { 장비이름: 보고 항목(hardware·storage 포함) }. 인증 실패는 설정 파일을 고칠 때까지 다시 로그인하지 않는다. */
export async function collectStorageAll(config, file, { concurrency = 4, deadlineMs = 60000 } = {}) {
  const { list, mtime } = readCredFile(file, 'STORAGE_FILE');
  const known = new Map(config.devices.map((d) => [d.name, d]));
  const out = {};
  await pool(list.filter((v) => known.has(v.device)), concurrency, async (v) => {
    const key = `st:${v.device}@${mtime}`;
    if (authBlocked.has(key)) {
      out[v.device] = { name: v.device, state: 'unknown', detail: '스토리지 인증 실패로 수집 중지 — 설정 파일을 고치면 다시 시도합니다', cpu: null, memory: null, disk: null };
      return;
    }
    try {
      const s = await collectStorage(v, { deadlineMs, readFile: (f) => fs.readFileSync(f) });
      const notes = [`용량 ${tib(s.usedBytes)}/${tib(s.totalBytes)} TiB`];
      if (s.version) notes.push(`OS ${s.version}`);
      if (s.alerts && (s.alerts.critical || s.alerts.major)) notes.push(`미해결 경보 심각 ${s.alerts.critical}·주요 ${s.alerts.major}`);
      const badPools = s.pools.filter((p) => p.health === 'warning' || p.health === 'critical');
      if (badPools.length) notes.push(`풀 이상: ${badPools.slice(0, 3).map((p) => p.name).join(', ')}`);
      if (s.partial.length) notes.push(`일부 못 읽음(${s.partial.join(', ')})`);
      out[v.device] = {
        name: v.device, state: 'up', detail: notes.join(' · ').slice(0, 200), cpu: null, memory: null, disk: s.usedPct,
        hardware: {
          health: s.health, manufacturer: s.vendor, model: s.model, serial: s.serial, powerState: null,
          components: s.nodes.map((n) => ({ kind: 'controller', name: n.name, health: n.health })), partial: s.partial.length > 0,
        },
        inventory: { storageVersion: s.version },
        storage: { kind: s.kind, totalBytes: s.totalBytes, usedBytes: s.usedBytes, pools: s.pools, alerts: s.alerts },
      };
    } catch (e) {
      if (e.authFailed) authBlocked.add(key);
      out[v.device] = { name: v.device, state: e.authFailed ? 'unknown' : 'down', detail: `스토리지: ${String(e.message).slice(0, 180)}`, cpu: null, memory: null, disk: null };
    }
  });
  return out;
}

// 스위치 오류 카운터 직전 값 — 키: 장비 이름. 장비가 목록에서 빠지면 지운다.
const lastCounters = new Map();
export const _resetNetCounters = () => lastCounters.clear();

/** 스위치 수집 → { 장비이름: 보고 항목(hardware·network 포함) }. 인증 실패는 설정 파일을 고칠 때까지 다시 로그인하지 않는다. */
export async function collectNetworkAll(config, file, { concurrency = 8, deadlineMs = 60000 } = {}) {
  const { list, mtime } = readCredFile(file, 'NETWORK_FILE');
  const known = new Map(config.devices.map((d) => [d.name, d]));
  const targets = list.filter((v) => known.has(v.device));
  for (const k of lastCounters.keys()) if (!targets.some((v) => v.device === k)) lastCounters.delete(k);
  const out = {};
  await pool(targets, concurrency, async (v) => {
    const key = `net:${v.device}@${mtime}`;
    if (authBlocked.has(key)) {
      out[v.device] = { name: v.device, state: 'unknown', detail: '스위치 인증 실패로 수집 중지 — 설정 파일을 고치면 다시 시도합니다', cpu: null, memory: null, disk: null };
      return;
    }
    try {
      const s = await collectSwitch(v, { deadlineMs, readFile: (f) => fs.readFileSync(f) });
      const prev = lastCounters.get(v.device);
      const deltas = errorDeltas(prev, s.counters);
      if (Object.keys(s.counters).length) lastCounters.set(v.device, s.counters);
      const known2 = Object.entries(deltas).filter(([, d]) => d !== null);
      const errorsDelta = prev && known2.length ? known2.reduce((a, [, d]) => a + d, 0) : null;
      const topErrors = known2.filter(([, d]) => d > 0).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, delta]) => ({ name, delta }));
      const notes = [];
      if (s.ports) notes.push(`포트 up ${s.ports.up} · down ${s.ports.down}${s.ports.errDisabled ? ` · err-disabled ${s.ports.errDisabled}` : ''}`);
      if (errorsDelta) notes.push(`오류 +${errorsDelta}`);
      if (s.version) notes.push(`OS ${s.version}`);
      const badEnv = s.components.filter((c) => c.health === 'warning');
      if (badEnv.length) notes.push(`환경 이상: ${badEnv.map((c) => c.name).join(', ')}`);
      if (s.partial.length) notes.push(`일부 못 읽음(${s.partial.join(', ')})`);
      out[v.device] = {
        name: v.device, state: 'up', detail: notes.join(' · ').slice(0, 200), cpu: s.cpu, memory: s.memory, disk: null,
        hardware: { health: s.health, manufacturer: s.vendor, model: s.model, serial: s.serial, powerState: null, components: s.components, partial: s.partial.length > 0 },
        inventory: { netVersion: s.version },
        network: { ports: s.ports, errDisabled: s.errDisabled, errorsDelta, topErrors },
      };
    } catch (e) {
      if (e.authFailed) authBlocked.add(key);
      out[v.device] = { name: v.device, state: e.authFailed ? 'unknown' : 'down', detail: `스위치: ${String(e.message).slice(0, 180)}`, cpu: null, memory: null, disk: null };
    }
  });
  return out;
}

// SNMP 업타임 직전 값 — 줄었으면 재부팅. 키: 장비 이름.
const lastUptime = new Map();
export const _resetSnmpUptime = () => lastUptime.clear();

/** SNMP v2c 수집 → { 장비이름: 보고 항목 }. v2c 는 커뮤니티가 틀려도 '응답 없음' 이라 인증 실패를 따로 막지 않는다(재시도 1회·시한). */
export async function collectSnmpAll(config, file, { concurrency = 16, deadlineMs = 20000, collector = collectSnmp } = {}) {
  const { list } = readCredFile(file, 'SNMP_FILE');
  const known = new Map(config.devices.map((d) => [d.name, d]));
  const targets = list.filter((v) => known.has(v.device));
  for (const k of lastUptime.keys()) if (!targets.some((v) => v.device === k)) lastUptime.delete(k);
  const out = {};
  await pool(targets, concurrency, async (v) => {
    try {
      const community = typeof v.communityEnv === 'string' ? process.env[v.communityEnv] : v.community;
      const s = await collector({ ...v, community }, { deadlineMs });
      const prev = lastUptime.get(v.device);
      if (s.uptimeSec !== null) lastUptime.set(v.device, s.uptimeSec);
      const notes = [];
      if (s.uptimeSec !== null) notes.push(`가동 ${s.uptimeSec >= 86400 ? `${Math.floor(s.uptimeSec / 86400)}일` : `${Math.floor(s.uptimeSec / 3600)}시간`}`);
      if (prev !== undefined && s.uptimeSec !== null && s.uptimeSec < prev) notes.push('재부팅 감지');
      if (s.ports) notes.push(`포트 up ${s.ports.up} · down ${s.ports.down}`);
      if (s.sysDescr) notes.push(s.sysDescr.slice(0, 60));
      if (s.partial.length) notes.push(`일부 못 읽음(${s.partial.join(', ')})`);
      out[v.device] = { name: v.device, state: 'up', detail: notes.join(' · ').slice(0, 200), cpu: s.cpu, memory: s.memory, disk: s.disk };
    } catch (e) {
      out[v.device] = { name: v.device, state: 'down', detail: `SNMP: ${String(e.message).slice(0, 180)}`, cpu: null, memory: null, disk: null };
    }
  });
  return out;
}

/** vCenter 수집 → { 장비이름: 보고 항목 } (vCenter 장비 + 이름이 맞는 ESXi 호스트 장비). */
export async function collectVcenters(config, vcFile, { concurrency = 4, deadlineMs = 120000, vmSink = null } = {}) {
  const { list, mtime } = readVcenters(vcFile);
  const known = new Map(config.devices.map((d) => [d.name, d]));
  const out = {};
  await pool(list.filter((v) => known.has(v.device)), concurrency, async (v) => {
    const key = `${v.device}@${mtime}`;
    if (authBlocked.has(key)) {
      out[v.device] = { name: v.device, state: 'unknown', detail: '인증 실패로 수집 중지 — 설정 파일을 고치면 다시 시도합니다', cpu: null, memory: null, disk: null };
      return;
    }
    try {
      const s = await collectVcenter(v, { deadlineMs });
      if (vmSink && s.vmList) vmSink.set(v.device, s.vmList);
      const notes = [`호스트 ${s.hostCount}대${s.disconnected ? `(연결 끊김 ${s.disconnected})` : ''}`, `VM ${s.vms}대(켜짐 ${s.vmsOn})`, `데이터스토어 ${s.datastores}개`];
      if (s.disconnected) notes.push('사용률은 연결된 호스트만');
      if (s.perfError) notes.push(`성능 카운터 못 읽음: ${s.perfError}`);
      if (s.clusterError) notes.push(`클러스터 못 읽음: ${s.clusterError}`);
      if (s.alarmError) notes.push(`vCenter 경보 못 읽음: ${s.alarmError}`);
      if (s.hostConfigError) notes.push(`호스트 보안 구성 못 읽음: ${s.hostConfigError}`);
      if (s.hostAdvError) notes.push(`호스트 고급 설정(원격 syslog·MOB·계정 잠금) 못 읽음: ${s.hostAdvError}`);
      if (s.hostNetError) notes.push(`호스트 NIC 못 읽음: ${s.hostNetError}`);
      if (s.hostPathsError) notes.push(`호스트 스토리지 경로 못 읽음: ${s.hostPathsError}`);
      if (s.hostSensorsError) notes.push(`호스트 하드웨어 센서 못 읽음: ${s.hostSensorsError}`);
      if (s.appliance?.error) notes.push(`어플라이언스 상태 못 읽음: ${s.appliance.error}`);
      if (s.dvpgError) notes.push(`분산 포트그룹 못 읽음: ${s.dvpgError}`);
      out[v.device] = { name: v.device, state: 'up', detail: notes.join(' · ').slice(0, 200), cpu: s.cpu, memory: s.memory, disk: s.disk, perf: s.perf,
        inventory: { vcVersion: s.version || null, vcBuild: s.build || null }, ...(s.datastoreList ? { datastores: s.datastoreList } : {}), ...(s.clusterList ? { clusters: s.clusterList } : {}), ...(s.alarmList ? { alarms: s.alarmList } : {}), ...(s.appliance ? { appliance: s.appliance } : {}), ...(s.dvPortgroups ? { dvPortgroups: s.dvPortgroups } : {}) };
      for (const h of s.hosts) {
        const dev = known.get(h.name);
        if (!dev || dev.type !== 'esxi_host') continue;
        const state = h.connection === 'connected' ? 'up' : h.connection === 'unknown' ? 'unknown' : 'down';
        out[h.name] = {
          name: h.name, state, cpu: h.cpu, memory: h.memory, disk: null, perf: h.perf || null, inventory: h.inventory || null, ...(h.nics ? { nics: h.nics } : {}), ...(h.paths ? { paths: h.paths } : {}), ...(h.sensors ? { sensors: h.sensors } : {}),
          detail: `vCenter ${v.device} · ${h.connection}${h.maintenance ? ' · 유지보수 모드' : ''}`,
          // 중앙이 유지보수 모드 동안 알림을 무음으로 하고 오래된 유지보수 모드를 센다(0.7.0~). 못 읽었으면 싣지 않는다.
          ...(typeof h.maintenance === 'boolean' ? { vcMaintenance: h.maintenance } : {}),
        };
      }
    } catch (e) {
      if (e.authFailed) authBlocked.add(key);
      out[v.device] = { name: v.device, state: e.authFailed ? 'unknown' : 'down', detail: String(e.message).slice(0, 200), cpu: null, memory: null, disk: null };
    }
  });
  return out;
}

// vCenter 별 마지막으로 보낸 VM 목록 — { hash, at }. 디스크 사용량(committedGb)·그 순간 사용률(cpuPct·memPct)·메모리 회수(balloonMb·swapMb)는 해시에서 뺀다(조금씩 바뀔 때마다 다시 보내지 않게 —
// 사용률은 1시간마다 다시 보낼 때 표본으로 실린다).
const vmSent = new Map();
export const _resetVmSent = () => vmSent.clear();
export const vmHash = (list) => crypto.createHash('sha256').update(JSON.stringify(list.map(({ committedGb, cpuPct, memPct, balloonMb, swapMb, ...rest }) => rest))).digest('hex');

/** 바뀐(또는 오래된) VM 목록만 중앙에 보낸다. 실패는 다음 주기에 다시 보낸다. 반환: 보낸 vCenter 수. */
export async function pushVms(base, token, vmSink, { refreshMs = 3600000, send = call } = {}) {
  let sent = 0;
  for (const [device, list] of vmSink) {
    const hash = vmHash(list);
    const prev = vmSent.get(device);
    if (prev && prev.hash === hash && Date.now() - prev.at < refreshMs) continue;
    try {
      const r = await send(base, token, 'POST', '/api/agent/v1/vms', { vcenter: device, collectedAt: Date.now(), vms: list });
      vmSent.set(device, { hash, at: Date.now() });
      sent += 1;
      console.log(`[edge] ${device}: VM ${r.accepted}대 보냄${r.invalid ? ` (형식 오류 ${r.invalid})` : ''}`);
    } catch (e) {
      console.error(`[edge] ${device}: VM 목록 전송 실패 — ${e.message}`);
    }
  }
  return sent;
}

export async function collect(config, opts = {}) {
  const port = Number(opts.probePort) || 443;
  const timeout = Number(opts.timeoutMs) || 3000;
  const metrics = opts.metrics || {};
  const fromVc = opts.vcResults || {};
  const fromRf = opts.rfResults || {};
  const fromSt = opts.stResults || {};
  const fromNet = opts.netResults || {};
  const fromSnmp = opts.snmpResults || {};
  return pool(config.devices, Number(opts.concurrency) || 32, async (d) => {
    if (fromSt[d.name] || fromNet[d.name] || (fromSnmp[d.name] && !fromVc[d.name] && !fromRf[d.name])) {
      // 스토리지·스위치·SNMP 결과가 보고 자체. 그쪽이 못 준 칸(null)만 지표 파일로 채운다.
      const r = { ...(fromSt[d.name] || fromNet[d.name] || fromSnmp[d.name]) };
      const m = metrics[d.name] || {};
      for (const k of ['cpu', 'memory', 'disk']) if (r[k] === null) r[k] = metric(m[k]);
      return r;
    }
    const rf = fromRf[d.name];
    // vCenter 가 상태·사용률을 줬으면 그쪽을 쓰고 하드웨어만 얹는다(ESXi 호스트). 아니면 Redfish 결과 자체가 보고.
    if (rf && fromVc[d.name]) {
      const r = { ...fromVc[d.name], hardware: rf.hardware };
      if (rf.hardware && r.detail) r.detail = `${r.detail} · ${rf.detail}`.slice(0, 200);
      return r;
    }
    if (rf) {
      const m = metrics[d.name] || {};
      return { ...rf, cpu: metric(m.cpu), memory: metric(m.memory), disk: metric(m.disk) };
    }
    if (fromVc[d.name]) {
      // 지표 파일 값은 vCenter 가 못 준 칸(null)만 채운다.
      const r = { ...fromVc[d.name] };
      const m = metrics[d.name] || {};
      for (const k of ['cpu', 'memory', 'disk']) if (r[k] === null) r[k] = metric(m[k]);
      return r;
    }
    const addr = parseAddress(d.mgmtAddress, port);
    const r = addr ? await probeTcp(addr, timeout) : { state: 'unknown', detail: '관리 주소 없음' };
    const m = metrics[d.name] || {};
    return { name: d.name, state: r.state, detail: r.detail, cpu: metric(m.cpu), memory: metric(m.memory), disk: metric(m.disk) };
  });
}

async function call(base, token, method, path, body) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: { authorization: `Agent ${token}`, 'x-agent-version': VERSION, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}`);
  return res.json();
}

export async function runOnce(env = process.env) {
  const base = env.CENTRAL_URL;
  const token = env.AGENT_TOKEN;
  const config = await call(base, token, 'GET', '/api/agent/v1/config');
  const syslog = ensureSyslogListener(env);
  if (syslog) syslog.setDevices(config.devices);
  const vmSink = new Map();
  const vcResults = await collectVcenters(config, env.VCENTERS_FILE, { deadlineMs: Number(env.VC_DEADLINE_MS) || 120000, vmSink });
  const rfResults = await collectRedfishAll(config, env.REDFISH_FILE, { deadlineMs: Number(env.RF_DEADLINE_MS) || 60000 });
  const stResults = await collectStorageAll(config, env.STORAGE_FILE, { deadlineMs: Number(env.ST_DEADLINE_MS) || 60000 });
  const netResults = await collectNetworkAll(config, env.NETWORK_FILE, { deadlineMs: Number(env.NET_DEADLINE_MS) || 60000 });
  const snmpResults = await collectSnmpAll(config, env.SNMP_FILE, { deadlineMs: Number(env.SNMP_DEADLINE_MS) || 20000 });
  const devices = await collect(config, {
    probePort: env.PROBE_PORT, timeoutMs: env.PROBE_TIMEOUT_MS, concurrency: env.PROBE_CONCURRENCY, metrics: readMetrics(env.METRICS_FILE), vcResults, rfResults, stResults, netResults, snmpResults,
  });
  if (env.TLS_CHECK !== '0') {
    const tlsResults = await collectTls(config, {
      port: Number(env.PROBE_PORT) || 443, timeoutMs: Number(env.TLS_TIMEOUT_MS) || 5000, everyMs: (Number(env.TLS_CHECK_HOURS) || 6) * 3600000,
    });
    for (const d of devices) if (tlsResults[d.name]) d.tls = tlsResults[d.name];
  }
  const checks = Array.isArray(config.checks) && config.checks.length && env.HTTP_CHECK !== '0'
    ? await runChecks(config.checks, { concurrency: Number(env.HTTP_CHECK_CONCURRENCY) || 16 }) : undefined;
  if (syslog) {
    const { logs, stat } = syslog.drain();
    // syslog 를 켰으면 모든 장비에 싣는다(0건도 '이번 주기에 심각 로그 없음' 이라는 사실 — 열린 로그 이벤트를 닫는 근거).
    for (const d of devices) d.logs = logs[d.name] || { counts: [0, 0, 0, 0, 0, 0, 0, 0], patterns: [] };
    if (stat.unmatched) console.log(`[edge] syslog: 받은 ${stat.received}건 중 장비를 못 찾은 ${stat.unmatched}건은 버렸습니다`);
  }
  const summary = await call(base, token, 'POST', '/api/agent/v1/report', { collectedAt: Date.now(), devices, ...(checks ? { checks } : {}) });
  console.log(`[edge] ${config.corp.code}: 장비 ${devices.length}대 보고 — 반영 ${summary.accepted} · up ${summary.up} · down ${summary.down} · unknown ${summary.unknown}`);
  if (vmSink.size) await pushVms(base, token, vmSink, { refreshMs: (Number(env.VM_REFRESH_MIN) || 60) * 60000 });
  return { config, summary };
}

/** 중앙에 쌓인 연결 시험 요청을 가져가 실행하고 결과를 보낸다. 반환: 처리한 건수. */
export async function serveConnTests(env = process.env, { run = runConnTest } = {}) {
  const base = env.CENTRAL_URL;
  const token = env.AGENT_TOKEN;
  const tests = await call(base, token, 'GET', '/api/agent/v1/conn-tests');
  if (!Array.isArray(tests) || !tests.length) return 0;
  await pool(tests.slice(0, 5), 2, async (t) => {
    let result;
    try { result = await run(t.device, { env }); } catch (e) { result = { steps: [{ step: 'agent', status: 'fail', detail: String(e.message || e).slice(0, 200), ms: null, cause: 'other' }], cause: 'other' }; }
    await call(base, token, 'POST', `/api/agent/v1/conn-tests/${t.id}`, result);
  });
  return tests.length;
}

async function main() {
  if (!process.env.CENTRAL_URL || !process.env.AGENT_TOKEN) {
    console.error('CENTRAL_URL 과 AGENT_TOKEN 을 지정하세요.');
    process.exit(2);
  }
  if (/^http:/i.test(process.env.CENTRAL_URL) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(process.env.CENTRAL_URL)) {
    console.warn('[edge] 경고: 중앙 주소가 https 가 아닙니다. 토큰이 평문으로 오갑니다.');
  }
  for (;;) {
    let waitSec = 300;
    try {
      const { config } = await runOnce();
      waitSec = config.monitoring?.pollIntervalSec || 300;
    } catch (e) {
      console.error(`[edge] 주기 실패: ${e.message}`); // 실패해도 멈추지 않고 다음 주기에 다시 시도
      waitSec = 60;
    }
    if (process.env.ONCE === '1') break;
    // 쉬는 동안 연결 시험 요청을 짧은 간격으로 확인한다(CONNTEST=0 이면 끔).
    const until = Date.now() + waitSec * 1000;
    const step = Math.max(5, Number(process.env.CONNTEST_POLL_SEC) || 15) * 1000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(step, until - Date.now())));
      if (process.env.CONNTEST === '0' || Date.now() >= until) continue;
      try { await serveConnTests(); } catch (e) { console.error(`[edge] 연결 시험 확인 실패: ${e.message}`); }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
