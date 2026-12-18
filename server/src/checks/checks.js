// 서비스 점검(HTTP) — 장비에 붙인 URL 점검. 법인 엣지가 돌리고(법인 네트워크 안 서비스도 점검), 판정은 중앙이 한다.
//
//   http_checks   : 점검 정의(장비 소속 — 장비를 관리하는 법인 소속 관리자·운영자만 쓰기). 장비당 20개 · 법인당 2,000개.
//   check_status  : 점검별 최신 결과(성공·실패, 응답 코드·시간, 실패 이유, 상태가 바뀐 시각 since)
//   check_hourly  : 점검별 1시간 묶음(성공·실패 횟수, 응답 시간 합·최댓값) — 30일 보관. 가용성(24시간)은 여기서 계산한다.
//
// 판정(judge): 오류(연결 실패·시간 초과·인증서) → 실패 · 응답 코드가 기대 범위 밖 → 실패 · 키워드가 있는데 본문에 없음 → 실패.
// 엣지가 이번 보고에 결과를 싣지 않은 점검은 판단하지 않는다(못 본 것은 성공도 실패도 아니다).
// 장비 이벤트 'check' : 그 장비의 점검 중 하나라도 실패면 열림(값 = 실패 수), 보고된 점검이 모두 성공이거나 점검이 없어지면 닫힘(events.js).
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { policiesForCorp } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { staleAfterMs } from '../edge/health.js';
import { numOrNull } from '../numOrNull.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { wrap, bad, notFound, forbidden, conflict, intId, optStr, reqStr, mapUnique } from '../validate.js';

export const MAX_PER_DEVICE = 20;
export const MAX_PER_CORP = 2000;
export const HOURLY_RETENTION_MS = 30 * 86400000;
const HOUR = 3600000;
const EXPECT_RE = /^\d{3}(-\d{3})?(,\d{3}(-\d{3})?){0,9}$/;

/** '200-399' · '200,301' · '200-299,404' → 응답 코드가 범위에 드는지. */
export function matchExpect(expect, status) {
  if (!Number.isInteger(status)) return false;
  return String(expect || '200-399').split(',').some((part) => {
    const [a, b] = part.split('-').map(Number);
    return b === undefined ? status === a : status >= a && status <= b;
  });
}

/** 정의 + 엣지 관측값 → { ok, reason } */
export function judge(check, r) {
  if (r.error) return { ok: false, reason: r.error };
  if (!matchExpect(check.expect_status, r.status)) return { ok: false, reason: r.status === null ? '응답 코드 없음' : `응답 코드 ${r.status}(기대 ${check.expect_status})` };
  if (check.keyword && r.keywordFound !== true) return { ok: false, reason: r.keywordFound === false ? `키워드 '${check.keyword.slice(0, 40)}' 없음` : '키워드 확인 못 함' };
  return { ok: true, reason: '' };
}

/** 입력 검증 — 생성(cur 없음)·수정(cur 있음). 알 수 없는 필드는 버린다. */
export function validateCheck(b, cur) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('본문은 객체여야 합니다.');
  const name = b.name === undefined && cur ? cur.name : reqStr(b.name, 64, 'name');
  const url = b.url === undefined && cur ? cur.url : reqStr(b.url, 500, 'url');
  let u;
  try { u = new URL(url); } catch { throw bad('url 형식이 올바르지 않습니다(예: https://app.example.local/health).'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad('url 은 http:// 또는 https:// 로 시작해야 합니다.');
  // 주소에 계정·비밀번호를 넣으면 평문으로 저장·전송된다 — 받지 않는다.
  if (u.username || u.password) throw bad('url 에 계정·비밀번호를 넣지 마세요.');
  const expect = b.expectStatus === undefined ? (cur ? cur.expect_status : '200-399') : optStr(b.expectStatus, 60, 'expectStatus').replace(/\s+/g, '') || '200-399';
  if (!EXPECT_RE.test(expect) || expect.split(/[,-]/).some((x) => Number(x) < 100 || Number(x) > 599)) throw bad('expectStatus 는 200 · 200-399 · 200,301 처럼 100~599 의 코드·범위입니다.');
  const keyword = b.keyword === undefined ? (cur ? cur.keyword : '') : optStr(b.keyword, 100, 'keyword');
  let timeoutMs = cur ? cur.timeout_ms : 10000;
  if (b.timeoutMs !== undefined) {
    if (typeof b.timeoutMs !== 'number' || !Number.isInteger(b.timeoutMs) || b.timeoutMs < 1000 || b.timeoutMs > 30000) throw bad('timeoutMs 는 1000~30000 정수입니다.');
    timeoutMs = b.timeoutMs;
  }
  const bool = (v, d, f) => { if (v === undefined) return d; if (typeof v !== 'boolean') throw bad(`${f} 는 true/false 입니다.`); return v ? 1 : 0; };
  return { name, url: u.href, expect, keyword, timeoutMs, tlsVerify: bool(b.tlsVerify, cur ? cur.tls_verify : 1, 'tlsVerify'), enabled: bool(b.enabled, cur ? cur.enabled : 1, 'enabled') };
}

/** 엣지에 내려줄 점검 목록(사용 중인 것, 폐기되지 않은 장비만). */
export function checksForEdge(db, corpId) {
  return db.prepare(`SELECT c.id, c.url, c.keyword, c.timeout_ms, c.tls_verify FROM http_checks c JOIN devices d ON d.id = c.device_id
    WHERE d.corp_id = ? AND d.status != 'retired' AND c.enabled = 1 ORDER BY c.id`).all(corpId)
    .map((c) => ({ id: c.id, url: c.url, keyword: c.keyword || '', timeoutMs: c.timeout_ms, tlsVerify: c.tls_verify === 1 }));
}

/** 엣지가 보낸 점검 결과 정제 — 이 법인의 사용 중인 점검 id 만, 중복은 첫 것만, 문자열 수치는 수로. */
export function sanitizeCheckResults(arr, checksById) {
  if (!Array.isArray(arr)) return [];
  const out = []; const seen = new Set();
  for (const r of arr.slice(0, MAX_PER_CORP)) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const id = numOrNull(r.id);
    const check = id === null ? null : checksById.get(id);
    if (!check || seen.has(id)) continue;
    seen.add(id);
    const st = numOrNull(r.status);
    const ms = numOrNull(r.ms);
    const res = {
      status: st !== null && Number.isInteger(st) && st >= 100 && st <= 599 ? st : null,
      ms: ms !== null && ms >= 0 && ms <= 600000 ? Math.round(ms) : null,
      error: typeof r.error === 'string' ? r.error.slice(0, 200) : '',
      keywordFound: typeof r.keywordFound === 'boolean' ? r.keywordFound : null,
    };
    out.push({ check, ...res, ...judge(check, res) });
  }
  return out;
}

/**
 * 결과 반영 — 호출 쪽 트랜잭션 안에서. 같은 관측 시각 재전송은 1시간 묶음에 두 번 세지 않는다.
 * @returns Map(deviceId → { total, failing:[{name, reason}] }) — 결과가 실린 장비만
 */
export function applyCheckResults(db, results, at) {
  const prev = new Map();
  if (results.length) {
    const ids = results.map((r) => r.check.id);
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      for (const p of db.prepare(`SELECT check_id, ok, since, observed_at FROM check_status WHERE check_id IN (${part.map(() => '?').join(',')})`).all(...part)) prev.set(p.check_id, p);
    }
  }
  const up = db.prepare(`INSERT INTO check_status (check_id, device_id, ok, status, ms, error, reason, observed_at, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (check_id) DO UPDATE SET device_id = excluded.device_id, ok = excluded.ok, status = excluded.status, ms = excluded.ms, error = excluded.error,
      reason = excluded.reason, observed_at = excluded.observed_at, since = excluded.since WHERE excluded.observed_at >= check_status.observed_at`);
  const hr = db.prepare(`INSERT INTO check_hourly (check_id, hour, ok_n, fail_n, ms_sum, ms_n, ms_max) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (check_id, hour) DO UPDATE SET ok_n = ok_n + excluded.ok_n, fail_n = fail_n + excluded.fail_n, ms_sum = ms_sum + excluded.ms_sum,
      ms_n = ms_n + excluded.ms_n, ms_max = MAX(COALESCE(ms_max, excluded.ms_max), COALESCE(excluded.ms_max, ms_max))`);
  const byDevice = new Map();
  const hour = Math.floor(at / HOUR) * HOUR;
  for (const r of results) {
    const p = prev.get(r.check.id);
    if (p && p.observed_at > at) continue; // 늦게 온 옛 보고
    const since = p && (p.ok === 1) === r.ok ? p.since : at;
    up.run(r.check.id, r.check.device_id, r.ok ? 1 : 0, r.status, r.ms, r.error, r.reason, at, since);
    if (!p || p.observed_at < at) hr.run(r.check.id, hour, r.ok ? 1 : 0, r.ok ? 0 : 1, r.ms ?? 0, r.ms === null ? 0 : 1, r.ms);
    if (!byDevice.has(r.check.device_id)) byDevice.set(r.check.device_id, { total: 0, failing: [] });
    const d = byDevice.get(r.check.device_id);
    d.total += 1;
    if (!r.ok) d.failing.push({ name: r.check.name, reason: r.reason });
  }
  return byDevice;
}

export function pruneCheckHourly(db, at = Date.now()) {
  return db.prepare('DELETE FROM check_hourly WHERE rowid IN (SELECT rowid FROM check_hourly WHERE hour < ? LIMIT 5000)').run(at - HOURLY_RETENTION_MS).changes;
}

const pct = (ok, n) => (n ? Math.round((ok / n) * 10000) / 100 : null);

/** 점검 행(+최신 결과·24시간 묶음) → 응답 */
function checkOut(c, st, agg, staleMs, at) {
  return {
    id: c.id, deviceId: c.device_id, name: c.name, url: c.url, expectStatus: c.expect_status, keyword: c.keyword, timeoutMs: c.timeout_ms,
    tlsVerify: c.tls_verify === 1, enabled: c.enabled === 1, updatedBy: c.updated_by, updatedAt: c.updated_at,
    result: st ? { ok: st.ok === 1, status: st.status, ms: st.ms, error: st.error, reason: st.reason, observedAt: st.observed_at, since: st.since, stale: at - st.observed_at > staleMs } : null,
    day: agg ? { runs: agg.ok_n + agg.fail_n, failures: agg.fail_n, availability: pct(agg.ok_n, agg.ok_n + agg.fail_n), avgMs: agg.ms_n ? Math.round(agg.ms_sum / agg.ms_n) : null, maxMs: agg.ms_max } : null,
  };
}

/** 점검 목록 + 결과. where = 'c.device_id = ?' 또는 법인 전체. */
export function listChecks(db, corpId, { deviceId = null, at = now() } = {}) {
  const staleMs = staleAfterMs(effectiveMonitoring(policiesForCorp(db, corpId)));
  const rows = db.prepare(`SELECT c.*, d.name AS device_name FROM http_checks c JOIN devices d ON d.id = c.device_id
    WHERE d.corp_id = ?${deviceId ? ' AND c.device_id = ?' : ''} ORDER BY d.name, c.name`).all(...(deviceId ? [corpId, deviceId] : [corpId]));
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const st = new Map(); const agg = new Map();
  const since = Math.floor((at - 24 * HOUR) / HOUR) * HOUR + HOUR; // 최근 24개 묶음(현재 시간 포함)
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500); const q = part.map(() => '?').join(',');
    for (const s of db.prepare(`SELECT * FROM check_status WHERE check_id IN (${q})`).all(...part)) st.set(s.check_id, s);
    for (const a of db.prepare(`SELECT check_id, SUM(ok_n) AS ok_n, SUM(fail_n) AS fail_n, SUM(ms_sum) AS ms_sum, SUM(ms_n) AS ms_n FROM check_hourly WHERE check_id IN (${q}) AND hour >= ? GROUP BY check_id`).all(...part, since)) agg.set(a.check_id, a);
    for (const a of db.prepare(`SELECT check_id, MAX(ms_max) AS ms_max FROM check_hourly WHERE check_id IN (${q}) AND hour >= ? GROUP BY check_id`).all(...part, since)) if (agg.has(a.check_id)) agg.get(a.check_id).ms_max = a.ms_max;
  }
  return rows.map((c) => ({ ...checkOut(c, st.get(c.id), agg.get(c.id), staleMs, at), deviceName: c.device_name }));
}

/** 점검 개수 요약 — 실패·성공은 최신 결과만, 결과 없음·오래됨은 따로(꺼진 점검은 세지 않음). 법인 화면·전 법인 요약이 같은 판정을 쓴다. */
export function countChecks(items) {
  const live = items.filter((x) => x.enabled && x.result && !x.result.stale);
  return { total: items.length, failing: live.filter((x) => !x.result.ok).length, ok: live.filter((x) => x.result.ok).length, unknown: items.filter((x) => x.enabled).length - live.length };
}

export function checksRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  const deviceOr404 = (corpId, raw) => {
    const d = db.prepare('SELECT id, name, status FROM devices WHERE id = ? AND corp_id = ?').get(intId(raw, 'deviceId'), corpId);
    if (!d) throw notFound('device');
    return d;
  };
  const checkOr404 = (corpId, raw) => {
    const c = db.prepare('SELECT c.*, d.name AS device_name FROM http_checks c JOIN devices d ON d.id = c.device_id WHERE c.id = ? AND d.corp_id = ?').get(intId(raw), corpId);
    if (!c) throw notFound('check');
    return c;
  };
  const mustManage = (u, corpId) => { if (!canManageDevices(u, corpId)) throw forbidden('서비스 점검은 그 법인 소속 관리자·운영자만 바꿀 수 있습니다.'); };

  /** 법인 전체 점검(실패 먼저). */
  r.get('/corps/:corpId/checks', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const items = listChecks(db, c.id);
    const rank = (x) => (!x.enabled ? 3 : !x.result ? 2 : x.result.stale ? 2 : x.result.ok ? 1 : 0);
    items.sort((a, b) => rank(a) - rank(b) || a.deviceName.localeCompare(b.deviceName) || a.name.localeCompare(b.name));
    res.json({ ...countChecks(items), items, canManage: canManageDevices(req.user, c.id) });
  }));

  r.get('/corps/:corpId/devices/:deviceId/checks', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = deviceOr404(c.id, req.params.deviceId);
    res.json({ items: listChecks(db, c.id, { deviceId: d.id }), canManage: canManageDevices(req.user, c.id), limit: MAX_PER_DEVICE });
  }));

  r.post('/corps/:corpId/devices/:deviceId/checks', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = deviceOr404(c.id, req.params.deviceId);
    mustManage(req.user, c.id);
    const v = validateCheck(req.body);
    const id = tx(db, () => {
      if (db.prepare('SELECT COUNT(*) AS n FROM http_checks WHERE device_id = ?').get(d.id).n >= MAX_PER_DEVICE) throw conflict(`장비당 점검은 ${MAX_PER_DEVICE}개까지입니다.`);
      if (db.prepare('SELECT COUNT(*) AS n FROM http_checks c JOIN devices d ON d.id = c.device_id WHERE d.corp_id = ?').get(c.id).n >= MAX_PER_CORP) throw conflict(`법인당 점검은 ${MAX_PER_CORP}개까지입니다.`);
      try {
        return Number(db.prepare(`INSERT INTO http_checks (device_id, name, url, expect_status, keyword, timeout_ms, tls_verify, enabled, updated_by, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(d.id, v.name, v.url, v.expect, v.keyword, v.timeoutMs, v.tlsVerify, v.enabled, req.user.username, now()).lastInsertRowid);
      } catch (e) { return mapUnique(e, '이 장비에 같은 이름의 점검이 있습니다.'); }
    });
    audit(db, req.user, 'check.create', { corpId: c.id, target: d.name, detail: { id, name: v.name, url: v.url } });
    res.status(201).json(listChecks(db, c.id, { deviceId: d.id }).find((x) => x.id === id));
  }));

  r.put('/corps/:corpId/checks/:id', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const cur = checkOr404(c.id, req.params.id);
    mustManage(req.user, c.id);
    const v = validateCheck(req.body, cur);
    try {
      tx(db, () => {
        db.prepare(`UPDATE http_checks SET name = ?, url = ?, expect_status = ?, keyword = ?, timeout_ms = ?, tls_verify = ?, enabled = ?, updated_by = ?, updated_at = ? WHERE id = ?`)
          .run(v.name, v.url, v.expect, v.keyword, v.timeoutMs, v.tlsVerify, v.enabled, req.user.username, now(), cur.id);
        // 대상이나 판정 기준이 바뀌면 이전 결과는 다른 점검의 결과다 — 지운다(다음 보고에서 다시 채운다).
        if (v.url !== cur.url || v.expect !== cur.expect_status || v.keyword !== cur.keyword || !v.enabled) db.prepare('DELETE FROM check_status WHERE check_id = ?').run(cur.id);
        if (v.url !== cur.url) db.prepare('DELETE FROM check_hourly WHERE check_id = ?').run(cur.id);
      });
    } catch (e) { mapUnique(e, '이 장비에 같은 이름의 점검이 있습니다.'); }
    audit(db, req.user, 'check.update', { corpId: c.id, target: cur.device_name, detail: { id: cur.id, name: v.name, url: v.url, enabled: !!v.enabled } });
    res.json(listChecks(db, c.id, { deviceId: cur.device_id }).find((x) => x.id === cur.id));
  }));

  r.delete('/corps/:corpId/checks/:id', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const cur = checkOr404(c.id, req.params.id);
    mustManage(req.user, c.id);
    db.prepare('DELETE FROM http_checks WHERE id = ?').run(cur.id);
    audit(db, req.user, 'check.delete', { corpId: c.id, target: cur.device_name, detail: { id: cur.id, name: cur.name } });
    res.status(204).end();
  }));

  return r;
}
