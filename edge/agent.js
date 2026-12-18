// 법인 엣지 에이전트 — 법인 네트워크 안에서 돌며 장비 상태를 모아 중앙에 요약만 보낸다.
//
//   1) 중앙 GET /api/agent/v1/config 로 이 법인의 장비 목록과 감시 설정(수집 주기·임계치)을 받는다.
//   2) 장비의 관리 주소로 TCP 연결을 시도해 도달 여부(up/down)를 잰다. 주소가 없으면 unknown.
//   3) METRICS_FILE(JSON — { "장비이름": { "cpu": 41, "memory": 63, "disk": 70 } })이 있으면 지표를 붙인다.
//      vCenter·스토리지 등 다른 수집기의 결과를 이 파일로 넘기면 된다. 못 읽은 지표는 null 로 보낸다(0 이 아니다).
//   4) POST /api/agent/v1/report 로 보내고, 감시 설정의 수집 주기만큼 쉰 뒤 반복한다.
//
// 장비 데이터는 법인 밖으로 나가지 않고, 중앙에는 상태 요약만 간다. 의존성 없음(Node 22 내장 모듈만).
//
// 환경 변수: CENTRAL_URL(필수, https 권장) · AGENT_TOKEN(필수, 중앙에서 발급한 dvce_…) · METRICS_FILE · PROBE_PORT(기본 443)
//           PROBE_TIMEOUT_MS(기본 3000) · PROBE_CONCURRENCY(기본 32) · ONCE=1(한 번만 돌고 끝)
import net from 'node:net';
import fs from 'node:fs';

export const VERSION = '0.1.0';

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

export async function collect(config, opts = {}) {
  const port = Number(opts.probePort) || 443;
  const timeout = Number(opts.timeoutMs) || 3000;
  const metrics = opts.metrics || {};
  return pool(config.devices, Number(opts.concurrency) || 32, async (d) => {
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
  const devices = await collect(config, {
    probePort: env.PROBE_PORT, timeoutMs: env.PROBE_TIMEOUT_MS, concurrency: env.PROBE_CONCURRENCY, metrics: readMetrics(env.METRICS_FILE),
  });
  const summary = await call(base, token, 'POST', '/api/agent/v1/report', { collectedAt: Date.now(), devices });
  console.log(`[edge] ${config.corp.code}: 장비 ${devices.length}대 보고 — 반영 ${summary.accepted} · up ${summary.up} · down ${summary.down} · unknown ${summary.unknown}`);
  return { config, summary };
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
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
