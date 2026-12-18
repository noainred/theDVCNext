// 버전 기준선 — 중앙 관리자가 '이 종류·모델 장비의 ESXi 빌드·BIOS·BMC 펌웨어는 이 값 이상' 을 정하고,
// 엣지가 읽어 온 구성(device_config)과 비교해 기준 미달 장비를 법인별로 보여 준다(보안 패치·벤더 권고 펌웨어 확인용).
//
//   비교: 숫자 묶음은 수로, 글자 묶음은 그대로 비교한다('7.0.3' < '7.0.10', 'U46 v2.90' < 'U46 v2.92', 앞의 단독 v 는 뗀다).
//   같은 자리에 숫자와 글자가 오거나 글자 묶음이 다르면(다른 계열 펌웨어) '비교 불가' 로 따로 센다 — 못 읽은 값처럼 미달로도 정상으로도 세지 않는다.
//   값이 없는 장비(아직 수집 전·수집 대상 아님)도 '값 없음' 으로 따로 센다.
//   범위: 장비 종류 · 제조사/모델(부분 일치, 대소문자 무시) · 태그 범위. 제조사·모델을 정했는데 장비의 값을 모르면 범위 밖으로 본다.
//   이벤트·알림은 만들지 않는다(펌웨어는 계획 작업이라 화면 목록으로 충분 — 정책 위반처럼 법인 화면에서 본다).
import express from 'express';
import { requireAuth, requireCentralAdmin, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, reqStr, optStr, oneOf, intId, mapUnique } from '../validate.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { CONFIG_FIELDS } from '../inventory/inventory.js';

// 버전 분포 항목 + vCenter 빌드(패치 수준은 빌드 번호로 갈린다)
export const BASELINE_FIELDS = Object.freeze(['esxiVersion', 'esxiBuild', 'vcVersion', 'vcBuild', 'storageVersion', 'netVersion', 'bios', 'bmcFirmware']);
export const MAX_BASELINES = 200;
const MAX_TOKENS = 16;

/** 버전 문자열 → 묶음 목록(숫자는 수, 글자는 소문자). 숫자가 하나도 없으면 null. */
export function versionTokens(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).slice(0, 64);
  const toks = [];
  const re = /(\d+)|([A-Za-z]+)/g;
  let m;
  while ((m = re.exec(s)) && toks.length < MAX_TOKENS) toks.push(m[1] !== undefined ? { n: m[1].replace(/^0+(?=\d)/, '') } : { a: m[2].toLowerCase() });
  if (toks.length > 1 && toks[0].a === 'v' && toks[1].n !== undefined) toks.shift();
  return toks.some((t) => t.n !== undefined) ? toks : null;
}

const cmpNum = (x, y) => (x.length !== y.length ? Math.sign(x.length - y.length) : x === y ? 0 : x < y ? -1 : 1);

/** a 와 b 비교 → -1 · 0 · 1, 비교할 수 없으면 null. 한쪽이 다른 쪽의 앞부분이면 긴 쪽이 크다('7.0' < '7.0.1'). */
export function compareVersion(a, b) {
  const x = versionTokens(a); const y = versionTokens(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const p = x[i]; const q = y[i];
    if (p.n !== undefined && q.n !== undefined) { const c = cmpNum(p.n, q.n); if (c) return c; continue; }
    if (p.a !== undefined && q.a !== undefined) { if (p.a !== q.a) return null; continue; }
    return null;
  }
  return Math.sign(x.length - y.length);
}

const lc = (v) => String(v || '').toLowerCase();

/** 장비가 기준선 범위에 드는가 — row: { type, tags[], data } */
export function inScope(b, row) {
  if (b.deviceType && row.type !== b.deviceType) return false;
  if (b.vendor && !lc(row.data?.vendor).includes(lc(b.vendor))) return false;
  if (b.model && !lc(row.data?.model).includes(lc(b.model))) return false;
  if (b.terms && !matchTags(row.tags || [], b.terms)) return false;
  return true;
}

/** 기준선 하나 × 장비 목록 → { inScope, ok, below[], unknown[] } (below·unknown 은 이름순 최대 limit 개 + 수). */
export function evaluateBaseline(b, rows, limit = 200) {
  const below = []; const unknown = []; let ok = 0; let total = 0;
  for (const r of rows) {
    if (!inScope(b, r)) continue;
    total += 1;
    const value = r.data?.[b.field] ?? null;
    const c = value === null ? null : compareVersion(value, b.minimum);
    if (c === null) unknown.push({ deviceId: r.deviceId, name: r.name, value, reason: value === null ? '값 없음' : '비교 불가' });
    else if (c < 0) below.push({ deviceId: r.deviceId, name: r.name, value });
    else ok += 1;
  }
  const byName = (p, q) => p.name.localeCompare(q.name);
  return { inScope: total, ok, belowCount: below.length, unknownCount: unknown.length, below: below.sort(byName).slice(0, limit), unknown: unknown.sort(byName).slice(0, limit) };
}

const out = (r) => ({
  id: r.id, name: r.name, field: r.field, fieldLabel: CONFIG_FIELDS[r.field] || r.field, minimum: r.minimum, deviceType: r.device_type || null,
  vendor: r.vendor, model: r.model, tagFilter: r.tag_filter, note: r.note, enabled: !!r.enabled, updatedAt: r.updated_at,
});
const forEval = (b) => ({ ...b, terms: b.tagFilter ? parseTagFilter(b.tagFilter).terms || [] : null });

function input(body, cur) {
  const b = body || {};
  const pick = (k, fn) => (b[k] === undefined && cur ? cur[k] : fn(b[k]));
  const name = pick('name', (v) => reqStr(v, 100, 'name'));
  const field = pick('field', (v) => oneOf(v, BASELINE_FIELDS, 'field'));
  const minimum = pick('minimum', (v) => reqStr(v, 64, 'minimum'));
  if (!versionTokens(minimum)) throw bad('기준 값(minimum)에 숫자가 있어야 합니다. 예: 8.0.3, 24022510, 2.19.1');
  const deviceType = pick('deviceType', (v) => (v === null || v === '' || v === undefined ? null : oneOf(v, DEVICE_TYPES, 'deviceType')));
  const vendor = pick('vendor', (v) => optStr(v ?? '', 64, 'vendor'));
  const model = pick('model', (v) => optStr(v ?? '', 64, 'model'));
  const tagFilter = pick('tagFilter', (v) => {
    const t = optStr(v ?? '', 200, 'tagFilter').replace(/\s+/g, ' ');
    if (t) { const tf = parseTagFilter(t); if (tf.error) throw bad(`태그 범위: ${tf.error}`); }
    return t;
  });
  const note = pick('note', (v) => optStr(v ?? '', 300, 'note'));
  const enabled = b.enabled === undefined ? (cur ? cur.enabled : true) : b.enabled === true;
  return { name, field, minimum, deviceType, vendor, model, tagFilter, note, enabled };
}

/** 법인 장비(퇴역 제외) + 구성 — 구성이 없는 장비도 넣는다(값 없음으로 센다). */
export function corpRows(db, corpId) {
  return db.prepare(`SELECT d.id, d.name, d.type, d.tags, d.datacenter_id, g.data FROM devices d LEFT JOIN device_config g ON g.device_id = d.id
    WHERE d.corp_id = ? AND d.status != 'retired'`).all(corpId).map((x) => {
    let data = {};
    try { data = x.data ? JSON.parse(x.data) : {}; } catch { data = {}; }
    return { deviceId: x.id, name: x.name, type: x.type, datacenterId: x.datacenter_id, tags: colToTags(x.tags), data };
  });
}

/** 장비 상세용 — 이 장비가 범위에 드는 기준선마다 { status: ok·below·unknown, value }. 기준선이 없으면 장비를 읽지 않는다. */
export function deviceBaselines(db, deviceId) {
  const bs = db.prepare('SELECT * FROM version_baselines WHERE enabled = 1 ORDER BY name').all().map(out);
  if (!bs.length) return [];
  const x = db.prepare('SELECT d.id, d.name, d.type, d.tags, g.data FROM devices d LEFT JOIN device_config g ON g.device_id = d.id WHERE d.id = ?').get(deviceId);
  if (!x) return [];
  let data = {};
  try { data = x.data ? JSON.parse(x.data) : {}; } catch { data = {}; }
  const row = { deviceId: x.id, name: x.name, type: x.type, tags: colToTags(x.tags), data };
  return bs.map(forEval).filter((b) => inScope(b, row)).map((b) => {
    const e = evaluateBaseline(b, [row]);
    const status = e.belowCount ? 'below' : e.unknownCount ? 'unknown' : 'ok';
    return { id: b.id, name: b.name, field: b.field, fieldLabel: b.fieldLabel, minimum: b.minimum, note: b.note, value: data[b.field] ?? null, status, reason: e.unknown[0]?.reason || null };
  });
}

/** 질문 칸용 — 볼 수 있는 법인들의 기준 미달 장비(한 장비가 여러 기준에 미달이면 줄마다). */
export function belowRows(db, corps, match = () => true) {
  const bs = db.prepare('SELECT * FROM version_baselines WHERE enabled = 1 ORDER BY name').all().map(out).map(forEval);
  if (!bs.length) return [];
  const rows = [];
  for (const c of corps) {
    const devs = corpRows(db, c.id).filter(match);
    for (const b of bs) {
      for (const x of evaluateBaseline(b, devs, 5000).below) {
        rows.push({ corpId: c.id, corpCode: c.code, deviceId: x.deviceId, deviceName: x.name, value: x.value, baselineId: b.id, baselineName: b.name, fieldLabel: b.fieldLabel, minimum: b.minimum });
      }
    }
  }
  return rows;
}

export function baselinesRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  const list = (enabledOnly = false) => db.prepare(`SELECT * FROM version_baselines${enabledOnly ? ' WHERE enabled = 1' : ''} ORDER BY name`).all().map(out);
  const get = (id) => { const row = db.prepare('SELECT * FROM version_baselines WHERE id = ?').get(intId(id)); if (!row) throw notFound('baseline'); return out(row); };

  // 기준선은 전사 표준이라 누구나 읽는다(법인 사용자도 자기 법인 미달을 보려면 기준을 알아야 한다).
  r.get('/baselines', (_req, res) => res.json({ fields: BASELINE_FIELDS.map((f) => ({ field: f, label: CONFIG_FIELDS[f] })), items: list() }));

  r.post('/baselines', requireCentralAdmin, wrap((req, res) => {
    if (db.prepare('SELECT COUNT(*) n FROM version_baselines').get().n >= MAX_BASELINES) throw bad(`기준선은 ${MAX_BASELINES}개까지입니다.`);
    const v = input(req.body);
    const t = now();
    let id;
    try {
      id = Number(db.prepare(`INSERT INTO version_baselines (name, field, minimum, device_type, vendor, model, tag_filter, note, enabled, created_at, updated_at, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(v.name, v.field, v.minimum, v.deviceType || '', v.vendor, v.model, v.tagFilter, v.note, v.enabled ? 1 : 0, t, t, req.user.id).lastInsertRowid);
    } catch (e) { throw mapUnique(e, '같은 이름의 기준선이 있습니다.'); }
    audit(db, req.user, 'baseline.create', { target: v.name, detail: { field: v.field, minimum: v.minimum } });
    res.status(201).json(get(id));
  }));

  r.put('/baselines/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = get(req.params.id);
    const v = input(req.body, cur);
    try {
      db.prepare(`UPDATE version_baselines SET name = ?, field = ?, minimum = ?, device_type = ?, vendor = ?, model = ?, tag_filter = ?, note = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE id = ?`)
        .run(v.name, v.field, v.minimum, v.deviceType || '', v.vendor, v.model, v.tagFilter, v.note, v.enabled ? 1 : 0, now(), req.user.id, cur.id);
    } catch (e) { throw mapUnique(e, '같은 이름의 기준선이 있습니다.'); }
    audit(db, req.user, 'baseline.update', { target: v.name, detail: { field: v.field, minimum: v.minimum, enabled: v.enabled } });
    res.json(get(cur.id));
  }));

  r.delete('/baselines/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = get(req.params.id);
    db.prepare('DELETE FROM version_baselines WHERE id = ?').run(cur.id);
    audit(db, req.user, 'baseline.delete', { target: cur.name });
    res.json({ ok: true });
  }));

  /** 법인 × 기준선 미달 수 — 조회 범위 법인만(중앙은 전부, 법인 사용자는 소속 법인). */
  r.get('/baselines/summary', wrap((req, res) => {
    const bs = list(true).map(forEval);
    if (!bs.length) return res.json({ baselines: [], corps: [] }); // 기준선이 없으면 장비를 읽지 않는다(현황 화면이 매번 부른다)
    const ids = readableCorpIds(req.user);
    const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
    const rowsOut = corps.map((c) => {
      const rows = corpRows(db, c.id);
      return { corpId: c.id, corpCode: c.code, corpName: c.name, items: bs.map((b) => { const e = evaluateBaseline(b, rows, 0); return { id: b.id, inScope: e.inScope, below: e.belowCount, unknown: e.unknownCount }; }) };
    });
    res.json({ baselines: bs.map(({ terms, ...b }) => b), corps: rowsOut });
  }));

  /** 법인 하나의 준수 현황 — 조회 범위 법인만(밖이면 404). */
  r.get('/corps/:corpId/baselines', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const rows = corpRows(db, c.id);
    res.json(list(true).map((b) => ({ ...b, ...evaluateBaseline(forEval(b), rows) })));
  }));
  return r;
}
