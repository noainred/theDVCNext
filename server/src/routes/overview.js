// 글로벌 현황 — 법인별 데이터센터·vCenter·장비 수, 정책 위반, 미확인 정책.
// 중앙 역할은 전 법인, 법인 사용자는 소속 법인만 받는다.
// 장비 8,000대 × 정책 수십 개 수준을 가정한 O(장비 × 정책) 한 번 계산. 정규식은 엔진이 캐시한다.
import express from 'express';
import { auditFilter, searchAudit, exportAudit, sendAuditCsv } from '../audit.js';
import { requireAuth, readableCorpIds, requireCentralAdmin } from '../auth/access.js';
import { evaluateDevice, monitoringFor } from '../policy/engine.js';
import { loadStatusMap } from '../edge/status.js';
import { deviceHealth, emptyHealthCounts } from '../edge/health.js';
import { listAgents } from '../edge/agents.js';
import { listPolicies, policiesForCorp } from '../policy/store.js';
import { corpOut, deviceOut } from './corps.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { currentOnCall } from '../oncall/rotation.js';

export function buildOverview(db, user) {
  const ids = readableCorpIds(user);
  const corps = db.prepare('SELECT * FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
  const allPolicies = listPolicies(db);
  const dcCount = new Map(db.prepare('SELECT corp_id, COUNT(*) AS n FROM datacenters GROUP BY corp_id').all().map((r) => [r.corp_id, r.n]));
  const acks = db.prepare('SELECT policy_id, corp_id, version FROM policy_acks').all();
  const ackMap = new Map(acks.map((a) => [`${a.policy_id}:${a.corp_id}`, a.version]));

  const devStmt = db.prepare('SELECT * FROM devices WHERE corp_id = ?');
  const rows = corps.map((c) => {
    const policies = policiesForCorp(db, c.id, allPolicies);
    const devices = devStmt.all(c.id).map(deviceOut);
    const byType = Object.fromEntries(DEVICE_TYPES.map((t) => [t, 0]));
    let violating = 0;
    let blocking = 0;
    for (const d of devices) {
      byType[d.type] = (byType[d.type] || 0) + 1;
      const v = evaluateDevice(d, policies);
      if (v.length) violating += 1;
      if (v.some((x) => x.enforcement === 'enforce')) blocking += 1;
    }
    const resolve = monitoringFor(policies);
    const statuses = loadStatusMap(db, c.id);
    const health = emptyHealthCounts();
    const t = Date.now();
    for (const d of devices) {
      const h = deviceHealth(statuses.get(d.id) || null, resolve(d.tags), t);
      health[h.state] += 1;
      if (h.breaches.length) health.breaching += 1;
    }
    const agents = listAgents(db, c.id, t).filter((a) => !a.revoked);
    const openEvents = db.prepare('SELECT COUNT(*) AS n FROM events WHERE corp_id = ? AND ended_at IS NULL').get(c.id).n;
    const pendingAcks = policies.filter((p) => p.enabled && (ackMap.get(`${p.id}:${c.id}`) ?? 0) < p.version).length;
    return {
      ...corpOut(c),
      datacenters: dcCount.get(c.id) || 0,
      devices: devices.length,
      byType,
      violatingDevices: violating,
      // enforce 정책이 생기기 전에 등록된 장비 등 — 지금 수정하면 거부될 장비 수
      enforceViolatingDevices: blocking,
      appliedPolicies: policies.filter((p) => p.enabled).length,
      pendingAcks,
      health,
      openEvents,
      agents: { total: agents.length, online: agents.filter((a) => a.online).length, lastSeenAt: Math.max(0, ...agents.map((a) => a.lastSeenAt || 0)) || null },
      oncall: onCallOut(db, c.id, t),
    };
  });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  return {
    corporations: rows,
    totals: {
      corporations: rows.length,
      datacenters: sum('datacenters'),
      devices: sum('devices'),
      vcenters: rows.reduce((a, r) => a + r.byType.vcenter, 0),
      violatingDevices: sum('violatingDevices'),
      pendingAcks: sum('pendingAcks'),
      down: rows.reduce((a, r) => a + r.health.down, 0),
      stale: rows.reduce((a, r) => a + r.health.stale, 0),
      breaching: rows.reduce((a, r) => a + r.health.breaching, 0),
      agentsOnline: rows.reduce((a, r) => a + r.agents.online, 0),
      agents: rows.reduce((a, r) => a + r.agents.total, 0),
      openEvents: sum('openEvents'),
    },
    generatedAt: Date.now(),
  };
}

export function overviewRouter(db) {
  const r = express.Router();
  r.get('/overview', requireAuth, (req, res) => res.json(buildOverview(db, req.user)));
  // 감사 로그(전 법인) — 검색 조건·커서는 audit.js auditFilter.
  r.get('/audit', requireCentralAdmin, (req, res) => {
    const { filter, error } = auditFilter(req.query);
    if (error) return res.status(400).json({ error: 'bad_request', message: error });
    res.json(searchAudit(db, null, filter, req.query.limit));
  });
  r.get('/audit/export.csv', requireCentralAdmin, (req, res) => {
    const { filter, error } = auditFilter(req.query);
    if (error) return res.status(400).json({ error: 'bad_request', message: error });
    sendAuditCsv(res, exportAudit(db, null, filter), 'audit-all');
  });
  r.get('/meta', requireAuth, (_req, res) => res.json({ deviceTypes: DEVICE_TYPES }));
  return r;
}

/** 지금 당번(법인별 표에 싣는다) — 없으면 null. 이름·표시 이름·출처·끝 시각만(연락처는 싣지 않는다). */
function onCallOut(db, corpId, at) {
  let c = null;
  try { c = currentOnCall(db, corpId, at); } catch { c = null; }
  if (!c) return null;
  const u = c.user || db.prepare('SELECT username, display_name AS displayName FROM users WHERE id = ?').get(c.userId) || null;
  return { username: u?.username ?? null, displayName: u?.displayName || null, source: c.source, until: c.until, valid: c.valid };
}
