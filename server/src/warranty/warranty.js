// 벤더 보증 자동 조회 — 기본 꺼짐. 중앙 관리자가 설정에서 켜야만 외부(벤더 API)로 나간다.
//   보내는 것: 장비 시리얼(서비스 태그)과 그 벤더 API 자격증명뿐. 장비 이름·주소·법인 정보는 보내지 않는다.
//   결과는 device_warranty 에 따로 둔다 — 법인이 직접 적은 warranty_until 이 있으면 그것이 우선이다(중앙이 법인 장비 행을 고치지 않는다).
//   지원 벤더(공개 문서 기준 — 실계정으로는 시험하지 못했다):
//     Dell   TechDirect Warranty API v5 asset-entitlements (OAuth2 client_credentials)
//     Lenovo Support API v2.5 warranty (ClientID 머리글)
//     Cisco  Serial Number to Information API v2 coverage summary (id.cisco.com OAuth2 client_credentials, 한 번에 75개)
//   인증 실패(401·403)는 그 벤더를 멈춘다 — 설정을 다시 저장할 때까지 재시도하지 않는다(계정 잠금·차단 방지).
import { seal, open, keyFor } from '../auth/secretBox.js';
import { now } from '../db.js';

export const VENDORS = {
  dell: {
    label: 'Dell', match: /\bdell\b|poweredge|emc/i, batch: 100, fields: ['clientId', 'clientSecret'],
    defaults: { tokenUrl: 'https://apigtwb2c.us.dell.com/auth/oauth/v2/token', apiUrl: 'https://apigtwb2c.us.dell.com/PROD/sbil/eapi/v5/asset-entitlements' },
  },
  lenovo: {
    label: 'Lenovo', match: /lenovo|\bibm\b|thinksystem/i, batch: 25, fields: ['clientId'],
    defaults: { apiUrl: 'https://supportapi.lenovo.com/v2.5/warranty' },
  },
  cisco: {
    label: 'Cisco', match: /cisco/i, batch: 75, fields: ['clientId', 'clientSecret'],
    defaults: { tokenUrl: 'https://id.cisco.com/oauth2/default/v1/token', apiUrl: 'https://apix.cisco.com/sn2info/v2/coverage/summary/serial_numbers' },
  },
};
export const VENDOR_KEYS = Object.keys(VENDORS);
const SECRET_FIELDS = ['clientId', 'clientSecret'];
export const DEFAULT_WARRANTY = Object.freeze({ enabled: false, intervalDays: 7 });
const TIMEOUT_MS = 20000;
const MAX_PER_RUN = 1000;
const ERROR_RETRY_MS = 24 * 3600 * 1000;
const SERIAL_RE = /^[A-Za-z0-9-]{3,40}$/;

const aad = (vendor, field) => `warranty:${vendor}:${field}`;

/** 저장된 설정(비밀은 암호문 그대로). 깨졌으면 꺼짐. */
function readRaw(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'warranty'").get();
  if (!row) return { ...DEFAULT_WARRANTY, vendors: {} };
  try {
    const v = JSON.parse(row.value);
    return { enabled: v.enabled === true, intervalDays: Number.isInteger(v.intervalDays) ? v.intervalDays : DEFAULT_WARRANTY.intervalDays, vendors: v.vendors && typeof v.vendors === 'object' ? v.vendors : {} };
  } catch {
    console.error('[warranty] 설정을 읽지 못해 꺼진 것으로 봅니다.');
    return { ...DEFAULT_WARRANTY, vendors: {} };
  }
}

/** 화면용 — 비밀은 '있음/없음' 만. */
export function warrantySettingsOut(db) {
  const raw = readRaw(db);
  const vendors = {};
  for (const k of VENDOR_KEYS) {
    const v = raw.vendors[k] || {};
    vendors[k] = {
      label: VENDORS[k].label, enabled: v.enabled === true, fields: VENDORS[k].fields,
      tokenUrl: VENDORS[k].defaults.tokenUrl ? (v.tokenUrl || VENDORS[k].defaults.tokenUrl) : null,
      apiUrl: v.apiUrl || VENDORS[k].defaults.apiUrl,
      defaults: VENDORS[k].defaults,
      has: Object.fromEntries(VENDORS[k].fields.map((f) => [f, !!v[`${f}Enc`]])),
      authFailed: v.authFailed || null,
      lastRun: v.lastRun || null,
    };
  }
  return { enabled: raw.enabled, intervalDays: raw.intervalDays, vendors };
}

const httpsUrl = (s, field) => {
  if (typeof s !== 'string' || s.length > 300) throw new Error(`${field} 가 올바르지 않습니다.`);
  let u; try { u = new URL(s); } catch { throw new Error(`${field} 가 URL 이 아닙니다.`); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error(`${field} 는 사용자 정보 없는 https 주소여야 합니다.`);
  return u.toString().replace(/\/$/, '');
};

/** 저장 — body 의 비밀이 빈 문자열/없음이면 기존 값을 둔다. clear: true 면 지운다. 반환: 감사 로그용 요약(비밀 없음). */
export function saveWarrantySettings(db, body) {
  const raw = readRaw(db);
  const out = { enabled: body.enabled === true, intervalDays: raw.intervalDays, vendors: { ...raw.vendors } };
  if (body.intervalDays !== undefined) {
    if (!Number.isInteger(body.intervalDays) || body.intervalDays < 1 || body.intervalDays > 90) throw new Error('조회 주기는 1~90일입니다.');
    out.intervalDays = body.intervalDays;
  }
  const summary = { enabled: out.enabled, intervalDays: out.intervalDays, vendors: {} };
  const key = keyFor(db);
  for (const k of VENDOR_KEYS) {
    const inp = body.vendors?.[k];
    const cur = { ...(raw.vendors[k] || {}) };
    if (inp && typeof inp === 'object') {
      cur.enabled = inp.enabled === true;
      if (inp.apiUrl !== undefined) cur.apiUrl = inp.apiUrl ? httpsUrl(inp.apiUrl, `${VENDORS[k].label} API 주소`) : '';
      if (VENDORS[k].defaults.tokenUrl && inp.tokenUrl !== undefined) cur.tokenUrl = inp.tokenUrl ? httpsUrl(inp.tokenUrl, `${VENDORS[k].label} 토큰 주소`) : '';
      for (const f of VENDORS[k].fields) {
        if (inp.clear === true) delete cur[`${f}Enc`];
        const val = inp[f];
        if (typeof val === 'string' && val.trim()) {
          if (val.length > 500) throw new Error(`${VENDORS[k].label} ${f} 가 너무 깁니다.`);
          cur[`${f}Enc`] = seal(key, Buffer.from(val.trim()), aad(k, f));
        }
      }
      delete cur.authFailed; // 설정을 다시 저장하면 멈춤을 푼다
    }
    out.vendors[k] = cur;
    summary.vendors[k] = { enabled: cur.enabled === true, apiUrl: cur.apiUrl || '', tokenUrl: cur.tokenUrl || '', credentials: VENDORS[k].fields.every((f) => !!cur[`${f}Enc`]) };
  }
  writeRaw(db, out);
  return summary;
}

function writeRaw(db, value, userId = null) {
  db.prepare(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('warranty', ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = COALESCE(excluded.updated_by, settings.updated_by)`)
    .run(JSON.stringify(value), now(), userId);
}

function patchVendor(db, k, patch) {
  const raw = readRaw(db);
  raw.vendors[k] = { ...(raw.vendors[k] || {}), ...patch };
  writeRaw(db, raw);
}

/** 장비 벤더 문자열 → 벤더 키(모르면 null). */
export function vendorOf(vendor, model = '') {
  const s = `${vendor || ''} ${model || ''}`;
  for (const k of VENDOR_KEYS) if (VENDORS[k].match.test(s)) return k;
  return null;
}

const ymd = (s) => {
  if (typeof s !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s.trim());
  return m && !Number.isNaN(Date.parse(m[1])) ? m[1] : null;
};
const maxBy = (list, f) => list.reduce((best, x) => { const d = f(x); return d && (!best || d.end > best.end) ? d : best; }, null);

/** 응답 해석 — 시리얼(대문자) → { end, level } | null(못 찾음). 아는 필드만 읽는다. */
export const PARSERS = {
  dell(body) {
    const out = new Map();
    for (const a of Array.isArray(body) ? body : []) {
      if (!a || typeof a.serviceTag !== 'string') continue;
      const best = maxBy(Array.isArray(a.entitlements) ? a.entitlements : [], (e) => (ymd(e?.endDate) ? { end: ymd(e.endDate), level: String(e.serviceLevelDescription || '').slice(0, 100) } : null));
      out.set(a.serviceTag.toUpperCase(), a.invalid === true ? null : best);
    }
    return out;
  },
  lenovo(body) {
    const out = new Map();
    for (const a of Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : []) {
      if (!a || typeof a.Serial !== 'string') continue;
      const best = maxBy(Array.isArray(a.Warranty) ? a.Warranty : [], (w) => (ymd(w?.End) ? { end: ymd(w.End), level: String(w.Name || w.Type || '').slice(0, 100) } : null));
      out.set(a.Serial.toUpperCase(), best);
    }
    return out;
  },
  cisco(body) {
    const out = new Map();
    for (const a of Array.isArray(body?.serial_numbers) ? body.serial_numbers : []) {
      if (!a || typeof a.sr_no !== 'string') continue;
      const cov = ymd(a.covered_product_line_end_date); const war = ymd(a.warranty_end_date);
      const best = cov && (!war || cov >= war) ? { end: cov, level: `서비스 계약${a.service_contract_number ? ` ${String(a.service_contract_number).slice(0, 40)}` : ''}` }
        : war ? { end: war, level: String(a.warranty_type || '기본 보증').slice(0, 100) } : null;
      out.set(a.sr_no.toUpperCase(), best);
    }
    return out;
  },
};

class AuthError extends Error {}

async function getJson(fetchImpl, url, init) {
  const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text().catch(() => '');
  if (res.status === 401 || res.status === 403) throw new AuthError(`인증 실패(HTTP ${res.status})`);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  try { return JSON.parse(text.slice(0, 5_000_000)); } catch { throw new Error('응답이 JSON 이 아닙니다'); }
}

async function token(fetchImpl, url, clientId, clientSecret) {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
  const j = await getJson(fetchImpl, url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  if (typeof j?.access_token !== 'string') throw new AuthError('토큰 응답에 access_token 이 없습니다');
  return j.access_token;
}

/** 한 벤더의 시리얼 묶음 조회 → Map. */
async function lookup(k, cfg, serials, fetchImpl, tokenCache) {
  const list = serials.join(',');
  if (k === 'lenovo') {
    const u = new URL(cfg.apiUrl); u.searchParams.set('Serial', list);
    return PARSERS.lenovo(await getJson(fetchImpl, u, { headers: { ClientID: cfg.clientId, accept: 'application/json' } }));
  }
  if (!tokenCache.has(k)) tokenCache.set(k, await token(fetchImpl, cfg.tokenUrl, cfg.clientId, cfg.clientSecret));
  const auth = { authorization: `Bearer ${tokenCache.get(k)}`, accept: 'application/json' };
  if (k === 'dell') {
    const u = new URL(cfg.apiUrl); u.searchParams.set('servicetags', list);
    return PARSERS.dell(await getJson(fetchImpl, u, { headers: auth }));
  }
  return PARSERS.cisco(await getJson(fetchImpl, `${cfg.apiUrl}/${serials.map(encodeURIComponent).join(',')}`, { headers: auth }));
}

/** 켜진 벤더의 자격증명을 푼다. 못 풀면(키가 바뀜) 그 벤더는 건너뛴다. */
function activeVendors(db, raw) {
  const key = keyFor(db);
  const out = {};
  for (const k of VENDOR_KEYS) {
    const v = raw.vendors[k];
    if (!v || v.enabled !== true || v.authFailed) continue;
    const cfg = { apiUrl: v.apiUrl || VENDORS[k].defaults.apiUrl, tokenUrl: v.tokenUrl || VENDORS[k].defaults.tokenUrl };
    let ok = true;
    for (const f of VENDORS[k].fields) {
      const b = v[`${f}Enc`] ? open(key, v[`${f}Enc`], aad(k, f)) : null;
      if (!b) { ok = false; break; }
      cfg[f] = b.toString();
    }
    if (ok) out[k] = cfg;
  }
  return out;
}

/** 조회 대상 — 시리얼이 있고 퇴역하지 않은 장비 중, 결과가 없거나 주기가 지났거나 오류 뒤 하루가 지난 것. */
export function dueDevices(db, intervalDays, at = now()) {
  const rows = db.prepare(`SELECT d.id, d.vendor, d.model, d.serial, w.checked_at, w.status, w.serial AS w_serial FROM devices d
    LEFT JOIN device_warranty w ON w.device_id = d.id WHERE d.serial != '' AND d.status != 'retired' ORDER BY COALESCE(w.checked_at, 0), d.id`).all();
  const out = [];
  for (const r of rows) {
    const k = vendorOf(r.vendor, r.model);
    const serial = r.serial.trim().toUpperCase();
    if (!k || !SERIAL_RE.test(serial)) continue;
    const fresh = r.checked_at && r.w_serial === serial && at - r.checked_at < (r.status === 'error' ? ERROR_RETRY_MS : intervalDays * 86400000);
    if (!fresh) out.push({ id: r.id, vendor: k, serial });
  }
  return out;
}

let running = false;
/** 한 번 돌린다. 꺼져 있으면 아무것도 보내지 않는다. 재진입하지 않는다. */
export async function runWarrantyLookups(db, { fetchImpl = fetch, at = now(), force = false } = {}) {
  const raw = readRaw(db);
  if (!raw.enabled) return { skipped: 'disabled' };
  if (running) return { skipped: 'running' };
  running = true;
  const result = { checked: 0, found: 0, notFound: 0, errors: 0, vendors: {} };
  try {
    const cfgs = activeVendors(db, raw);
    const due = dueDevices(db, force ? 0 : raw.intervalDays, at).filter((d) => cfgs[d.vendor]).slice(0, MAX_PER_RUN);
    const up = db.prepare(`INSERT INTO device_warranty (device_id, vendor, serial, end_date, service_level, status, error, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET vendor = excluded.vendor, serial = excluded.serial, end_date = excluded.end_date, service_level = excluded.service_level,
        status = excluded.status, error = excluded.error, checked_at = excluded.checked_at`);
    const tokenCache = new Map();
    for (const k of Object.keys(cfgs)) {
      const mine = due.filter((d) => d.vendor === k);
      const vr = { checked: 0, found: 0, notFound: 0, errors: 0, error: '' };
      result.vendors[k] = vr;
      for (let i = 0; i < mine.length; i += VENDORS[k].batch) {
        const part = mine.slice(i, i + VENDORS[k].batch);
        const serials = [...new Set(part.map((d) => d.serial))];
        let map = null; let err = '';
        try { map = await lookup(k, cfgs[k], serials, fetchImpl, tokenCache); } catch (e) {
          err = e?.name === 'TimeoutError' ? `${TIMEOUT_MS}ms 응답 없음` : String(e?.message || '오류').slice(0, 200);
          if (e instanceof AuthError) {
            patchVendor(db, k, { authFailed: { at, error: err } });
            vr.error = err; vr.errors += part.length; result.errors += part.length;
            break; // 인증 실패 — 이 벤더는 설정을 다시 저장할 때까지 멈춘다
          }
        }
        const t = now();
        db.exec('BEGIN');
        try {
          for (const d of part) {
            vr.checked += 1; result.checked += 1;
            if (!map) { up.run(d.id, k, d.serial, '', '', 'error', err, t); vr.errors += 1; result.errors += 1; vr.error = err; continue; }
            const hit = map.get(d.serial);
            if (hit) { up.run(d.id, k, d.serial, hit.end, hit.level, 'ok', '', t); vr.found += 1; result.found += 1; }
            else { up.run(d.id, k, d.serial, '', '', 'notfound', '', t); vr.notFound += 1; result.notFound += 1; }
          }
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
      }
      patchVendor(db, k, { lastRun: { at, checked: vr.checked, found: vr.found, notFound: vr.notFound, errors: vr.errors, error: vr.error } });
    }
  } finally { running = false; }
  return result;
}

/** 장비 한 대의 조회 결과(없으면 null). */
export function warrantyOf(db, deviceId) {
  const w = db.prepare('SELECT vendor, serial, end_date, service_level, status, error, checked_at FROM device_warranty WHERE device_id = ?').get(deviceId);
  return w ? { vendor: VENDORS[w.vendor]?.label || w.vendor, serial: w.serial, endDate: w.end_date || null, serviceLevel: w.service_level || '', status: w.status, error: w.error || '', checkedAt: w.checked_at } : null;
}

/** SQL 조각 — 법인이 적은 보증 만료일, 없으면 벤더 조회값(성공한 것만), 그것도 없으면 ''. a = devices 별칭. */
export const effectiveWarrantySql = (a) => `COALESCE(NULLIF(${a}.warranty_until, ''), (SELECT w.end_date FROM device_warranty w WHERE w.device_id = ${a}.id AND w.status = 'ok' AND w.serial = UPPER(TRIM(${a}.serial))), '')`;
