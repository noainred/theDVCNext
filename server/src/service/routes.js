// 서비스 API — 컴퓨팅 › 서비스.
//   GET    /api/services?corpId=     목록(나쁜 순) + 서비스 미지정 VM 묶음 후보 + 쓸 수 있는 법인
//   GET    /api/services/:id         상세(역할 · 실행 위치 · 저장소 · 살펴볼 것 · 직접 지정 · 몰림 풀기 제안 spread · 점검 시간 maintenance · 최근 7일 VM 변경 changes · 자원 사용 usage — service/usage.js)
//          점검 시간을 정하고 취소하는 것은 점검 시간 API(/api/corps/:corpId/downtimes, 태그 범위 service:<key>)를 그대로 쓴다 — service/maint.js
//   GET    /api/services/:id/history?days=1|7|30  상태 기록(구간 · 상태별 시간 · 바뀐 때)
//   GET    /api/services/:id/trend?days=30|90|365  크기 추이(VM 수·켜진 vCPU·메모리·장비·호스트, KST 일별)
//   GET    /api/services/names?corpId=  그 법인 서비스 이름만(쓰는 서비스 고르기용)
//   GET    /api/services/slos?corpId=   가용성 목표를 정한 서비스만 — SLO 결과(SLO 화면용, 구성원 판정 없이 가볍게)
//   POST   /api/services/preview     저장 전 미리보기 { corpId, id?, key?, vmPatterns } — 조회 권한만 있으면 된다(저장하지 않음)
//   POST   /api/services · PATCH/DELETE /api/services/:id
//   쓰기는 그 법인 관리자·운영자(canManageDevices — 장비 쓰기와 같은 범위, 중앙 역할만으로는 쓰기 없음). 볼 수 없는 법인 것은 404, 보기만 되면 403.
import express from 'express';
import { serviceUsage } from './usage.js';
import { requireAuth, canReadCorp, canManageDevices } from '../auth/access.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { wrap, bad, notFound, forbidden, conflict, reqStr, optStr, intId, mapUnique } from '../validate.js';
import { readCorpOr404 } from '../routes/corps.js';
import { scopeCorps } from '../compute/routes.js';
import {
  buildServices, summarize, byBadness, suggestGroups, previewPatterns, cleanPattern, parsePatterns,
  TIERS, KEY_RE, MAX_PATTERNS, MAX_PINS, MAX_DEPS, MAX_SERVICES_PER_CORP, vmServiceMatcher,
} from './services.js';
import { serviceChanges } from '../vms/changes.js';
import { stripsFor, maintStripsFor, serviceHistory, ALERT_LEVELS } from './history.js';
import { serviceMaintMap, serviceDowntimes, renameServiceDowntimes } from './maint.js';
import { serviceSlos, sloTargetOf, sloDaysInput } from './slo.js';
import { spreadPlans } from './spread.js';
import { serviceTrend, TREND_DAYS } from './trend.js';
import { serviceHeadroom } from '../capacity/headroom.js';

/** 이름 → 키 후보(영문 소문자·숫자·_ . -). 한글뿐이면 빈 문자열. 정규식 반복 없이 한 글자씩. */
export function slugOf(name) {
  let out = '';
  for (const ch of String(name || '').toLowerCase()) {
    if (/[a-z0-9_.]/.test(ch)) out += ch;
    else if (out && !out.endsWith('-')) out += '-';
    if (out.length >= 40) break;
  }
  while (out.endsWith('-') || out.endsWith('.') || out.endsWith('_')) out = out.slice(0, -1);
  return KEY_RE.test(out) ? out : '';
}

function patternsOf(v) {
  if (!Array.isArray(v)) throw bad('vmPatterns 는 배열이어야 합니다.');
  if (v.length > MAX_PATTERNS) throw bad(`VM 이름 패턴은 ${MAX_PATTERNS}개까지입니다.`);
  const out = [];
  for (const p of v) {
    if (typeof p === 'string' && !p.trim()) continue;
    const c = cleanPattern(p);
    if (!c) throw bad(`VM 이름 패턴 '${String(p).slice(0, 40)}' 이 올바르지 않습니다 — 1~100자, * 를 뺀 글자 2개 이상.`);
    if (!out.some((x) => x.toLowerCase() === c.toLowerCase())) out.push(c);
  }
  return out;
}
function pinNamesOf(v) {
  if (!Array.isArray(v)) throw bad('pinNames 는 배열이어야 합니다.');
  const out = [...new Set(v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
  if (out.length > MAX_PINS) throw bad(`직접 지정은 ${MAX_PINS}대까지입니다.`);
  if (out.some((x) => x.length > 200)) throw bad('VM 이름이 너무 깁니다.');
  return out;
}
function depIdsOf(v) {
  if (!Array.isArray(v)) throw bad('dependsOn 은 서비스 id 배열이어야 합니다.');
  const out = [...new Set(v.map((x) => intId(x, 'dependsOn')))];
  if (out.length > MAX_DEPS) throw bad(`쓰는 서비스는 ${MAX_DEPS}개까지입니다.`);
  return out;
}
/** 쓰는 서비스 검사 — 같은 법인 서비스만, 자기 자신·고리 금지. selfId 가 null 이면 새 서비스(아직 아무도 쓰지 않으니 고리 없음). */
export function checkDeps(db, corpId, selfId, ids) {
  if (!ids.length) return ids;
  if (selfId !== null && ids.includes(selfId)) throw bad('자기 자신을 쓰는 서비스로 고를 수 없습니다.');
  const found = new Set(db.prepare('SELECT id FROM services WHERE corp_id = ? AND id IN (SELECT value FROM json_each(?))').all(corpId, JSON.stringify(ids)).map((r) => r.id));
  if (ids.some((id) => !found.has(id))) throw bad('쓰는 서비스는 같은 법인의 서비스만 고를 수 있습니다.');
  if (selfId === null) return ids;
  // ids 중 하나에서 위로 따라가 자기에게 닿으면 고리
  const up = new Map();
  for (const e of db.prepare('SELECT service_id AS s, depends_on_id AS d FROM service_deps WHERE corp_id = ? AND service_id != ?').all(corpId, selfId)) {
    if (!up.has(e.s)) up.set(e.s, []); up.get(e.s).push(e.d);
  }
  const seen = new Set();
  const stack = ids.map((id) => [id, id]);
  while (stack.length) {
    const [id, from] = stack.pop();
    if (id === selfId) {
      const name = db.prepare('SELECT name FROM services WHERE id = ?').get(from)?.name || from;
      throw bad(`고리가 생깁니다 — ${name} 이(가) 이미 이 서비스를 (직간접으로) 쓰고 있습니다.`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of up.get(id) || []) stack.push([d, from]);
  }
  return ids;
}
function saveDeps(db, serviceId, corpId, ids) {
  db.prepare('DELETE FROM service_deps WHERE service_id = ?').run(serviceId);
  const ins = db.prepare('INSERT INTO service_deps (service_id, depends_on_id, corp_id) VALUES (?, ?, ?)');
  for (const d of ids) ins.run(serviceId, d, corpId);
}
function alertLevelOf(v) {
  if (!ALERT_LEVELS.includes(v)) throw bad("alertLevel 은 'off'(끔)·'bad'(문제일 때)·'warn'(주의부터) 중 하나여야 합니다.");
  return v;
}
function tierOf(v) {
  const n = Number(v);
  if (![1, 2, 3].includes(n)) throw bad('tier 는 1(핵심)·2(중요)·3(일반) 중 하나여야 합니다.');
  return n;
}

/** 입력 검증 — cur 가 있으면 보낸 필드만 바꾼다. 알 수 없는 필드는 버린다. */
export function serviceInput(b, cur) {
  const has = (k) => b[k] !== undefined;
  const name = has('name') || !cur ? reqStr(b.name, 60, 'name') : cur.name;
  let key = cur ? cur.key : '';
  if (has('key') && b.key !== '') {
    key = typeof b.key === 'string' ? b.key.trim().toLowerCase() : '';
    if (!KEY_RE.test(key)) throw bad('key 는 영문 소문자·숫자·_ . - 로 1~40자여야 합니다(장비 태그 service:<key> 로 씁니다).');
  } else if (!cur) {
    key = slugOf(name);
    if (!key) throw bad('이름에 영문이 없어 key 를 만들 수 없습니다 — key 를 정해 주세요(예: erp).');
  }
  return {
    name, key,
    tier: has('tier') ? tierOf(b.tier) : cur ? cur.tier : 2,
    owner: has('owner') ? optStr(b.owner, 60, 'owner') : cur ? cur.owner : '',
    note: has('note') ? optStr(b.note, 500, 'note') : cur ? cur.note : '',
    patterns: has('vmPatterns') ? patternsOf(b.vmPatterns) : cur ? parsePatterns(cur.vm_patterns) : [],
    pinNames: has('pinNames') ? pinNamesOf(b.pinNames) : null, // null = 그대로 둠
    dependsOn: has('dependsOn') ? depIdsOf(b.dependsOn) : null, // null = 그대로 둠
    alertLevel: has('alertLevel') ? alertLevelOf(b.alertLevel) : cur ? cur.alert_level || 'off' : 'off',
    sloTarget: has('sloTarget') ? sloTargetOf(b.sloTarget, bad) : cur ? cur.slo_target ?? null : null,
    sloDays: has('sloDays') ? sloDaysInput(b.sloDays, bad) : cur ? cur.slo_days || 30 : 30,
  };
}

/** VM 이름 → 그 법인 VM(같은 이름이 여러 vCenter 에 있으면 모두). 없는 이름이 있으면 400. */
function resolvePins(db, corpId, names) {
  if (!names.length) return [];
  const rows = db.prepare(`SELECT v.vcenter_id, v.vm_key, v.name FROM vms v JOIN devices d ON d.id = v.vcenter_id
    WHERE v.corp_id = ? AND d.status != 'retired' AND v.name IN (SELECT value FROM json_each(?))`).all(corpId, JSON.stringify(names));
  const found = new Set(rows.map((r) => r.name));
  const missing = names.filter((n) => !found.has(n));
  if (missing.length) throw bad(`이 법인 VM 목록에 없는 이름: ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` 외 ${missing.length - 5}개` : ''}`);
  return rows;
}
function savePins(db, serviceId, corpId, rows) {
  db.prepare('DELETE FROM service_pins WHERE service_id = ?').run(serviceId);
  const ins = db.prepare(`INSERT INTO service_pins (vcenter_id, vm_key, service_id, corp_id, name) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (vcenter_id, vm_key) DO UPDATE SET service_id = excluded.service_id, name = excluded.name`);
  for (const r of rows) ins.run(r.vcenter_id, r.vm_key, serviceId, corpId, r.name);
}
function pinsOf(db, serviceId) {
  return db.prepare(`SELECT p.name, v.vm_key IS NOT NULL AS present FROM service_pins p LEFT JOIN vms v ON v.vcenter_id = p.vcenter_id AND v.vm_key = p.vm_key
    WHERE p.service_id = ? ORDER BY p.name`).all(serviceId).map((r) => ({ name: r.name, present: r.present === 1 }));
}

/** 서비스 행 — 볼 수 없으면 404, writable 이면 쓰기 권한까지(없으면 403). */
function serviceOr404(db, user, idRaw, writable = false) {
  const row = db.prepare('SELECT * FROM services WHERE id = ?').get(intId(idRaw, 'id'));
  if (!row || !canReadCorp(user, row.corp_id)) throw notFound('service');
  if (writable && !canManageDevices(user, row.corp_id)) throw forbidden('서비스는 그 법인 관리자·운영자만 고칠 수 있습니다.');
  return row;
}

const sloRow = (x) => ({ id: x.id, slo_target: x.sloTarget, slo_days: x.sloDays });

export function serviceRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/services', wrap((req, res) => {
    const corps = scopeCorps(db, req.user, req.query.corpId);
    const { services, unassigned, totalVms } = buildServices(db, corps);
    const corpCode = new Map(corps.map((c) => [c.id, c.code]));
    const deviceIds = new Set();
    for (const s of services) for (const role of s.roles) for (const d of role.devices) deviceIds.add(d.id);
    const at = Date.now();
    const ids = services.map((x) => x.id);
    const strips = stripsFor(db, ids, at);
    const maintStrips = maintStripsFor(db, ids, at);
    const maint = serviceMaintMap(db, services, at);
    const slos = serviceSlos(db, services.map(sloRow), at);
    res.json({
      services: services.map((x) => ({ ...summarize(x), strip: strips.get(x.id), maintStrip: maintStrips.get(x.id) || null, maint: maint.get(x.id) || null, slo: slos.get(x.id) || null })).sort(byBadness),
      unassigned: suggestGroups(unassigned, corpCode),
      totals: { services: services.length, vms: totalVms, vmsAssigned: totalVms - unassigned.length, devices: deviceIds.size, bad: services.filter((s) => s.status === 'bad').length, warn: services.filter((s) => s.status === 'warn').length },
      writableCorps: corps.filter((c) => canManageDevices(req.user, c.id)).map((c) => ({ id: c.id, code: c.code })),
      tiers: TIERS,
    });
  }));

  r.get('/services/names', wrap((req, res) => {
    const corp = readCorpOr404(db, req.user, req.query.corpId);
    res.json({ services: db.prepare('SELECT id, key, name, tier FROM services WHERE corp_id = ? ORDER BY tier, name').all(corp.id).map((r) => ({ ...r })) });
  }));

  r.get('/services/slos', wrap((req, res) => {
    const corps = scopeCorps(db, req.user, req.query.corpId);
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const rows = db.prepare(`SELECT id, corp_id, key, name, tier, slo_target, slo_days FROM services
      WHERE slo_target IS NOT NULL AND corp_id IN (SELECT value FROM json_each(?)) ORDER BY corp_id, tier, name`).all(JSON.stringify(corps.map((c) => c.id)));
    const slos = serviceSlos(db, rows);
    res.json({
      services: rows.map((r) => ({ id: r.id, corpId: r.corp_id, corpCode: code.get(r.corp_id) || '', key: r.key, name: r.name, tier: r.tier, tierText: TIERS[r.tier] || '', ...slos.get(r.id) })),
    });
  }));

  r.get('/services/:id(\\d+)', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id);
    const corp = db.prepare('SELECT id, code, name FROM corporations WHERE id = ?').get(row.corp_id);
    const at = Date.now();
    const svc = buildServices(db, [corp], at, { onlyId: row.id }).services[0];
    const slo = serviceSlos(db, [row], at, { daily: true }).get(row.id) || null;
    const maint = serviceMaintMap(db, [row], at).get(row.id) || null;
    const changes = serviceChanges(db, row, vmServiceMatcher(db, [row.corp_id]), at);
    res.json({ service: { ...svc, slo, maint }, maintenance: serviceDowntimes(db, row, at), changes, spread: spreadPlans(db, svc), usage: serviceUsage(db, svc, at), pins: pinsOf(db, row.id), canWrite: canManageDevices(req.user, row.corp_id), tiers: TIERS });
  }));

  /** 역할별로 같은 크기 VM 을 지금 놓인 클러스터에 몇 대 더(추정, capacity/headroom.js) — 서비스 상세 '자원' 보기. */
  r.get('/services/:id(\\d+)/headroom', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id);
    const corp = db.prepare('SELECT id, code, name FROM corporations WHERE id = ?').get(row.corp_id);
    const at = Date.now();
    const svc = buildServices(db, [corp], at, { onlyId: row.id }).services[0];
    res.json(serviceHeadroom(db, svc, at));
  }));

  r.get('/services/:id(\\d+)/history', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id);
    const days = [1, 7, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    res.json(serviceHistory(db, row.id, Date.now(), days));
  }));

  r.get('/services/:id(\\d+)/trend', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id);
    const days = TREND_DAYS.includes(Number(req.query.days)) ? Number(req.query.days) : 90;
    res.json(serviceTrend(db, row.id, Date.now(), days));
  }));

  r.post('/services/preview', wrap((req, res) => {
    const b = req.body || {};
    const corp = readCorpOr404(db, req.user, b.corpId);
    let id = null;
    if (b.id !== undefined && b.id !== null) {
      const row = serviceOr404(db, req.user, b.id);
      if (row.corp_id !== corp.id) throw notFound('service');
      id = row.id;
    }
    const key = typeof b.key === 'string' && KEY_RE.test(b.key.trim().toLowerCase()) ? b.key.trim().toLowerCase() : '';
    res.json(previewPatterns(db, corp.id, { id, key, patterns: patternsOf(b.vmPatterns ?? []) }));
  }));

  r.post('/services', wrap((req, res) => {
    const b = req.body || {};
    const corp = readCorpOr404(db, req.user, b.corpId);
    if (!canManageDevices(req.user, corp.id)) throw forbidden('서비스는 그 법인 관리자·운영자만 만들 수 있습니다.');
    const x = serviceInput(b, null);
    const n = db.prepare('SELECT COUNT(*) AS n FROM services WHERE corp_id = ?').get(corp.id).n;
    if (n >= MAX_SERVICES_PER_CORP) throw conflict(`서비스는 법인당 ${MAX_SERVICES_PER_CORP}개까지입니다.`);
    const pins = x.pinNames ? resolvePins(db, corp.id, x.pinNames) : [];
    const deps = x.dependsOn ? checkDeps(db, corp.id, null, x.dependsOn) : [];
    let id;
    try {
      id = tx(db, () => {
        const t = now();
        const newId = Number(db.prepare(`INSERT INTO services (corp_id, key, name, tier, owner, note, vm_patterns, alert_level, slo_target, slo_days, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(corp.id, x.key, x.name, x.tier, x.owner, x.note, JSON.stringify(x.patterns), x.alertLevel, x.sloTarget, x.sloDays, req.user.id, t, t).lastInsertRowid);
        if (pins.length) savePins(db, newId, corp.id, pins);
        if (deps.length) saveDeps(db, newId, corp.id, deps);
        return newId;
      });
    } catch (e) { mapUnique(e, `이 법인에 key '${x.key}' 인 서비스가 이미 있습니다.`); }
    audit(db, req.user, 'service.create', { corpId: corp.id, target: x.name, detail: { key: x.key, patterns: x.patterns, pins: pins.length, dependsOn: deps, alertLevel: x.alertLevel, ...(x.sloTarget !== null ? { sloTarget: x.sloTarget, sloDays: x.sloDays } : {}) } });
    res.status(201).json({ id });
  }));

  r.patch('/services/:id(\\d+)', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id, true);
    const x = serviceInput(req.body || {}, row);
    const pins = x.pinNames ? resolvePins(db, row.corp_id, x.pinNames) : null;
    const deps = x.dependsOn ? checkDeps(db, row.corp_id, row.id, x.dependsOn) : null;
    try {
      tx(db, () => {
        db.prepare('UPDATE services SET key = ?, name = ?, tier = ?, owner = ?, note = ?, vm_patterns = ?, slo_target = ?, slo_days = ?, updated_at = ? WHERE id = ?')
          .run(x.key, x.name, x.tier, x.owner, x.note, JSON.stringify(x.patterns), x.sloTarget, x.sloDays, now(), row.id);
        // 목표·기간을 바꾸면 SLO 알림 상태를 비운다 — 다음 판정(5분 안)을 처음으로 보고, 끈 목표가 '회복' 으로 보내지지 않게.
        if (x.sloTarget !== (row.slo_target ?? null) || x.sloDays !== (row.slo_days || 30)) db.prepare('UPDATE services SET slo_status = NULL, slo_since = NULL WHERE id = ?').run(row.id);
        // 알림 기준을 바꾸면 열린 알림은 조용히 닫고 다음 판정(5분 안)에서 새 기준으로 다시 본다 — '끔' 이 '복구' 로 보내지지 않게.
        if (x.alertLevel !== (row.alert_level || 'off')) db.prepare('UPDATE services SET alert_level = ?, alert_open_at = NULL WHERE id = ?').run(x.alertLevel, row.id);
        if (pins) savePins(db, row.id, row.corp_id, pins);
        if (deps) saveDeps(db, row.id, row.corp_id, deps);
        // key 를 바꾸면 이 서비스용 점검 시간(태그 범위 service:<옛 key>)도 따라간다 — 장비 태그는 사람이 바꾼다.
        renameServiceDowntimes(db, row.corp_id, row.key, x.key);
      });
    } catch (e) { mapUnique(e, `이 법인에 key '${x.key}' 인 서비스가 이미 있습니다.`); }
    audit(db, req.user, 'service.update', { corpId: row.corp_id, target: x.name, detail: { key: x.key, patterns: x.patterns, ...(pins ? { pins: pins.length } : {}), ...(deps ? { dependsOn: deps } : {}), ...(x.alertLevel !== (row.alert_level || 'off') ? { alertLevel: x.alertLevel } : {}), ...(x.sloTarget !== (row.slo_target ?? null) || x.sloDays !== (row.slo_days || 30) ? { sloTarget: x.sloTarget, sloDays: x.sloDays } : {}) } });
    res.json({ ok: true });
  }));

  r.delete('/services/:id(\\d+)', wrap((req, res) => {
    const row = serviceOr404(db, req.user, req.params.id, true);
    db.prepare('DELETE FROM services WHERE id = ?').run(row.id); // 직접 지정은 ON DELETE CASCADE
    audit(db, req.user, 'service.delete', { corpId: row.corp_id, target: row.name, detail: { key: row.key } });
    res.json({ ok: true });
  }));
  return r;
}
