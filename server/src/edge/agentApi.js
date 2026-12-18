// 엣지 → 중앙 API (/api/agent/v1). 인증: Authorization: Agent <token>.
// 에이전트는 자기 법인 것만 받고 올린다 — 법인은 토큰에 묶인 corp_id 로 정하고, 요청 본문의 법인 값은 보지 않는다.
//
// 엣지가 보낸 것은 정제한다: 아는 필드만 · 객체만 · 개수 상한 · 문자열 수치는 수로 · 못 읽은 값은 null(0 아님) ·
// 엣지 시각은 수신 시각을 넘지 못하게 자른다 · 법인에 없는 장비 이름은 버리고 개수만 센다.
import express from 'express';
import { hashToken, TOKEN_PREFIX } from './agents.js';
import { policiesForCorp } from '../policy/store.js';
import { effectiveMonitoring, monitoringFor } from '../policy/engine.js';
import { pctOrNull, numOrNull } from '../numOrNull.js';
import { tx, now } from '../db.js';
import { applyEvents } from './events.js';
import { rollupWriter } from '../metrics/rollup.js';
import { colToTags } from '../tags.js';
import { wrap, bad, HttpError } from '../validate.js';

export const MAX_REPORT_DEVICES = 20000;
const STATES = new Set(['up', 'down', 'unknown']);
const AGENT_RE = /^Agent\s+(\S+)$/;

function agentAuth(db) {
  return (req, res, next) => {
    const m = typeof req.headers.authorization === 'string' ? req.headers.authorization.match(AGENT_RE) : null;
    const token = m && m[1].startsWith(TOKEN_PREFIX) && m[1].length <= 200 ? m[1] : null;
    const a = token ? db.prepare('SELECT * FROM edge_agents WHERE token_hash = ?').get(hashToken(token)) : null;
    if (!a || a.revoked) return res.status(401).json({ error: 'agent_unauthorized' });
    const c = db.prepare('SELECT * FROM corporations WHERE id = ?').get(a.corp_id);
    if (!c) return res.status(401).json({ error: 'agent_unauthorized' });
    const ver = String(req.headers['x-agent-version'] || '').slice(0, 32).replace(/[^\w.\-+]/g, '');
    db.prepare('UPDATE edge_agents SET last_seen_at = ?, last_ip = ?, last_version = ? WHERE id = ?')
      .run(now(), String(req.ip || '').slice(0, 64), ver, a.id);
    req.agent = a;
    req.agentCorp = c;
    next();
  };
}

/** 보고 본문 정제 — 순수 함수(테스트가 직접 부른다). */
export function sanitizeReport(body, knownNames, receivedAt) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('본문은 객체여야 합니다.');
  if (!Array.isArray(body.devices)) throw bad('devices 는 배열이어야 합니다.');
  if (body.devices.length > MAX_REPORT_DEVICES) throw bad(`devices 는 ${MAX_REPORT_DEVICES}개까지입니다.`);
  const at = numOrNull(body.collectedAt);
  // 엣지 시각은 수신 시각을 넘지 못한다(미래 시각으로 '항상 최신' 이 되는 것 방지). 1일 넘게 과거면 버리고 수신 시각.
  const observedAt = at === null || at > receivedAt || at < receivedAt - 86400000 ? receivedAt : Math.floor(at);
  const out = new Map();
  let unknownNames = 0;
  let invalid = 0;
  for (const d of body.devices) {
    if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.name !== 'string' || d.name.length > 128) { invalid += 1; continue; }
    if (!knownNames.has(d.name)) { unknownNames += 1; continue; }
    out.set(d.name, {
      state: STATES.has(d.state) ? d.state : 'unknown',
      cpu: pctOrNull(d.cpu),
      memory: pctOrNull(d.memory),
      disk: pctOrNull(d.disk),
      detail: typeof d.detail === 'string' ? d.detail.slice(0, 200) : '',
    });
  }
  return { observedAt, items: out, unknownNames, invalid };
}

export function agentApiRouter(db) {
  const r = express.Router();
  r.use(agentAuth(db));

  /** 엣지가 내려받는 설정 — 법인·데이터센터·장비 목록과 중앙 감시 설정. */
  r.get('/config', (req, res) => {
    const c = req.agentCorp;
    const policies = policiesForCorp(db, c.id);
    const dcs = db.prepare('SELECT id, code, name FROM datacenters WHERE corp_id = ? ORDER BY code').all(c.id);
    const dcCode = new Map(dcs.map((d) => [d.id, d.code]));
    const devices = db.prepare("SELECT name, type, mgmt_address, datacenter_id, tags FROM devices WHERE corp_id = ? AND status != 'retired' ORDER BY name").all(c.id)
      .map((d) => ({ name: d.name, type: d.type, mgmtAddress: d.mgmt_address, datacenter: dcCode.get(d.datacenter_id), tags: colToTags(d.tags) }));
    res.json({
      corp: { code: c.code, name: c.name, status: c.status },
      agent: { name: req.agent.name },
      datacenters: dcs.map((d) => ({ code: d.code, name: d.name })),
      devices,
      monitoring: effectiveMonitoring(policies),
      policies: policies.filter((p) => p.enabled).map((p) => ({ id: p.id, name: p.name, type: p.type, version: p.version })),
      serverTime: now(),
    });
  });

  /** 상태 보고 — 장비별 최신 상태를 한 트랜잭션으로 갱신한다. */
  r.post('/report', wrap((req, res) => {
    const c = req.agentCorp;
    if (c.status !== 'active') throw new HttpError(409, 'conflict', '비활성 법인입니다.');
    const receivedAt = now();
    const devRows = db.prepare('SELECT id, name, tags, status FROM devices WHERE corp_id = ?').all(c.id);
    const ids = new Map(devRows.map((d) => [d.name, d.id]));
    const devices = new Map(devRows.map((d) => [d.name, { id: d.id, tags: colToTags(d.tags), status: d.status }]));
    const rep = sanitizeReport(req.body, ids, receivedAt);
    const up = db.prepare(
      `INSERT INTO device_status (device_id, corp_id, state, cpu, memory, disk, detail, observed_at, received_at, agent_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET state = excluded.state, cpu = excluded.cpu, memory = excluded.memory, disk = excluded.disk,
         detail = excluded.detail, observed_at = excluded.observed_at, received_at = excluded.received_at, agent_id = excluded.agent_id
       WHERE excluded.observed_at >= device_status.observed_at`,
    );
    const counts = { up: 0, down: 0, unknown: 0 };
    const prevObs = new Map(db.prepare('SELECT device_id, observed_at FROM device_status WHERE corp_id = ?').all(c.id).map((r) => [r.device_id, r.observed_at]));
    const resolve = monitoringFor(policiesForCorp(db, c.id));
    let ev = { opened: 0, closed: 0, held: 0 };
    const addRollup = rollupWriter(db);
    let rolled = 0;
    tx(db, () => {
      for (const [name, s] of rep.items) {
        const id = ids.get(name);
        const changed = up.run(id, c.id, s.state, s.cpu, s.memory, s.disk, s.detail, rep.observedAt, receivedAt, req.agent.id).changes;
        // 더 새 관측일 때만 추이에 누적(같은 보고 재전송·늦게 온 옛 보고를 두 번 세지 않는다).
        // 같은 시각 재전송은 device_status 갱신은 되지만(>=) 추이에는 한 번만 — 이전 관측 시각과 비교한다.
        if (changed && (prevObs.get(id) ?? -1) < rep.observedAt) { addRollup(id, c.id, s, rep.observedAt); rolled += 1; }
        counts[s.state] += 1;
      }
      ev = applyEvents(db, c.id, rep.items, devices, resolve, rep.observedAt);
    });
    const summary = { accepted: rep.items.size, ...counts, sampled: rolled, eventsOpened: ev.opened, eventsClosed: ev.closed, eventsPending: ev.held, unknownNames: rep.unknownNames, invalid: rep.invalid, observedAt: rep.observedAt };
    db.prepare('UPDATE edge_agents SET last_report_at = ?, last_summary = ? WHERE id = ?').run(receivedAt, JSON.stringify(summary), req.agent.id);
    // 0건이어도 요약을 남긴다(무음 실패 금지 — 화면에서 '보고는 왔지만 맞는 장비가 없음' 을 볼 수 있게).
    if (!rep.items.size) console.warn(`[agent] ${c.code}/${req.agent.name}: 보고 0건 (모르는 이름 ${rep.unknownNames}, 형식 오류 ${rep.invalid})`);
    res.json(summary);
  }));

  return r;
}
