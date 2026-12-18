// 엣지 현황(전 법인) — 연결 상태·버전 분포·뒤처진 버전, 그리고 끊김/복구 알림.
//   '최신 버전' 은 중앙이 따로 정하지 않고, 폐기되지 않은 엣지가 보고한 버전 중 가장 높은 것으로 본다(추정 기준 — 화면에 그렇게 밝힌다).
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { listAgents } from './agents.js';
import { policiesForCorp } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { agentOnline } from './health.js';
import { enqueueAgent } from '../notify/notify.js';
import { now } from '../db.js';

/** '1.2.10' 같은 점 구분 숫자 비교. 숫자가 아닌 조각은 0. */
export function cmpVersion(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

export function edgeFleet(db, user, t = now()) {
  const ids = readableCorpIds(user);
  const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
  const rows = [];
  for (const c of corps) for (const a of listAgents(db, c.id, t)) if (!a.revoked) rows.push({ ...a, corpCode: c.code, corpName: c.name });
  const versions = {};
  for (const a of rows) if (a.lastVersion) versions[a.lastVersion] = (versions[a.lastVersion] || 0) + 1;
  const latest = Object.keys(versions).sort(cmpVersion).pop() || null;
  for (const a of rows) a.outdated = !!(latest && a.lastVersion && cmpVersion(a.lastVersion, latest) < 0);
  return {
    latest, versions,
    total: rows.length, online: rows.filter((a) => a.online).length,
    neverSeen: rows.filter((a) => !a.lastSeenAt).length, outdated: rows.filter((a) => a.outdated).length,
    rows: rows.sort((a, b) => Number(a.online) - Number(b.online) || a.corpCode.localeCompare(b.corpCode) || a.name.localeCompare(b.name)),
  };
}

/** 1분마다 — 접속한 적 있는 엣지가 끊기면 한 번, 다시 붙으면 한 번 알린다. */
export function refreshAgentAlerts(db, t = now()) {
  const rows = db.prepare(`SELECT a.*, c.code AS corp_code FROM edge_agents a JOIN corporations c ON c.id = a.corp_id
    WHERE a.revoked = 0 AND a.last_seen_at IS NOT NULL`).all();
  const mon = new Map();
  const set = db.prepare('UPDATE edge_agents SET offline_notified = ? WHERE id = ?');
  let n = 0;
  for (const a of rows) {
    if (!mon.has(a.corp_id)) mon.set(a.corp_id, effectiveMonitoring(policiesForCorp(db, a.corp_id)));
    const online = agentOnline(a.last_seen_at, mon.get(a.corp_id), t);
    const info = { id: a.id, name: a.name, corpCode: a.corp_code, lastSeenAt: a.last_seen_at, version: a.last_version };
    if (!online && !a.offline_notified) { set.run(1, a.id); enqueueAgent(db, a.corp_id, 'open', info, t); n += 1; }
    else if (online && a.offline_notified) { set.run(0, a.id); enqueueAgent(db, a.corp_id, 'close', info, t); n += 1; }
  }
  return n;
}

export function fleetRouter(db) {
  const r = express.Router();
  r.get('/agents', requireAuth, (req, res) => res.json(edgeFleet(db, req.user)));
  return r;
}
