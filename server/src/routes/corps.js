// 법인 · 데이터센터 · 장비 · 법인에 적용된 정책.
//
//   법인 등록/수정/삭제          : central_admin
//   데이터센터 등록/수정/삭제     : 그 법인의 corp_admin
//   장비 등록/수정/삭제          : 그 법인의 corp_admin·corp_operator (중앙 역할만으로는 불가 — 읽기만)
//   조회                         : 중앙(central_*) 또는 그 법인 소속
//   조회 범위 밖 법인은 404, 조회는 되나 쓰기 불가는 403.
import express from 'express';
import { servicesForDevices } from '../service/impact.js';
import {
  requireAuth, requireCentralAdmin, canReadCorp, canManageDevices, canManageCorp, readableCorpIds, isCentralAdmin, corpRole,
} from '../auth/access.js';
import { DEVICE_TYPES, evaluateDevice, effectiveMonitoring, monitoringFor } from '../policy/engine.js';
import { mutedMap } from '../monitor/downtime.js';
import { deviceMaint } from '../hostmaint/hostmaint.js';
import { upstreamError, dependencyOf, ancestors, MAX_DEPTH as MAX_DEP_DEPTH } from '../dependency/dependency.js';
import { warrantyOf } from '../warranty/warranty.js';
import { deviceInsights } from '../insight/routes.js';
import { loadStatusMap } from '../edge/status.js';
import { deviceHealth } from '../edge/health.js';
import { deviceEvents } from './events.js';
import { policiesForCorp } from '../policy/store.js';
import { audit, auditFilter, searchAudit, exportAudit, sendAuditCsv } from '../audit.js';
import { now, tx } from '../db.js';
import { parseCsv, toCsv, unescapeFormula } from '../csv.js';
import { readXlsx, XlsxError } from '../xlsx.js';
import { tlsOut } from '../cert/tls.js';
import { storageOut } from '../storage/storage.js';
import { networkOut } from '../network/network.js';
import { changesFor } from '../inventory/inventory.js';
import { deviceBaselines } from '../baseline/baselines.js';
import { vcenterDatastores } from '../datastore/datastores.js';
import { vcenterClusters, hostClusters } from '../cluster/clusters.js';
import { vcenterAlarms, hostAlarms } from '../vcalarm/alarms.js';
import { normalizeTags, tagsToCol, colToTags, parseTagFilter, matchTags, tagKey, MAX_TAGS } from '../tags.js';
import {
  wrap, bad, notFound, forbidden, conflict, reqStr, optStr, oneOf, intId, mapUnique, HttpError,
} from '../validate.js';

const CORP_STATUS = ['active', 'inactive'];
const DEVICE_STATUS = ['active', 'maintenance', 'retired'];
export const MAX_IMPORT_ROWS = 10000;
export const MAX_BULK = 1000;
const CSV_COLUMNS = ['datacenter', 'type', 'name', 'mgmtAddress', 'vendor', 'model', 'serial', 'owner', 'status', 'tags', 'notes', 'warrantyUntil', 'eolDate', 'upstream'];
const CSV_ALIASES = {
  ...Object.fromEntries(CSV_COLUMNS.flatMap((k) => [[k, k], [k.toLowerCase(), k]])),
  데이터센터: 'datacenter', 종류: 'type', 이름: 'name', 관리주소: 'mgmtAddress', '관리 주소': 'mgmtAddress',
  제조사: 'vendor', 모델: 'model', 시리얼: 'serial', 담당자: 'owner', 상태: 'status', 태그: 'tags', 메모: 'notes',
  '보증 만료': 'warrantyUntil', 보증만료: 'warrantyUntil', EOL: 'eolDate', 'EOL 날짜': 'eolDate', 단종: 'eolDate', '상위 장비': 'upstream', 상위장비: 'upstream',
};

/** 'YYYY-MM-DD'(실제 있는 날짜) 또는 '' — 그 밖은 400. */
function dateOrEmpty(v, field) {
  if (v === null || v === '') return '';
  if (typeof v !== 'string') throw bad(`${field} 는 YYYY-MM-DD 날짜입니다.`);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) throw bad(`${field} 는 YYYY-MM-DD 날짜입니다.`);
  const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (t.getUTCMonth() !== Number(m[2]) - 1 || t.getUTCDate() !== Number(m[3]) || Number(m[1]) < 1990 || Number(m[1]) > 2100) throw bad(`${field}: 없는 날짜입니다.`);
  return v.trim();
}

export const corpOut = (c) => ({
  id: c.id, code: c.code, name: c.name, country: c.country, region: c.region, status: c.status,
  createdAt: c.created_at, updatedAt: c.updated_at,
});
const dcOut = (d) => ({
  id: d.id, corpId: d.corp_id, code: d.code, name: d.name, location: d.location, createdAt: d.created_at, updatedAt: d.updated_at,
});
const MAX_XLSX_B64 = 8 * 1024 * 1024 - 4096; // 본문 상한(8MB) 안 — 파일 약 6MB

export const deviceOut = (d) => ({
  id: d.id, corpId: d.corp_id, datacenterId: d.datacenter_id, type: d.type, name: d.name, mgmtAddress: d.mgmt_address,
  vendor: d.vendor, model: d.model, serial: d.serial, owner: d.owner, status: d.status, notes: d.notes, tags: colToTags(d.tags), warrantyUntil: d.warranty_until || '', eolDate: d.eol_date || '', upstreamId: d.upstream_id ?? null,
  createdAt: d.created_at, updatedAt: d.updated_at,
});

/** 조회 가능한 법인을 읽는다. 범위 밖·없음 모두 404(존재를 드러내지 않는다). */
export function readCorpOr404(db, user, corpIdRaw) {
  const id = intId(corpIdRaw, 'corpId');
  if (!canReadCorp(user, id)) throw notFound('corporation');
  const c = db.prepare('SELECT * FROM corporations WHERE id = ?').get(id);
  if (!c) throw notFound('corporation');
  return c;
}

export function corpsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  const readCorp = (req) => readCorpOr404(db, req.user, req.params.corpId);
  const needDevices = (req, c) => {
    if (!canManageDevices(req.user, c.id)) throw forbidden('법인 소속 관리자·운영자만 이 법인의 장비를 관리할 수 있습니다.');
  };
  const needCorpAdmin = (req, c) => {
    if (!canManageCorp(req.user, c.id)) throw forbidden('법인 관리자(corp_admin)만 할 수 있습니다.');
  };

  // ── 법인 ──────────────────────────────────────────────────────
  r.get('/', (req, res) => {
    const ids = readableCorpIds(req.user);
    const all = db.prepare('SELECT * FROM corporations ORDER BY code').all();
    const list = ids === null ? all : all.filter((c) => ids.includes(c.id));
    res.json(list.map((c) => ({ ...corpOut(c), myRole: corpRole(req.user, c.id) })));
  });

  r.post('/', requireCentralAdmin, wrap((req, res) => {
    const b = req.body || {};
    const code = reqStr(b.code, 32, 'code').toUpperCase();
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) throw bad('법인 코드는 영문 대문자·숫자·_ - 2~32자입니다.');
    const t = now();
    let info;
    try {
      info = db.prepare('INSERT INTO corporations (code, name, country, region, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(code, reqStr(b.name, 100, 'name'), optStr(b.country, 64, 'country') || '', optStr(b.region, 64, 'region') || '',
          oneOf(b.status, CORP_STATUS, 'status', 'active'), t, t);
    } catch (e) { mapUnique(e, '이미 있는 법인 코드입니다.'); }
    const c = db.prepare('SELECT * FROM corporations WHERE id = ?').get(info.lastInsertRowid);
    audit(db, req.user, 'corp.create', { corpId: c.id, target: code });
    res.status(201).json(corpOut(c));
  }));

  r.get('/:corpId', wrap((req, res) => {
    const c = readCorp(req);
    res.json({ ...corpOut(c), myRole: corpRole(req.user, c.id), canManageDevices: canManageDevices(req.user, c.id), canManageCorp: canManageCorp(req.user, c.id) });
  }));

  r.patch('/:corpId', requireCentralAdmin, wrap((req, res) => {
    const c = readCorp(req);
    const b = req.body || {};
    const name = b.name === undefined ? c.name : reqStr(b.name, 100, 'name');
    const country = optStr(b.country, 64, 'country') ?? c.country;
    const region = optStr(b.region, 64, 'region') ?? c.region;
    const status = b.status === undefined ? c.status : oneOf(b.status, CORP_STATUS, 'status');
    db.prepare('UPDATE corporations SET name = ?, country = ?, region = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(name, country, region, status, now(), c.id);
    audit(db, req.user, 'corp.update', { corpId: c.id, target: c.code, detail: { name, country, region, status } });
    res.json(corpOut(db.prepare('SELECT * FROM corporations WHERE id = ?').get(c.id)));
  }));

  r.delete('/:corpId', requireCentralAdmin, wrap((req, res) => {
    const c = readCorp(req);
    const n = db.prepare('SELECT COUNT(*) AS n FROM datacenters WHERE corp_id = ?').get(c.id).n;
    if (n) throw conflict('데이터센터가 남아 있는 법인은 삭제할 수 없습니다. 비활성(inactive)으로 바꾸세요.');
    db.prepare('DELETE FROM corporations WHERE id = ?').run(c.id);
    audit(db, req.user, 'corp.delete', { target: c.code });
    res.json({ ok: true });
  }));

  /** 법인 소속 사용자 목록(조회 전용 — 소속 변경은 중앙 사용자 관리에서만). */
  r.get('/:corpId/members', wrap((req, res) => {
    const c = readCorp(req);
    const rows = db.prepare(
      `SELECT u.id, u.username, u.display_name, u.disabled, m.role FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.corp_id = ? ORDER BY u.username`,
    ).all(c.id);
    res.json(rows.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, disabled: !!u.disabled, role: u.role })));
  }));

  // ── 데이터센터 ─────────────────────────────────────────────────
  r.get('/:corpId/datacenters', wrap((req, res) => {
    const c = readCorp(req);
    const rows = db.prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM devices v WHERE v.datacenter_id = d.id) AS device_count,
              (SELECT COUNT(*) FROM devices v WHERE v.datacenter_id = d.id AND v.type = 'vcenter') AS vcenter_count
         FROM datacenters d WHERE d.corp_id = ? ORDER BY d.code`,
    ).all(c.id);
    res.json(rows.map((d) => ({ ...dcOut(d), deviceCount: d.device_count, vcenterCount: d.vcenter_count })));
  }));

  r.post('/:corpId/datacenters', wrap((req, res) => {
    const c = readCorp(req);
    needCorpAdmin(req, c);
    const b = req.body || {};
    const code = reqStr(b.code, 32, 'code').toUpperCase();
    if (!/^[A-Z0-9_-]{1,32}$/.test(code)) throw bad('데이터센터 코드는 영문 대문자·숫자·_ - 1~32자입니다.');
    const t = now();
    let info;
    try {
      info = db.prepare('INSERT INTO datacenters (corp_id, code, name, location, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(c.id, code, reqStr(b.name, 100, 'name'), optStr(b.location, 200, 'location') || '', req.user.id, t, t);
    } catch (e) { mapUnique(e, '이 법인에 같은 코드의 데이터센터가 있습니다.'); }
    const d = db.prepare('SELECT * FROM datacenters WHERE id = ?').get(info.lastInsertRowid);
    audit(db, req.user, 'datacenter.create', { corpId: c.id, target: code });
    res.status(201).json(dcOut(d));
  }));

  function readDc(c, idRaw) {
    const d = db.prepare('SELECT * FROM datacenters WHERE id = ? AND corp_id = ?').get(intId(idRaw, 'datacenterId'), c.id);
    if (!d) throw notFound('datacenter');
    return d;
  }

  r.patch('/:corpId/datacenters/:id', wrap((req, res) => {
    const c = readCorp(req);
    const d = readDc(c, req.params.id);
    needCorpAdmin(req, c);
    const b = req.body || {};
    const name = b.name === undefined ? d.name : reqStr(b.name, 100, 'name');
    const location = optStr(b.location, 200, 'location') ?? d.location;
    db.prepare('UPDATE datacenters SET name = ?, location = ?, updated_at = ? WHERE id = ?').run(name, location, now(), d.id);
    audit(db, req.user, 'datacenter.update', { corpId: c.id, target: d.code });
    res.json(dcOut(db.prepare('SELECT * FROM datacenters WHERE id = ?').get(d.id)));
  }));

  r.delete('/:corpId/datacenters/:id', wrap((req, res) => {
    const c = readCorp(req);
    const d = readDc(c, req.params.id);
    needCorpAdmin(req, c);
    const n = db.prepare('SELECT COUNT(*) AS n FROM devices WHERE datacenter_id = ?').get(d.id).n;
    if (n) throw conflict('장비가 남아 있는 데이터센터는 삭제할 수 없습니다.');
    db.prepare('DELETE FROM datacenters WHERE id = ?').run(d.id);
    audit(db, req.user, 'datacenter.delete', { corpId: c.id, target: d.code });
    res.json({ ok: true });
  }));

  // ── 장비 ──────────────────────────────────────────────────────
  /** 장비 이름 목록(가벼운 응답) — 상위 장비 고르기 등 양식용. 조회 범위 안이면 누구나. */
  r.get('/:corpId/device-names', wrap((req, res) => {
    const c = readCorp(req);
    res.json(db.prepare(`SELECT d.id, d.name, d.type, d.datacenter_id AS datacenterId, x.code AS dcCode FROM devices d JOIN datacenters x ON x.id = d.datacenter_id
      WHERE d.corp_id = ? ORDER BY x.code, d.name LIMIT 5000`).all(c.id));
  }));

  r.get('/:corpId/devices', wrap((req, res) => {
    const c = readCorp(req);
    const where = ['corp_id = ?'];
    const args = [c.id];
    if (req.query.type) { where.push('type = ?'); args.push(oneOf(req.query.type, DEVICE_TYPES, 'type')); }
    if (req.query.datacenterId) { where.push('datacenter_id = ?'); args.push(intId(req.query.datacenterId, 'datacenterId')); }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const q = `%${req.query.q.trim().slice(0, 64).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      where.push("(name LIKE ? ESCAPE '\\' OR mgmt_address LIKE ? ESCAPE '\\' OR serial LIKE ? ESCAPE '\\')");
      args.push(q, q, q);
    }
    const tf = parseTagFilter(req.query.tags);
    if (tf.error) throw bad(tf.error);
    let rows = db.prepare(`SELECT * FROM devices WHERE ${where.join(' AND ')} ORDER BY name`).all(...args);
    if (tf.terms.length) rows = rows.filter((d) => matchTags(colToTags(d.tags), tf.terms));
    const policies = policiesForCorp(db, c.id);
    const resolve = monitoringFor(policies);
    const statuses = loadStatusMap(db, c.id);
    const t = now();
    const muted = mutedMap(db, c.id, t);
    const hw = new Map(db.prepare('SELECT device_id, health, observed_at FROM device_hardware WHERE corp_id = ?').all(c.id).map((h) => [h.device_id, h]));
    res.json(rows.map((d) => {
      const out = deviceOut(d);
      const st = statuses.get(d.id) || null;
      const h = hw.get(d.id);
      return {
        ...out, violations: evaluateDevice(out, policies), live: st, health: deviceHealth(st, resolve(out.tags), t), muted: muted.get(d.id) || null,
        hardware: h ? { health: h.health, observedAt: h.observed_at } : null,
      };
    }));
  }));

  /** 태그 목록 — 필터 고르기용. 태그별 장비 수와 키별 묶음. */
  r.get('/:corpId/tags', wrap((req, res) => {
    const c = readCorp(req);
    const count = new Map();
    for (const d of db.prepare("SELECT tags FROM devices WHERE corp_id = ? AND tags != ''").all(c.id)) {
      for (const t of colToTags(d.tags)) count.set(t, (count.get(t) || 0) + 1);
    }
    const tags = [...count].map(([tag, n]) => ({ tag, key: tagKey(tag), count: n })).sort((a, b) => a.tag.localeCompare(b.tag));
    res.json(tags);
  }));

  /** 장비 상세 — 장비 · 데이터센터 · 최신 상태(live — 운영 상태 status 와 다르다) · 정책 위반 · 이 장비의 변경 기록. */
  r.get('/:corpId/devices/:id(\\d+)', wrap((req, res) => {
    const c = readCorp(req);
    const d = readDevice(c, req.params.id);
    const out = deviceOut(d);
    const policies = policiesForCorp(db, c.id);
    const monitoring = monitoringFor(policies)(out.tags);
    const st = loadStatusMap(db, c.id).get(d.id) || null;
    const t = now();
    const dc = db.prepare('SELECT * FROM datacenters WHERE id = ?').get(d.datacenter_id);
    const history = db.prepare(
      "SELECT ts, username, action, detail FROM audit_log WHERE corp_id = ? AND target = ? AND action LIKE 'device.%' ORDER BY id DESC LIMIT 50",
    ).all(c.id, d.name);
    res.json({
      ...out, datacenter: dcOut(dc), violations: evaluateDevice(out, policies), live: st, health: deviceHealth(st, monitoring, t),
      monitoring, muted: mutedMap(db, c.id, t).get(d.id) || null, hardware: hardwareOf(d.id), tls: tlsOut(db.prepare('SELECT * FROM device_tls WHERE device_id = ?').get(d.id), t), storage: storageOut(db.prepare('SELECT * FROM device_storage WHERE device_id = ?').get(d.id), t), network: networkOut(db.prepare('SELECT * FROM device_network WHERE device_id = ?').get(d.id), t), transfer: pendingTransfer(d.id), config: configOf(d.id), baselines: deviceBaselines(db, d.id), datastores: d.type === 'vcenter' ? vcenterDatastores(db, d.id) : [], clusters: d.type === 'vcenter' ? vcenterClusters(db, d.id) : d.type === 'esxi_host' ? hostClusters(db, c.id, d.name) : [], vcAlarms: d.type === 'vcenter' ? vcenterAlarms(db, d.id) : d.type === 'esxi_host' ? hostAlarms(db, c.id, d.name) : [], vcMaintenance: d.type === 'esxi_host' ? deviceMaint(db, d.id, t) : null, configChanges: changesFor(db, c.id, { days: 365, deviceId: d.id, limit: 50, at: t }), insights: deviceInsights(db, d.id), history, events: deviceEvents(db, d.id), dependency: dependencyOf(db, d), warrantyLookup: warrantyOf(db, d.id), services: servicesForDevices(db, c.id, [d.id], t), canManage: canManageDevices(req.user, c.id),
    });
  }));

  /** 대기 중인 이관 요청(보내는 쪽에서 보는 장비라 받는 법인 코드만) — 없으면 null. */
  function pendingTransfer(deviceId) {
    const x = db.prepare(`SELECT t.id, t.requested_at, c.code FROM device_transfers t JOIN corporations c ON c.id = t.to_corp_id
      WHERE t.device_id = ? AND t.status = 'pending'`).get(deviceId);
    return x ? { id: x.id, toCode: x.code, requestedAt: x.requested_at } : null;
  }

  /** 마지막 구성(버전·펌웨어) — 없거나 깨졌으면 null. */
  function configOf(deviceId) {
    const g = db.prepare('SELECT data, updated_at FROM device_config WHERE device_id = ?').get(deviceId);
    if (!g) return null;
    try { return { values: JSON.parse(g.data), updatedAt: g.updated_at }; } catch { return null; }
  }

  /** 최신 하드웨어(Redfish) — 없으면 null. 저장 JSON 이 깨졌으면 null(원문을 응답에 싣지 않는다). */
  function hardwareOf(deviceId) {
    const h = db.prepare('SELECT data, observed_at FROM device_hardware WHERE device_id = ?').get(deviceId);
    if (!h) return null;
    try { return { ...JSON.parse(h.data), observedAt: h.observed_at }; } catch { return null; }
  }

  /** 요청 본문 → 장비 필드(부분 수정 시 cur 값을 기본으로). */
  function deviceInput(c, b, cur) {
    const pick = (k, max) => optStr(b[k], max, k) ?? (cur ? cur[k] : '');
    const out = {
      type: b.type === undefined && cur ? cur.type : oneOf(b.type, DEVICE_TYPES, 'type'),
      name: b.name === undefined && cur ? cur.name : reqStr(b.name, 128, 'name'),
      datacenterId: b.datacenterId === undefined && cur ? cur.datacenterId : intId(b.datacenterId, 'datacenterId'),
      mgmtAddress: pick('mgmtAddress', 255),
      vendor: pick('vendor', 100),
      model: pick('model', 100),
      serial: pick('serial', 100),
      owner: pick('owner', 100),
      status: b.status === undefined ? (cur ? cur.status : 'active') : oneOf(b.status, DEVICE_STATUS, 'status'),
      notes: optStr(b.notes, 2000, 'notes') ?? (cur ? cur.notes : ''),
      warrantyUntil: b.warrantyUntil === undefined ? (cur ? cur.warrantyUntil : '') : dateOrEmpty(b.warrantyUntil, 'warrantyUntil'),
      eolDate: b.eolDate === undefined ? (cur ? cur.eolDate : '') : dateOrEmpty(b.eolDate, 'eolDate'),
      tags: cur ? cur.tags : [],
      upstreamId: b.upstreamId === undefined ? (cur ? cur.upstreamId : null) : (b.upstreamId === null || b.upstreamId === '' ? null : intId(b.upstreamId, 'upstreamId')),
    };
    if (b.tags !== undefined) {
      const t = normalizeTags(b.tags);
      if (t.error) throw bad(t.error);
      out.tags = t.tags;
    }
    // 장비는 자기 법인의 데이터센터에만 둘 수 있다(다른 법인 데이터센터 id 를 넣어 넘기는 것 차단).
    if (!db.prepare('SELECT 1 FROM datacenters WHERE id = ? AND corp_id = ?').get(out.datacenterId, c.id)) {
      throw bad('이 법인의 데이터센터가 아닙니다.');
    }
    const upErr = upstreamError(db, c.id, cur ? cur.id : null, out.upstreamId);
    if (upErr) throw bad(upErr);
    return out;
  }

  /** enforce 정책 위반이면 422 로 거부, audit 위반은 응답에 경고로 싣는다. */
  function checkPolicies(c, dev) {
    const violations = evaluateDevice(dev, policiesForCorp(db, c.id));
    const blocking = violations.filter((v) => v.enforcement === 'enforce');
    if (blocking.length) {
      const e = new HttpError(422, 'policy_violation', blocking.map((v) => `[${v.policyName}] ${v.message}`).join(' / '));
      e.violations = blocking;
      throw e;
    }
    return violations;
  }

  r.post('/:corpId/devices', wrap((req, res) => {
    const c = readCorp(req);
    needDevices(req, c);
    if (c.status !== 'active') throw conflict('비활성 법인에는 장비를 등록할 수 없습니다.');
    const d = deviceInput(c, req.body || {}, null);
    const warnings = checkPolicies(c, d);
    const t = now();
    let info;
    try {
      info = db.prepare(
        `INSERT INTO devices (corp_id, datacenter_id, type, name, mgmt_address, vendor, model, serial, owner, status, notes, tags,
                              created_by, updated_by, created_at, updated_at, warranty_until, eol_date, upstream_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(c.id, d.datacenterId, d.type, d.name, d.mgmtAddress, d.vendor, d.model, d.serial, d.owner, d.status, d.notes, tagsToCol(d.tags),
        req.user.id, req.user.id, t, t, d.warrantyUntil, d.eolDate, d.upstreamId);
    } catch (e) { mapUnique(e, '이 법인에 같은 이름의 장비가 있습니다.'); }
    audit(db, req.user, 'device.create', { corpId: c.id, target: d.name, detail: { type: d.type, datacenterId: d.datacenterId } });
    res.status(201).json({ ...deviceOut(db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid)), violations: warnings });
  }));

  function readDevice(c, idRaw) {
    const d = db.prepare('SELECT * FROM devices WHERE id = ? AND corp_id = ?').get(intId(idRaw), c.id);
    if (!d) throw notFound('device');
    return d;
  }

  r.patch('/:corpId/devices/:id', wrap((req, res) => {
    const c = readCorp(req);
    const cur = deviceOut(readDevice(c, req.params.id));
    needDevices(req, c);
    const d = deviceInput(c, req.body || {}, cur);
    const warnings = checkPolicies(c, d);
    try {
      db.prepare(
        `UPDATE devices SET datacenter_id = ?, type = ?, name = ?, mgmt_address = ?, vendor = ?, model = ?, serial = ?, owner = ?,
                            status = ?, notes = ?, tags = ?, warranty_until = ?, eol_date = ?, upstream_id = ?, updated_by = ?, updated_at = ? WHERE id = ?`,
      ).run(d.datacenterId, d.type, d.name, d.mgmtAddress, d.vendor, d.model, d.serial, d.owner, d.status, d.notes, tagsToCol(d.tags), d.warrantyUntil, d.eolDate, d.upstreamId, req.user.id, now(), cur.id);
    } catch (e) { mapUnique(e, '이 법인에 같은 이름의 장비가 있습니다.'); }
    audit(db, req.user, 'device.update', { corpId: c.id, target: d.name });
    res.json({ ...deviceOut(db.prepare('SELECT * FROM devices WHERE id = ?').get(cur.id)), violations: warnings });
  }));

  /**
   * 일괄 수정 — 고른 장비(최대 MAX_BULK)의 운영 상태·담당자·데이터센터를 바꾸고 태그를 더하거나 뺀다. 법인 소속 관리자·운영자만.
   *   모두 이 법인 장비여야 한다(하나라도 아니면 404 — 다른 법인 장비 id 로 범위를 넘지 못하게).
   *   enforce 정책을 어기는 장비가 하나라도 생기면 하나도 바꾸지 않는다(422, 장비 이름 앞 20개). 바뀌지 않는 장비는 쓰지 않는다.
   *   removeTags 의 'key:*' 는 그 키의 태그 전부. 같은 태그를 더하고 빼면 400.
   */
  r.post('/:corpId/devices/bulk', wrap((req, res) => {
    const c = readCorp(req);
    needDevices(req, c);
    const b = req.body || {};
    if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > MAX_BULK) throw bad(`ids 는 장비 id 배열(1~${MAX_BULK}개)입니다.`);
    const ids = [...new Set(b.ids.map((x) => intId(x, 'ids')))];
    const set = {};
    if (b.status !== undefined) set.status = oneOf(b.status, DEVICE_STATUS, 'status');
    if (b.owner !== undefined) set.owner = optStr(b.owner, 100, 'owner');
    if (b.datacenterId !== undefined) {
      set.datacenterId = intId(b.datacenterId, 'datacenterId');
      if (!db.prepare('SELECT 1 FROM datacenters WHERE id = ? AND corp_id = ?').get(set.datacenterId, c.id)) throw bad('이 법인의 데이터센터가 아닙니다.');
    }
    if (b.upstreamId !== undefined) set.upstreamId = b.upstreamId === null ? null : intId(b.upstreamId, 'upstreamId');
    const add = normalizeTags(b.addTags ?? []);
    if (add.error) throw bad(add.error);
    const rmRaw = b.removeTags ?? [];
    if (!Array.isArray(rmRaw)) throw bad('removeTags 는 배열이어야 합니다.');
    const rmKeys = new Set(); const rmTags = [];
    for (const x of rmRaw.slice(0, MAX_TAGS)) {
      if (typeof x !== 'string') throw bad('removeTags 는 문자열 배열입니다.');
      const t = x.trim().toLowerCase();
      const wild = t.endsWith(':*');
      const n = normalizeTags([wild ? t.slice(0, -2) : t]);
      if (n.error || !n.tags.length) throw bad(n.error || `빼는 태그 '${t.slice(0, 64)}' 가 비었습니다.`);
      if (wild) rmKeys.add(n.tags[0]); else rmTags.push(n.tags[0]);
    }
    if (add.tags.some((t) => rmTags.includes(t) || rmKeys.has(tagKey(t)))) throw bad('같은 태그를 더하면서 뺄 수 없습니다.');
    if (!Object.keys(set).length && !add.tags.length && !rmTags.length && !rmKeys.size) throw bad('바꿀 내용이 없습니다.');
    const rows = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      rows.push(...db.prepare(`SELECT * FROM devices WHERE corp_id = ? AND id IN (${part.map(() => '?').join(',')})`).all(c.id, ...part));
    }
    if (rows.length !== ids.length) throw notFound('device');
    if (set.upstreamId) {
      // 고른 장비 어느 것도 새 상위 장비 자신이거나 그 위 사슬에 있으면 안 된다(고리).
      const e = upstreamError(db, c.id, null, set.upstreamId);
      if (e) throw bad(e);
      const chain = new Set([set.upstreamId, ...ancestors(db, set.upstreamId, MAX_DEP_DEPTH + 1)]);
      const loop = rows.filter((r) => chain.has(r.id));
      if (loop.length) throw bad(`상위 장비 관계가 고리가 됩니다: ${loop.slice(0, 5).map((r) => r.name).join(', ')}`);
    }
    const policies = policiesForCorp(db, c.id);
    const plans = []; const blocked = []; let warned = 0;
    for (const row of rows) {
      const cur = deviceOut(row);
      let tags = cur.tags.filter((t) => !rmTags.includes(t) && !rmKeys.has(tagKey(t)));
      tags = [...new Set([...tags, ...add.tags])].sort();
      if (tags.length > MAX_TAGS) throw bad(`${cur.name}: 태그는 장비당 ${MAX_TAGS}개까지입니다.`);
      const next = { ...cur, ...set, tags };
      const same = next.status === cur.status && next.owner === cur.owner && next.datacenterId === cur.datacenterId && next.upstreamId === cur.upstreamId && tagsToCol(tags) === tagsToCol(cur.tags);
      if (same) continue;
      const v = evaluateDevice(next, policies);
      if (v.some((x) => x.enforcement === 'enforce')) blocked.push(cur.name);
      else if (v.length) warned += 1;
      plans.push(next);
    }
    if (blocked.length) {
      throw new HttpError(422, 'policy_violation', `강제 정책을 어기게 되는 장비 ${blocked.length}대 — 하나도 바꾸지 않았습니다: ${blocked.slice(0, 20).join(', ')}${blocked.length > 20 ? ' …' : ''}`);
    }
    const t = now();
    tx(db, () => {
      const up = db.prepare('UPDATE devices SET status = ?, owner = ?, datacenter_id = ?, tags = ?, upstream_id = ?, updated_by = ?, updated_at = ? WHERE id = ?');
      for (const d of plans) up.run(d.status, d.owner, d.datacenterId, tagsToCol(d.tags), d.upstreamId, req.user.id, t, d.id);
    });
    if (plans.length) audit(db, req.user, 'device.bulk_update', { corpId: c.id, target: `${plans.length}대`, detail: { ids: plans.map((d) => d.id).slice(0, 200), set, addTags: add.tags, removeTags: [...rmTags, ...[...rmKeys].map((k) => `${k}:*`)] } });
    res.json({ updated: plans.length, unchanged: rows.length - plans.length, policyWarnings: warned });
  }));

  r.delete('/:corpId/devices/:id', wrap((req, res) => {
    const c = readCorp(req);
    const d = readDevice(c, req.params.id);
    needDevices(req, c);
    tx(db, () => {
      db.prepare('UPDATE devices SET upstream_id = NULL WHERE upstream_id = ?').run(d.id); // 하위 장비는 상위 없음으로
      db.prepare('DELETE FROM devices WHERE id = ?').run(d.id);
    });
    audit(db, req.user, 'device.delete', { corpId: c.id, target: d.name });
    res.json({ ok: true });
  }));

  // ── 장비 CSV 내보내기·가져오기 ─────────────────────────────────
  // 열: datacenter(데이터센터 코드) · type · name · mgmtAddress · vendor · model · serial · owner · status · notes
  // 한글 머리글(데이터센터·종류·이름·관리주소·제조사·모델·시리얼·담당자·상태·메모)도 받는다.
  r.get('/:corpId/devices/export.csv', wrap((req, res) => {
    const c = readCorp(req);
    const rows = db.prepare(
      `SELECT v.*, d.code AS dc_code, u.name AS upstream_name FROM devices v JOIN datacenters d ON d.id = v.datacenter_id LEFT JOIN devices u ON u.id = v.upstream_id
        WHERE v.corp_id = ? ORDER BY v.name`,
    ).all(c.id);
    const body = toCsv(CSV_COLUMNS, rows.map((d) => [d.dc_code, d.type, d.name, d.mgmt_address, d.vendor, d.model, d.serial, d.owner, d.status, d.tags, d.notes, d.warranty_until, d.eol_date, d.upstream_name || '']));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="devices-${c.code}.csv"`);
    res.send(body);
  }));

  /**
   * CSV 가져오기 — 이름이 같은 장비가 있으면 고치고(upsert) 없으면 만든다.
   * 한 줄이라도 오류(형식·데이터센터 없음·강제 정책 위반·파일 안 중복)가 있으면 아무것도 쓰지 않는다(전부 아니면 전무).
   * dryRun=true 면 검사 결과만 돌려준다. 머리글에 없는 열은 기존 값을 유지하고, 있는 열의 빈 칸은 값을 비운다.
   */
  r.post('/:corpId/devices/import', wrap((req, res) => {
    const c = readCorp(req);
    needDevices(req, c);
    if (c.status !== 'active') throw conflict('비활성 법인에는 장비를 등록할 수 없습니다.');
    const b = req.body || {};
    const dryRun = b.dryRun === true;
    let table;
    if (typeof b.xlsx === 'string') {
      // Excel(.xlsx) — base64 로 받은 파일의 첫 시트. 셀에 저장된 결과값을 쓰고 수식은 계산하지 않는다.
      if (!b.xlsx || b.xlsx.length > MAX_XLSX_B64 || !/^[A-Za-z0-9+/]+=*$/.test(b.xlsx)) throw bad(`xlsx 내용이 비었거나 너무 큽니다(최대 ${Math.floor((MAX_XLSX_B64 * 3) / 4 / 1048576)}MB).`);
      try { table = readXlsx(Buffer.from(b.xlsx, 'base64')); } catch (e) {
        if (e instanceof XlsxError) throw bad(`Excel 파일 오류: ${e.message}`);
        throw e;
      }
    } else {
      if (typeof b.csv !== 'string' || !b.csv.trim()) throw bad('csv 내용이 비어 있습니다.');
      try { table = parseCsv(b.csv); } catch (e) { throw bad(`CSV 형식 오류: ${e.message}`); }
    }
    if (table.length < 2) throw bad('머리글과 데이터가 한 줄 이상 있어야 합니다.');
    if (table.length - 1 > MAX_IMPORT_ROWS) throw bad(`한 번에 ${MAX_IMPORT_ROWS}행까지 가져올 수 있습니다.`);

    const header = table[0].map((h) => CSV_ALIASES[h.trim()] || CSV_ALIASES[h.trim().toLowerCase()] || null);
    for (const k of ['datacenter', 'name']) if (!header.includes(k)) throw bad(`머리글에 ${k} 열이 없습니다.`);
    const dup = header.filter((h, i) => h && header.indexOf(h) !== i);
    if (dup.length) throw bad(`머리글이 중복됐습니다: ${dup.join(', ')}`);

    const dcByCode = new Map(db.prepare('SELECT id, code FROM datacenters WHERE corp_id = ?').all(c.id).map((d) => [d.code.toUpperCase(), d.id]));
    const existing = new Map(db.prepare('SELECT * FROM devices WHERE corp_id = ?').all(c.id).map((d) => [d.name, deviceOut(d)]));
    const policies = policiesForCorp(db, c.id);
    const errors = [];
    const warnings = [];
    const plan = [];
    const seen = new Map();

    for (let i = 1; i < table.length; i += 1) {
      const line = table.lines?.[i] ?? i + 1;
      const raw = {};
      header.forEach((k, j) => { if (k) raw[k] = unescapeFormula((table[i][j] ?? '').trim()); });
      try {
        const dcId = dcByCode.get(String(raw.datacenter || '').toUpperCase());
        if (!dcId) throw bad(`데이터센터 코드 '${raw.datacenter || ''}' 가 이 법인에 없습니다.`);
        const name = reqStr(raw.name, 128, 'name');
        if (seen.has(name)) throw bad(`이름 '${name}' 이 ${seen.get(name)}번째 줄과 중복됩니다.`);
        seen.set(name, line);
        const cur = existing.get(name) || null;
        const input = { ...raw, datacenterId: dcId };
        delete input.datacenter;
        delete input.upstream; // 상위 장비(이름)는 모든 줄을 읽은 뒤 따로 푼다(같은 파일의 새 장비를 가리킬 수 있게)
        if (input.type === undefined && !cur) throw bad('새 장비는 type 열이 필요합니다.');
        if (input.status === '') delete input.status;
        // Excel 날짜 칸은 일련번호(1899-12-30 기준 일수)로 올 수 있다 — 날짜 열만 바꾼다.
        for (const k of ['warrantyUntil', 'eolDate']) {
          if (/^\d{5}$/.test(input[k] || '')) input[k] = new Date(Date.UTC(1899, 11, 30) + Number(input[k]) * 86400000).toISOString().slice(0, 10);
        }
        if (input.type === '' && cur) delete input.type;
        const d = deviceInput(c, input, cur);
        const v = evaluateDevice(d, policies);
        const blocking = v.filter((x) => x.enforcement === 'enforce');
        if (blocking.length) throw bad(blocking.map((x) => `[${x.policyName}] ${x.message}`).join(' / '));
        for (const x of v) warnings.push({ line, name, message: `[${x.policyName}] ${x.message}` });
        plan.push({ cur, d, line, upstream: header.includes('upstream') ? String(raw.upstream || '') : null });
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        errors.push({ line, name: raw.name || '', message: e.message });
        if (errors.length >= 200) break;
      }
    }

    // 상위 장비 — 이름으로. 이 법인의 기존 장비이거나 같은 파일의 장비여야 하고, 반영 뒤 관계에 고리가 없고 MAX_DEPTH 단계 이하여야 한다.
    if (header.includes('upstream') && !errors.length) {
      const upOf = new Map(); // 이름 → 상위 이름(반영 뒤)
      const idName = new Map([...existing.values()].map((d) => [d.id, d.name]));
      for (const d of existing.values()) if (d.upstreamId) upOf.set(d.name, idName.get(d.upstreamId) || null);
      for (const p of plan) upOf.set(p.d.name, p.upstream || null);
      for (const p of plan) {
        if (!p.upstream) continue;
        const fail = (message) => errors.push({ line: p.line, name: p.d.name, message });
        if (p.upstream === p.d.name) { fail('자기 자신을 상위 장비로 둘 수 없습니다.'); continue; }
        if (!existing.has(p.upstream) && !seen.has(p.upstream)) { fail(`상위 장비 '${p.upstream.slice(0, 128)}' 가 이 법인에 없습니다.`); continue; }
        let cur = p.upstream; let depth = 1; const seenUp = new Set([p.d.name]);
        while (cur && depth <= MAX_DEP_DEPTH && !seenUp.has(cur)) { seenUp.add(cur); cur = upOf.get(cur) || null; if (cur) depth += 1; }
        if (cur && seenUp.has(cur)) fail('상위 장비 관계가 고리가 됩니다.');
        else if (depth > MAX_DEP_DEPTH) fail(`상위 장비는 ${MAX_DEP_DEPTH}단계까지만 이을 수 있습니다.`);
        if (errors.length >= 200) break;
      }
    }

    const created = plan.filter((p) => !p.cur).length;
    const updated = plan.length - created;
    const result = { dryRun, rows: table.length - 1, created, updated, errors, warnings: warnings.slice(0, 500), warningCount: warnings.length };
    if (errors.length) return res.status(422).json({ ...result, created: 0, updated: 0, error: 'import_invalid', message: `오류 ${errors.length}건 — 아무것도 저장하지 않았습니다.` });
    if (dryRun) return res.json(result);

    const t = now();
    const ins = db.prepare(
      `INSERT INTO devices (corp_id, datacenter_id, type, name, mgmt_address, vendor, model, serial, owner, status, notes, tags,
                            created_by, updated_by, created_at, updated_at, warranty_until, eol_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const upd = db.prepare(
      `UPDATE devices SET datacenter_id = ?, type = ?, mgmt_address = ?, vendor = ?, model = ?, serial = ?, owner = ?,
                          status = ?, notes = ?, tags = ?, warranty_until = ?, eol_date = ?, updated_by = ?, updated_at = ? WHERE id = ? AND corp_id = ?`,
    );
    // 장비마다 변경 기록을 남긴다(장비 상세의 '변경 기록' 이 CSV 로 들어온 장비에도 보이게). 같은 트랜잭션 안에서.
    const log = db.prepare("INSERT INTO audit_log (ts, user_id, username, corp_id, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, '{\"via\":\"csv\"}')");
    tx(db, () => {
      for (const { cur, d } of plan) {
        if (cur) upd.run(d.datacenterId, d.type, d.mgmtAddress, d.vendor, d.model, d.serial, d.owner, d.status, d.notes, tagsToCol(d.tags), d.warrantyUntil, d.eolDate, req.user.id, t, cur.id, c.id);
        else ins.run(c.id, d.datacenterId, d.type, d.name, d.mgmtAddress, d.vendor, d.model, d.serial, d.owner, d.status, d.notes, tagsToCol(d.tags), req.user.id, req.user.id, t, t, d.warrantyUntil, d.eolDate);
        log.run(t, req.user.id, req.user.username, c.id, cur ? 'device.update' : 'device.create', d.name);
      }
      if (header.includes('upstream')) {
        const idOf = db.prepare('SELECT id FROM devices WHERE corp_id = ? AND name = ?');
        const setUp = db.prepare('UPDATE devices SET upstream_id = ? WHERE corp_id = ? AND name = ?');
        for (const p of plan) setUp.run(p.upstream ? idOf.get(c.id, p.upstream).id : null, c.id, p.d.name);
      }
    });
    audit(db, req.user, 'device.import', { corpId: c.id, target: `${created}건 생성 · ${updated}건 수정`, detail: { rows: result.rows, created, updated } });
    res.json(result);
  }));

  // ── 법인에 적용된 정책 ─────────────────────────────────────────
  r.get('/:corpId/policies', wrap((req, res) => {
    const c = readCorp(req);
    const policies = policiesForCorp(db, c.id);
    const acks = new Map(db.prepare('SELECT policy_id, version, acked_at FROM policy_acks WHERE corp_id = ?').all(c.id)
      .map((a) => [a.policy_id, a]));
    const devices = db.prepare('SELECT * FROM devices WHERE corp_id = ?').all(c.id).map(deviceOut);
    const violationCount = new Map();
    for (const d of devices) for (const v of evaluateDevice(d, policies)) violationCount.set(v.policyId, (violationCount.get(v.policyId) || 0) + 1);
    res.json({
      policies: policies.map((p) => {
        const a = acks.get(p.id);
        return {
          ...p, targetCorpIds: undefined,
          ackedVersion: a ? a.version : null, ackedAt: a ? a.acked_at : null,
          needsAck: p.enabled && (!a || a.version < p.version),
          violatingDevices: violationCount.get(p.id) || 0,
        };
      }),
      monitoring: effectiveMonitoring(policies),
      deviceCount: devices.length,
    });
  }));

  r.post('/:corpId/policies/:policyId/ack', wrap((req, res) => {
    const c = readCorp(req);
    needCorpAdmin(req, c);
    const pid = intId(req.params.policyId, 'policyId');
    const p = policiesForCorp(db, c.id).find((x) => x.id === pid);
    if (!p) throw notFound('policy');
    db.prepare(
      `INSERT INTO policy_acks (policy_id, corp_id, version, acked_by, acked_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (policy_id, corp_id) DO UPDATE SET version = excluded.version, acked_by = excluded.acked_by, acked_at = excluded.acked_at`,
    ).run(p.id, c.id, p.version, req.user.id, now());
    audit(db, req.user, 'policy.ack', { corpId: c.id, target: p.name, detail: { version: p.version } });
    res.json({ ok: true, version: p.version });
  }));

  // ── 법인 감사 로그(corp_admin · central_admin) ──────────────────
  r.get('/:corpId/audit', wrap((req, res) => {
    const c = readCorp(req);
    if (!canManageCorp(req.user, c.id) && !isCentralAdmin(req.user)) throw forbidden('법인 관리자 또는 중앙 관리자만 볼 수 있습니다.');
    const { filter, error } = auditFilter(req.query);
    if (error) throw bad(error);
    res.json(searchAudit(db, c.id, filter, req.query.limit));
  }));
  r.get('/:corpId/audit/export.csv', wrap((req, res) => {
    const c = readCorp(req);
    if (!canManageCorp(req.user, c.id) && !isCentralAdmin(req.user)) throw forbidden('법인 관리자 또는 중앙 관리자만 볼 수 있습니다.');
    const { filter, error } = auditFilter(req.query);
    if (error) throw bad(error);
    sendAuditCsv(res, exportAudit(db, c.id, filter), `audit-${c.code}`);
  }));

  return r;
}
