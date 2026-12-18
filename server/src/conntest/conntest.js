// 수집 연결 시험 — 법인 관리자·운영자가 장비 화면에서 요청 → 그 법인 엣지가 가져가 실행(edge/conntest.js) → 단계별 요약을 돌려준다.
//   요청이 법인 밖으로 나가지 않는다: 시험은 법인 엣지에서 돌고, 중앙에는 단계 요약만 온다.
//   상태: pending(엣지가 아직 안 가져감) · running(가져감) · done · expired(10분 안에 결과 없음 — 엣지가 꺼져 있을 가능성).
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, intId, notFound, forbidden, conflict } from '../validate.js';

export const EXPIRE_MS = 10 * 60 * 1000;
const REPICK_MS = 2 * 60 * 1000; // 가져갔지만 결과가 없으면 2분 뒤 다른 엣지가 다시 가져갈 수 있다
const MAX_OPEN_PER_CORP = 20;
export const STEPS = ['address', 'dns', 'tcp', 'tls', 'login', 'agent'];
export const STEP_STATUS = ['ok', 'warn', 'fail', 'skip'];
export const CAUSES = ['config', 'dns', 'refused', 'timeout', 'network', 'tls', 'auth', 'permission', 'other'];

function stateOf(r, t) {
  if (r.finished_at) return 'done';
  if (t - r.requested_at > EXPIRE_MS) return 'expired';
  return r.picked_at ? 'running' : 'pending';
}

export function testOut(r, t = now()) {
  let result = null;
  try { result = r.result ? JSON.parse(r.result) : null; } catch { result = null; }
  return { id: r.id, deviceId: r.device_id, state: stateOf(r, t), requestedAt: r.requested_at, requestedBy: r.requested_by_name || null,
    pickedAt: r.picked_at, finishedAt: r.finished_at, agent: r.agent_name || null, steps: result?.steps || [], cause: result?.cause || '' };
}

/** 엣지가 보낸 결과 정제 — 아는 단계·상태·원인만, 문자열은 자르고 시간은 수로. */
export function sanitizeResult(body) {
  const steps = (Array.isArray(body?.steps) ? body.steps : []).slice(0, 8).filter((x) => x && typeof x === 'object' && STEPS.includes(x.step) && STEP_STATUS.includes(x.status))
    .map((x) => {
      const ms = Number(x.ms);
      return { step: x.step, status: x.status, detail: typeof x.detail === 'string' ? x.detail.slice(0, 200) : '',
        ms: x.ms !== null && x.ms !== undefined && Number.isFinite(ms) && ms >= 0 && ms <= 600000 ? Math.round(ms) : null,
        cause: CAUSES.includes(x.cause) ? x.cause : '' };
    });
  const cause = CAUSES.includes(body?.cause) ? body.cause : (steps.find((x) => x.status === 'fail')?.cause || '');
  return { steps, cause };
}

/** 엣지용 — 이 법인의 열린 요청을 최대 5건 가져간다(가져간 표시). */
export function claimTests(db, corpId, agentId, t = now()) {
  const rows = db.prepare(`SELECT c.id, d.name, d.type, d.mgmt_address FROM conn_tests c JOIN devices d ON d.id = c.device_id
    WHERE c.corp_id = ? AND c.finished_at IS NULL AND c.requested_at > ? AND (c.picked_at IS NULL OR c.picked_at < ?) ORDER BY c.id LIMIT 5`)
    .all(corpId, t - EXPIRE_MS, t - REPICK_MS);
  const mark = db.prepare('UPDATE conn_tests SET picked_at = ?, agent_id = ? WHERE id = ?');
  for (const r of rows) mark.run(t, agentId, r.id);
  return rows.map((r) => ({ id: r.id, device: { name: r.name, type: r.type, mgmtAddress: r.mgmt_address } }));
}

/** 엣지용 — 결과 저장. 다른 법인 요청·이미 끝난 요청은 404/409. */
export function finishTest(db, corpId, agentId, id, body, t = now()) {
  const r = db.prepare('SELECT * FROM conn_tests WHERE id = ? AND corp_id = ?').get(id, corpId);
  if (!r) return { status: 404 };
  if (r.finished_at) return { status: 409 };
  db.prepare('UPDATE conn_tests SET finished_at = ?, agent_id = ?, result = ? WHERE id = ?').run(t, agentId, JSON.stringify(sanitizeResult(body)), id);
  return { status: 200 };
}

const LIST_SQL = `SELECT c.*, u.username AS requested_by_name, a.name AS agent_name FROM conn_tests c
  LEFT JOIN users u ON u.id = c.requested_by LEFT JOIN edge_agents a ON a.id = c.agent_id`;

export function connTestRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  const device = (req) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT id, name FROM devices WHERE id = ? AND corp_id = ?').get(intId(req.params.deviceId), c.id);
    if (!d) throw notFound('device');
    return { c, d };
  };
  r.get('/:corpId/devices/:deviceId/conn-tests', wrap((req, res) => {
    const { d } = device(req);
    const t = now();
    res.json(db.prepare(`${LIST_SQL} WHERE c.device_id = ? ORDER BY c.id DESC LIMIT 10`).all(d.id).map((x) => testOut(x, t)));
  }));
  r.post('/:corpId/devices/:deviceId/conn-tests', wrap((req, res) => {
    const { c, d } = device(req);
    if (!canManageDevices(req.user, c.id)) throw forbidden('연결 시험은 그 법인의 관리자·운영자만 요청할 수 있습니다.');
    const t = now();
    const open = db.prepare('SELECT id FROM conn_tests WHERE device_id = ? AND finished_at IS NULL AND requested_at > ?').get(d.id, t - EXPIRE_MS);
    if (open) throw conflict('이 장비의 연결 시험이 이미 진행 중입니다.');
    if (db.prepare('SELECT COUNT(*) AS n FROM conn_tests WHERE corp_id = ? AND finished_at IS NULL AND requested_at > ?').get(c.id, t - EXPIRE_MS).n >= MAX_OPEN_PER_CORP) {
      throw conflict(`법인에 진행 중인 시험이 ${MAX_OPEN_PER_CORP}건입니다. 잠시 뒤 다시 요청하세요.`);
    }
    const id = db.prepare('INSERT INTO conn_tests (corp_id, device_id, requested_by, requested_at) VALUES (?, ?, ?, ?)').run(c.id, d.id, req.user.id, t).lastInsertRowid;
    audit(db, req.user, 'device.conn_test', { corpId: c.id, target: d.name });
    const agents = db.prepare('SELECT COUNT(*) AS n FROM edge_agents WHERE corp_id = ? AND revoked = 0 AND last_seen_at > ?').get(c.id, t - 15 * 60000).n;
    res.status(201).json({ ...testOut(db.prepare(`${LIST_SQL} WHERE c.id = ?`).get(id), t), onlineAgents: agents });
  }));
  return r;
}
