// 읽기 전용 API 키 — 외부 CMDB·보고 도구가 사람 계정 없이 현황을 가져가게 한다.
//   발급·폐기: central_admin 만. 키는 발급 응답에서 한 번만 보이고 DB 에는 SHA-256 해시만 둔다.
//   범위: 전 법인(중앙 조회자처럼) 또는 고른 법인들(그 법인 corp_viewer 처럼). 만료일 필수(1~365일).
//   허용: GET 이고 ALLOWED 경로만 — 사용자·감사 로그·설정·알림·백업·구성원 목록은 열지 않는다. 그 밖은 403.
//   키당 분당 RATE_PER_MIN 요청(넘으면 429). 마지막 사용 시각·주소는 1분에 한 번만 쓴다.
import crypto from 'node:crypto';
import express from 'express';
import { requireCentralAdmin } from '../auth/access.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, conflict, reqStr, intId } from '../validate.js';

export const KEY_PREFIX = 'dvck_';
export const RATE_PER_MIN = 120;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const ID = '\\d+';
const SEG = '[A-Za-z0-9_.:%-]{1,120}'; // VM 키(moref) 같은 한 경로 조각 — 문자 묶음 하나라 선형
export const ALLOWED = [
  '/overview', '/infra/summary', '/agents', '/search', '/hostmap', '/events', '/events/search', '/events/export\\.csv', '/incidents', '/slos', `/slos/${ID}`,
  '/corps', `/corps/${ID}`, `/corps/${ID}/datacenters`, `/corps/${ID}/devices`, `/corps/${ID}/devices/export\\.csv`,
  `/corps/${ID}/devices/${ID}`, `/corps/${ID}/devices/${ID}/metrics`, `/corps/${ID}/devices/${ID}/metrics\\.csv`, `/corps/${ID}/tags`,
  `/corps/${ID}/events`, `/corps/${ID}/incidents`, `/corps/${ID}/incidents/${ID}`, `/corps/${ID}/incidents/${ID}/metrics`, '/baselines', `/corps/${ID}/baselines`, '/vms', '/vms/changes', '/datastores/hot', '/clusters', '/capacity/summary', '/capacity/soon', '/capacity/maintenance', '/capacity/reclaim', '/capacity/rightsize', '/metrics/explore', '/group-monitors', '/group-monitors/alerts', '/compute/summary', '/compute/vcenters', '/compute/checks', `/compute/vcenters/${ID}`, `/compute/vcenters/${ID}/whatif`, `/compute/vcenters/${ID}/balance`, `/compute/vcenters/${ID}/cluster-trend`, `/compute/vcenters/${ID}/datastore-trend`, `/compute/vcenters/${ID}/vms/${SEG}`, '/compute/servers', `/compute/servers/${ID}`, '/services', '/services/slos', `/services/${ID}`, `/services/${ID}/history`, `/services/${ID}/trend`,
].map((p) => new RegExp(`^/api${p}/?$`));

const windows = new Map(); // keyId → { start, n }
function rateOk(id, t) {
  const w = windows.get(id);
  if (!w || t - w.start >= 60000) { windows.set(id, { start: t, n: 1 }); return true; }
  w.n += 1;
  return w.n <= RATE_PER_MIN;
}

function keyUser(k) {
  let corpIds = null;
  try { corpIds = k.corp_ids ? JSON.parse(k.corp_ids) : null; } catch { corpIds = []; }
  const base = { id: null, username: `api:${k.name}`, displayName: `API 키 ${k.name}`, otpEnabled: true, apiKey: { id: k.id, name: k.name } };
  // 전 법인 = 중앙 조회자처럼(읽기만), 고른 법인 = 그 법인 corp_viewer 처럼. 쓰기는 GET 제한으로도 막힌다.
  return corpIds === null ? { ...base, globalRole: 'central_viewer', memberships: [] }
    : { ...base, globalRole: 'none', memberships: corpIds.map((id) => ({ corpId: id, role: 'corp_viewer' })) };
}

/** 세션 미들웨어 뒤에 둔다 — Bearer dvck_… 를 키 사용자로 바꾼다. */
export function apiKeyMiddleware(db) {
  return (req, res, next) => {
    const h = req.headers.authorization;
    if (req.user || typeof h !== 'string' || !h.startsWith(`Bearer ${KEY_PREFIX}`)) return next();
    const token = h.slice(7).trim();
    const t = now();
    const k = token.length <= 200 ? db.prepare('SELECT * FROM api_keys WHERE token_hash = ?').get(sha(token)) : null;
    if (!k || k.revoked || k.expires_at <= t) return res.status(401).json({ error: 'api_key_invalid', message: 'API 키가 없거나 폐기·만료됐습니다.' });
    if (req.method !== 'GET' || !ALLOWED.some((re) => re.test(req.path))) {
      return res.status(403).json({ error: 'api_key_scope', message: 'API 키는 허용된 조회(GET) 경로만 쓸 수 있습니다.' });
    }
    if (!rateOk(k.id, t)) { res.setHeader('Retry-After', '60'); return res.status(429).json({ error: 'rate_limited', message: `API 키당 분당 ${RATE_PER_MIN}회까지입니다.` }); }
    if (!k.last_used_at || t - k.last_used_at > 60000) db.prepare('UPDATE api_keys SET last_used_at = ?, last_ip = ? WHERE id = ?').run(t, String(req.ip || '').slice(0, 64), k.id);
    req.user = keyUser(k);
    next();
  };
}

const keyOut = (k, names, t = now()) => {
  let corpIds = null;
  try { corpIds = k.corp_ids ? JSON.parse(k.corp_ids) : null; } catch { corpIds = []; }
  return { id: k.id, name: k.name, corps: corpIds === null ? null : corpIds.map((id) => names.get(id) || `#${id}`), corpIds,
    expiresAt: k.expires_at, expired: k.expires_at <= t, revoked: !!k.revoked, createdAt: k.created_at, createdBy: k.created_by_name || null,
    lastUsedAt: k.last_used_at, lastIp: k.last_ip || '' };
};

export function apiKeysRouter(db) {
  const r = express.Router();
  const names = () => new Map(db.prepare('SELECT id, code FROM corporations').all().map((c) => [c.id, c.code]));
  const SQL = 'SELECT k.*, u.username AS created_by_name FROM api_keys k LEFT JOIN users u ON u.id = k.created_by';
  r.get('/api-keys', requireCentralAdmin, (_req, res) => { const n = names(); res.json(db.prepare(`${SQL} ORDER BY k.revoked, k.id DESC`).all().map((k) => keyOut(k, n))); });
  r.post('/api-keys', requireCentralAdmin, wrap((req, res) => {
    const name = reqStr(req.body?.name, 64, 'name');
    const days = req.body?.days;
    if (!Number.isInteger(days) || days < 1 || days > 365) throw bad('만료는 1~365일입니다.');
    let corpIds = null;
    if (req.body?.corpIds !== null && req.body?.corpIds !== undefined) {
      if (!Array.isArray(req.body.corpIds) || !req.body.corpIds.length || req.body.corpIds.length > 100) throw bad('corpIds 는 법인 id 배열(1~100개) 또는 null(전 법인)입니다.');
      corpIds = [...new Set(req.body.corpIds.map((x) => intId(x, 'corpIds')))];
      const known = names();
      if (corpIds.some((id) => !known.has(id))) throw bad('없는 법인이 있습니다.');
    }
    if (db.prepare('SELECT 1 FROM api_keys WHERE name = ? AND revoked = 0').get(name)) throw conflict('같은 이름의 키가 있습니다.');
    const token = `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const t = now();
    const id = db.prepare('INSERT INTO api_keys (name, token_hash, corp_ids, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, sha(token), corpIds === null ? null : JSON.stringify(corpIds), t + days * 86400000, req.user.id, t).lastInsertRowid;
    audit(db, req.user, 'apikey.create', { target: name, detail: { corpIds, days } });
    res.status(201).json({ ...keyOut(db.prepare(`${SQL} WHERE k.id = ?`).get(id), names()), token });
  }));
  r.post('/api-keys/:id/revoke', requireCentralAdmin, wrap((req, res) => {
    const k = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(intId(req.params.id));
    if (!k) throw notFound('api_key');
    if (k.revoked) throw conflict('이미 폐기된 키입니다.');
    db.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ?').run(k.id);
    audit(db, req.user, 'apikey.revoke', { target: k.name });
    res.json({ ok: true });
  }));
  return r;
}
