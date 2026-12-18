// 엣지 에이전트 등록부 — 법인마다 엣지 서버(에이전트)를 두고, 중앙이 발급한 토큰으로 중앙과 통신한다.
//   발급·폐기: central_admin 만(사용자·자격증명 관리는 중앙 전용 규칙과 같다)
//   목록 조회: 그 법인을 볼 수 있는 사용자
// 토큰은 발급 응답에서 한 번만 보여 주고 DB 에는 SHA-256 해시만 둔다.
import crypto from 'node:crypto';
import express from 'express';
import { requireAuth, requireCentralAdmin } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { policiesForCorp } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { agentOnline } from './health.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, notFound, reqStr, intId, mapUnique, conflict } from '../validate.js';

export const TOKEN_PREFIX = 'dvce_';
export const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function agentOut(a, monitoring, t) {
  let summary = null;
  try { summary = a.last_summary ? JSON.parse(a.last_summary) : null; } catch { summary = null; }
  return {
    id: a.id, corpId: a.corp_id, name: a.name, revoked: !!a.revoked, createdAt: a.created_at,
    lastSeenAt: a.last_seen_at, lastReportAt: a.last_report_at, lastIp: a.last_ip, lastVersion: a.last_version,
    lastSummary: summary, online: !a.revoked && agentOnline(a.last_seen_at, monitoring, t),
  };
}

export function listAgents(db, corpId, t = now()) {
  const monitoring = effectiveMonitoring(policiesForCorp(db, corpId));
  return db.prepare('SELECT * FROM edge_agents WHERE corp_id = ? ORDER BY name').all(corpId).map((a) => agentOut(a, monitoring, t));
}

export function agentsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/:corpId/agents', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    res.json(listAgents(db, c.id));
  }));

  r.post('/:corpId/agents', requireCentralAdmin, wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const name = reqStr(req.body?.name, 64, 'name');
    const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    let info;
    try {
      info = db.prepare('INSERT INTO edge_agents (corp_id, name, token_hash, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(c.id, name, hashToken(token), req.user.id, now());
    } catch (e) { mapUnique(e, '이 법인에 같은 이름의 엣지가 있습니다.'); }
    audit(db, req.user, 'agent.create', { corpId: c.id, target: name });
    const a = db.prepare('SELECT * FROM edge_agents WHERE id = ?').get(info.lastInsertRowid);
    res.status(201).json({ ...agentOut(a, null, now()), token });
  }));

  r.post('/:corpId/agents/:id/revoke', requireCentralAdmin, wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const a = db.prepare('SELECT * FROM edge_agents WHERE id = ? AND corp_id = ?').get(intId(req.params.id), c.id);
    if (!a) throw notFound('agent');
    if (a.revoked) throw conflict('이미 폐기된 토큰입니다.');
    db.prepare('UPDATE edge_agents SET revoked = 1 WHERE id = ?').run(a.id);
    audit(db, req.user, 'agent.revoke', { corpId: c.id, target: a.name });
    res.json({ ok: true });
  }));

  return r;
}
