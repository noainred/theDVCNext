// 스토리지 REST 수집기 — Dell Unity(Unisphere REST) · Dell PowerStore(REST API). Node 내장 모듈만 쓴다.
//
//   Unity     : Basic 인증 + X-EMC-REST-CLIENT: true 헤더. GET /api/types/<종류>/instances?fields=… → { entries:[{ content }] }
//               system(이름·모델·시리얼·health) · systemCapacity(sizeTotal·sizeUsed) · pool(풀별 용량·health) ·
//               storageProcessor(SP health) · installedSoftwareVersion(version).
//               health.value(HealthEnum): 0 UNKNOWN · 5 OK · 7 OK_BUT · 10 DEGRADED · 15 MINOR · 20 MAJOR · 25 CRITICAL · 30 NON_RECOVERABLE.
//   PowerStore: Basic 인증. 공간은 일반 컬렉션이 아니라 POST /api/rest/metrics/generate(entity space_metrics_by_cluster)로 뽑는다 —
//               POST 에는 CSRF 토큰(DELL-EMC-TOKEN, GET /api/rest/login_session 응답 헤더)을 싣는다. 응답은 시계열이고 최신 점이 아직
//               집계 전이라 physical_total 이 빌 수 있어 One_Day → One_Hour → Five_Mins 순으로 값이 있는 가장 최근 점을 쓴다.
//               appliance(모델·서비스 태그) · software_installed(버전) · node · alert(state=ACTIVE, 심각도별 개수).
// 규칙(redfish.js 와 같음): 자격증명은 엣지 설정 파일에만 · TLS 검증을 끄는 옵션 없음(caFile) · 리다이렉트 안 따라감 · 응답 크기 상한 ·
//   장비당 시한이 지나면 요청을 끊는다 · 401/403 은 authFailed(계정 잠금 방지 — 재시도 금지) · 못 읽은 값은 null · 일부 실패는 partial.
// 실제 장비로는 시험하지 않았다(벤더 문서 + 참고 저장소의 수집 경험 기준). 응답 모양이 다르면 partial 로 드러난다.
import http from 'node:http';
import https from 'node:https';

const MAX_RESPONSE = 16 * 1024 * 1024;
const HEALTH_RANK = { ok: 0, warning: 1, critical: 2 };

export class StError extends Error {
  constructor(message, { authFailed = false, status = null } = {}) { super(message); this.authFailed = authFailed; this.status = status; }
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v, max = 64) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const worst = (list) => list.reduce((a, h) => (h && (a === null || HEALTH_RANK[h] > HEALTH_RANK[a]) ? h : a), null);
const pct = (used, total) => (used !== null && total ? Math.round((used / total) * 1000) / 10 : null);

/** Unity HealthEnum → ok·warning·critical·null(모름) */
export function unityHealth(h) {
  const v = num(h?.value ?? h);
  if (v === null || v === 0) return null;
  if (v === 5 || v === 7) return 'ok';
  if (v === 10 || v === 15) return 'warning';
  return v >= 20 ? 'critical' : null;
}

export class StClient {
  constructor({ url, username, password, ca, timeoutMs = 20000, headers = {}, pathPrefix = '/api/' }) {
    const u = new URL(url);
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new StError('스토리지 주소는 https:// 여야 합니다.');
    this.base = u;
    this.headers = { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`, accept: 'application/json', ...headers };
    this.pathPrefix = pathPrefix; this.ca = ca; this.timeoutMs = timeoutMs; this.aborted = false; this.current = new Set(); this.cookie = null; this.requests = 0;
  }

  abort() { this.aborted = true; for (const r of this.current) r.destroy(new StError('수집 시한 초과로 중단')); }

  /** → { status, headers, body } — 2xx 가 아니면 던진다. 같은 장비 안의 경로만(path 는 '/' 로 시작). */
  request(method, path, body, extra = {}) {
    if (this.aborted) return Promise.reject(new StError('수집 시한 초과로 중단'));
    if (typeof path !== 'string' || !path.startsWith(this.pathPrefix)) return Promise.reject(new StError('잘못된 경로'));
    const url = new URL(path, this.base);
    const isHttps = url.protocol === 'https:';
    const payload = body === undefined ? null : JSON.stringify(body);
    const ctype = extra['content-type'] || 'application/json';
    this.requests += 1;
    return new Promise((resolve, reject) => {
      const req = (isHttps ? https : http).request(url, {
        method,
        headers: { ...this.headers, ...extra, ...(this.cookie ? { cookie: this.cookie } : {}), ...(payload ? { 'content-type': ctype, 'content-length': Buffer.byteLength(payload) } : {}) },
        timeout: this.timeoutMs,
        ...(isHttps && this.ca ? { ca: this.ca } : {}),
      }, (res) => {
        const sc = res.headers['set-cookie'];
        if (sc && sc[0]) this.cookie = sc.map((c) => c.split(';')[0]).join('; ');
        const chunks = []; let size = 0;
        res.on('data', (c) => { size += c.length; if (size > MAX_RESPONSE) req.destroy(new StError('응답이 너무 큽니다')); else chunks.push(c); });
        res.on('end', () => {
          this.current.delete(req);
          if (res.statusCode === 401 || res.statusCode === 403) return reject(new StError(`인증 실패(HTTP ${res.statusCode})`, { authFailed: true, status: res.statusCode }));
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(new StError(`HTTP ${res.statusCode} ${path.split('?')[0].slice(0, 60)}`, { status: res.statusCode }));
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) { try { json = JSON.parse(text); } catch { return reject(new StError('JSON 이 아닙니다')); } }
          resolve({ status: res.statusCode, headers: res.headers, body: json });
        });
      });
      this.current.add(req);
      req.on('timeout', () => req.destroy(new StError(`${this.timeoutMs}ms 응답 없음`)));
      req.on('error', (e) => { this.current.delete(req); reject(e instanceof StError ? e : new StError(e.code || e.message)); });
      req.end(payload || undefined);
    });
  }

  async get(path) { return (await this.request('GET', path)).body; }
}

// ── Unity ─────────────────────────────────────────────────────────
const entries = (v) => (Array.isArray(v?.entries) ? v.entries.map((e) => e?.content || {}) : []);

/** 원시 응답 묶음 → 요약(순수 함수). raw: { system, capacity, pools, sps, version } 각각 응답 본문 또는 null */
export function summarizeUnity(raw) {
  const sys = entries(raw.system)[0] || {};
  const cap = entries(raw.capacity)[0] || {};
  const pools = entries(raw.pools).slice(0, 64).map((p) => ({ name: str(p.name) || '?', totalBytes: num(p.sizeTotal), usedBytes: num(p.sizeUsed), health: unityHealth(p.health) }));
  const nodes = entries(raw.sps).slice(0, 16).map((s) => ({ name: str(s.name) || str(s.id) || 'SP', health: unityHealth(s.health) }));
  const total = num(cap.sizeTotal) ?? (pools.length ? pools.reduce((a, p) => a + (p.totalBytes || 0), 0) || null : null);
  const used = num(cap.sizeUsed) ?? (pools.length && pools.every((p) => p.usedBytes !== null) ? pools.reduce((a, p) => a + p.usedBytes, 0) : null);
  return {
    kind: 'unity', vendor: 'Dell EMC', name: str(sys.name), model: str(sys.model), serial: str(sys.serialNumber),
    version: str(entries(raw.version)[0]?.version, 32),
    health: worst([unityHealth(sys.health), ...pools.map((p) => p.health), ...nodes.map((n) => n.health)]),
    totalBytes: total, usedBytes: used, usedPct: pct(used, total), pools, nodes, alerts: null,
  };
}

async function collectUnity(c, soft) {
  const raw = {
    system: await soft('system', () => c.get('/api/types/system/instances?fields=name,model,serialNumber,health')),
    capacity: await soft('capacity', () => c.get('/api/types/systemCapacity/instances?fields=sizeTotal,sizeUsed,sizeFree')),
    pools: await soft('pools', () => c.get('/api/types/pool/instances?fields=name,sizeTotal,sizeUsed,health&per_page=200')),
    sps: await soft('sps', () => c.get('/api/types/storageProcessor/instances?fields=name,health')),
    version: await soft('version', () => c.get('/api/types/installedSoftwareVersion/instances?fields=version')),
  };
  return summarizeUnity(raw);
}

// ── PowerStore ────────────────────────────────────────────────────
export const PS_INTERVALS = Object.freeze(['One_Day', 'One_Hour', 'Five_Mins']);
const SEV = { critical: 'critical', major: 'major', minor: 'minor' };

/** 시계열 → physical_total 이 있는 가장 최근 점(없으면 null) */
export function latestSpacePoint(points) {
  const list = (Array.isArray(points) ? points : [points]).filter((p) => p && num(p.physical_total) > 0);
  if (!list.length) return null;
  return list.reduce((a, p) => (String(p.timestamp || '') > String(a.timestamp || '') ? p : a));
}

/** 원시 → 요약(순수). raw: { appliances, software, nodes, space(점|null), alerts(목록|null) } */
export function summarizePowerStore(raw) {
  const ap = Array.isArray(raw.appliances) ? raw.appliances : [];
  const nodes = (Array.isArray(raw.nodes) ? raw.nodes : []).slice(0, 16).map((n) => ({ name: str(n.name) || `node ${n.slot ?? ''}`.trim(), health: null }));
  let alerts = null;
  if (Array.isArray(raw.alerts)) {
    alerts = { critical: 0, major: 0, minor: 0 };
    for (const a of raw.alerts) { const k = SEV[String(a.severity || '').toLowerCase()]; if (k) alerts[k] += 1; }
  }
  const total = num(raw.space?.physical_total);
  const used = num(raw.space?.physical_used);
  return {
    kind: 'powerstore', vendor: 'Dell EMC', name: str(ap[0]?.name), model: str(ap[0]?.model), serial: str(ap[0]?.service_tag),
    version: str(Array.isArray(raw.software) ? raw.software[0]?.release_version : null, 32),
    // 상태는 미해결 경보로 정한다(PowerStore 는 장비 전체 health 필드가 없다): Critical → 심각, Major → 경고.
    health: alerts ? (alerts.critical ? 'critical' : alerts.major ? 'warning' : 'ok') : null,
    totalBytes: total, usedBytes: used, usedPct: pct(used, total), pools: [], nodes, alerts,
  };
}

async function collectPowerStore(c, soft, partial) {
  // CSRF 토큰 — login_session 응답 헤더(세션 쿠키도 이때 받는다). 못 받아도 GET 은 Basic 으로 계속한다.
  let token = null;
  try { token = (await c.request('GET', '/api/rest/login_session')).headers['dell-emc-token'] || null; } catch (e) { if (e.authFailed || c.aborted) throw e; partial.push('login_session'); }
  let space = null;
  for (const interval of PS_INTERVALS) {
    try {
      const r = await c.request('POST', '/api/rest/metrics/generate', { entity: 'space_metrics_by_cluster', entity_id: '0', interval }, token ? { 'DELL-EMC-TOKEN': token } : {});
      space = latestSpacePoint(r.body);
      if (space) break;
    } catch (e) { if (e.authFailed || c.aborted) throw e; }
  }
  if (!space) partial.push('space');
  return summarizePowerStore({
    appliances: await soft('appliance', () => c.get('/api/rest/appliance?select=id,name,model,service_tag')),
    software: await soft('software', () => c.get('/api/rest/software_installed?select=release_version&limit=1')),
    nodes: await soft('nodes', () => c.get('/api/rest/node?select=id,name,slot&limit=32')),
    alerts: await soft('alerts', () => c.get('/api/rest/alert?select=id,severity&state=eq.ACTIVE&limit=2000')),
    space,
  });
}

/** 장비 1대 수집 → 요약(+ partial). conf: { kind: 'unity'|'powerstore', url, username, password|passwordEnv, caFile? } */
export async function collectStorage(conf, { deadlineMs = 60000, readFile } = {}) {
  const password = conf.password ?? (conf.passwordEnv ? process.env[conf.passwordEnv] : undefined);
  if (!conf.url || !conf.username || !password) throw new StError('url·username·password(또는 passwordEnv)가 필요합니다.');
  if (conf.kind !== 'unity' && conf.kind !== 'powerstore') throw new StError("kind 는 'unity' 또는 'powerstore' 입니다.");
  const c = new StClient({
    url: conf.url, username: conf.username, password, ca: conf.caFile ? readFile(conf.caFile) : undefined, timeoutMs: conf.timeoutMs,
    headers: conf.kind === 'unity' ? { 'X-EMC-REST-CLIENT': 'true' } : {},
  });
  const timer = setTimeout(() => c.abort(), deadlineMs);
  timer.unref?.();
  const partial = [];
  const soft = async (what, fn) => { try { return await fn(); } catch (e) { if (e.authFailed || c.aborted) throw e; partial.push(what); return null; } };
  try {
    const s = conf.kind === 'unity' ? await collectUnity(c, soft) : await collectPowerStore(c, soft, partial);
    // 아무것도 못 읽었으면 실패다(연결은 됐어도 '정상' 으로 보이지 않게).
    if (s.totalBytes === null && !s.model && !s.version) throw new StError(`응답에서 읽은 값이 없습니다(${partial.join(', ') || '형식 다름'})`);
    return { ...s, partial };
  } finally { clearTimeout(timer); }
}
