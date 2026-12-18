// vCenter 어플라이언스 상태 — vSphere Automation REST API(vCenter 7.0U2 이상의 /api). 읽기(GET)와 세션 만들기·지우기만 한다.
//   POST   /api/session                                  — Basic 인증 → 세션 토큰(JSON 문자열), 이후 헤더 vmware-api-session-id
//   GET    /api/appliance/health/{system,storage,mem,load,swap,database-storage,applmgmt,software-packages}
//          → 'green'(정상)·'yellow'(경고)·'orange'(성능 저하)·'red'(심각)·'gray'(모름)
//   GET    /api/appliance/recovery/backup/schedules      — { 일정 id: { enable, … } } (예약된 파일 백업)
//   GET    /api/appliance/recovery/backup/job/details    — { 작업 id: { status(PENDING·RUNNING·BLOCKED·SUCCEEDED·FAILED), type(SCHEDULED·MANUAL), start_time, end_time, … } }
//   DELETE /api/session
// 권한: 읽기 전용 계정으로 어느 항목이 읽히는지는 버전·SSO 그룹에 따라 다를 수 있다(실제 vCenter 로 미검증) — 401·403 인 항목은 '권한 없음'(denied)으로 두고 값은 null.
// 세션 로그인이 401 이면(같은 계정으로 SOAP 은 됐어도) 24시간 다시 시도하지 않는다(계정 잠금 방지). 404 면 /api 가 없는 판(7.0U2 이전) — 6시간 뒤 다시 본다.
// 상태는 자주 바뀌지 않아 10분 캐시 — 수집 주기마다 부르지 않는다. TLS 검증은 SOAP 과 같다(끄는 옵션 없음). 리다이렉트는 따라가지 않는다.
import http from 'node:http';
import https from 'node:https';

export const APPLIANCE_REFRESH_MS = 10 * 60000;
const RETRY_ERROR_MS = 30 * 60000;
const RETRY_OLD_MS = 6 * 3600000;
const RETRY_AUTH_MS = 24 * 3600000;
const MAX_BODY = 1024 * 1024;
const MAX_JOBS = 2000;
export const HEALTH_PATHS = {
  system: 'system', storage: 'storage', mem: 'mem', load: 'load', swap: 'swap', databaseStorage: 'database-storage', applmgmt: 'applmgmt', softwarePackages: 'software-packages',
};
const HEALTH = new Set(['green', 'yellow', 'orange', 'red', 'gray']);
const JOB_STATUS = new Set(['PENDING', 'RUNNING', 'BLOCKED', 'SUCCEEDED', 'FAILED']);
const JOB_TYPE = new Set(['SCHEDULED', 'MANUAL']);

const cache = new Map(); // url → { at, ttl, data }
export const _resetApplianceCache = () => cache.clear();

class RestError extends Error {
  constructor(message, status = null) { super(message); this.status = status; }
}

/** 한 vCenter 의 REST 호출 — 진행 중인 요청을 abort() 로 끊을 수 있다(수집 시한). */
export class ApplianceClient {
  constructor({ url, username, password, ca, timeoutMs = 30000 }) {
    this.base = new URL(url);
    this.auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    this.ca = ca;
    this.timeoutMs = timeoutMs;
    this.session = null;
    this.aborted = false;
    this.live = new Set();
  }

  abort() {
    this.aborted = true;
    for (const r of this.live) r.destroy(new RestError('수집 시한 초과로 중단'));
  }

  request(method, path, { auth = false } = {}) {
    if (this.aborted) return Promise.reject(new RestError('수집 시한 초과로 중단'));
    const u = new URL(path, this.base);
    const isHttps = u.protocol === 'https:';
    return new Promise((resolve, reject) => {
      const req = (isHttps ? https : http).request(u, {
        method,
        headers: { accept: 'application/json', ...(auth ? { authorization: this.auth } : {}), ...(this.session ? { 'vmware-api-session-id': this.session } : {}) },
        ...(isHttps ? { ca: this.ca, rejectUnauthorized: true } : {}),
        timeout: this.timeoutMs,
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); reject(new RestError(`리다이렉트(HTTP ${res.statusCode})`, res.statusCode)); return; }
        const chunks = []; let size = 0;
        res.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(new RestError('응답이 너무 큽니다')); return; } chunks.push(c); });
        res.on('end', () => {
          if (res.statusCode >= 400) { reject(new RestError(`HTTP ${res.statusCode}`, res.statusCode)); return; }
          const text = Buffer.concat(chunks).toString('utf8');
          if (!text) { resolve(null); return; }
          try { resolve(JSON.parse(text)); } catch { reject(new RestError('JSON 이 아닌 응답')); }
        });
        res.on('error', reject);
      });
      this.live.add(req);
      req.on('close', () => this.live.delete(req));
      req.on('timeout', () => req.destroy(new RestError(`응답 없음(${this.timeoutMs}ms)`)));
      req.on('error', (e) => reject(e instanceof RestError ? e : new RestError(`연결 실패 — ${e.code || e.message}`)));
      req.end();
    });
  }

  async login() {
    const tok = await this.request('POST', '/api/session', { auth: true });
    if (typeof tok !== 'string' || !/^[\w.:-]{8,256}$/.test(tok)) throw new RestError('세션 토큰 형식이 다릅니다');
    this.session = tok;
  }

  async logout() {
    if (!this.session || this.aborted) return;
    try { await this.request('DELETE', '/api/session'); } catch { /* best effort */ }
    this.session = null;
  }
}

const isoMs = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** 백업 작업 상세(객체 지도) → { last: { status, type, startAt, endAt } | null, lastSuccessAt } — 시각이 가장 늦은 작업이 마지막. */
export function backupJobsOf(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return { last: null, lastSuccessAt: null };
  let last = null; let lastSuccessAt = null; let n = 0;
  for (const j of Object.values(details)) {
    if (++n > MAX_JOBS) break;
    if (!j || typeof j !== 'object') continue;
    const status = JOB_STATUS.has(j.status) ? j.status : null;
    const startAt = isoMs(j.start_time); const endAt = isoMs(j.end_time);
    const t = endAt ?? startAt;
    if (status === 'SUCCEEDED' && endAt !== null && (lastSuccessAt === null || endAt > lastSuccessAt)) lastSuccessAt = endAt;
    if (t !== null && (!last || t > (last.endAt ?? last.startAt))) last = { status, type: JOB_TYPE.has(j.type) ? j.type : null, startAt, endAt };
  }
  return { last, lastSuccessAt };
}

/** 백업 일정 지도 → 켜진 일정 수(enable 이 false 인 것은 뺌). 형식이 다르면 null. */
export function backupSchedulesOf(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  return Object.values(s).filter((x) => x && typeof x === 'object' && x.enable !== false).length;
}

/**
 * 어플라이언스 상태 읽기 — 10분 캐시. → { readAt, health:{…}, backup:{ schedules, last, lastSuccessAt }, denied:[…], error } | null(끔)
 * 오류도 캐시한다(인증 실패 24시간·/api 없음 6시간·그 밖 30분) — 같은 오류로 매 주기 다시 부르지 않게.
 */
export async function readAppliance(client, url, now = Date.now()) {
  const hit = cache.get(url);
  if (hit && now - hit.at < hit.ttl) return hit.data;
  const put = (data, ttl) => { cache.set(url, { at: now, ttl, data }); return data; };
  try {
    await client.login();
  } catch (e) {
    if (client.aborted) throw e;
    if (e.status === 401) return put({ readAt: now, health: null, backup: null, denied: [], error: '세션 로그인 거부(401) — 24시간 뒤 다시 시도' }, RETRY_AUTH_MS);
    if (e.status === 404) return put({ readAt: now, health: null, backup: null, denied: [], error: '/api 없음(vCenter 7.0U2 이전)' }, RETRY_OLD_MS);
    return put({ readAt: now, health: null, backup: null, denied: [], error: String(e.message).slice(0, 120) }, RETRY_ERROR_MS);
  }
  try {
    const denied = [];
    const get = async (key, path) => {
      try { return await client.request('GET', path); } catch (e) {
        if (client.aborted) throw e;
        if (e.status === 401 || e.status === 403) denied.push(key);
        return undefined;
      }
    };
    const keys = Object.keys(HEALTH_PATHS);
    const [vals, schedules, jobs] = await Promise.all([
      Promise.all(keys.map((k) => get(k, `/api/appliance/health/${HEALTH_PATHS[k]}`))),
      get('backupSchedules', '/api/appliance/recovery/backup/schedules'),
      get('backupJobs', '/api/appliance/recovery/backup/job/details'),
    ]);
    const health = Object.fromEntries(keys.map((k, i) => [k, HEALTH.has(vals[i]) ? vals[i] : null]));
    const sched = schedules === undefined ? null : backupSchedulesOf(schedules);
    const backup = jobs === undefined && sched === null ? null : { schedules: sched, ...(jobs === undefined ? { last: null, lastSuccessAt: null } : backupJobsOf(jobs)) };
    return put({ readAt: now, health, backup, denied, error: null }, APPLIANCE_REFRESH_MS);
  } finally {
    await client.logout();
  }
}
