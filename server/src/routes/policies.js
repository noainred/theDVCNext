// 중앙 정책 — central_admin 이 만들고 법인에 내린다. 조회는 중앙 역할 전체.
// 정책을 고치면 version 이 올라가고, 법인은 새 버전을 다시 확인(ack)해야 한다.
import express from 'express';
import { previewMonitoring } from '../policy/preview.js';
import { requireCentral, requireCentralAdmin } from '../auth/access.js';
import { POLICY_TYPES, ENFORCEMENTS, normalizeRules } from '../policy/engine.js';
import { listPolicies, getPolicy } from '../policy/store.js';
import { audit } from '../audit.js';
import { tx, now } from '../db.js';
import { wrap, bad, notFound, reqStr, optStr, oneOf, intId } from '../validate.js';

function targetsInput(db, b) {
  const targetAll = b.targetAll === undefined ? true : b.targetAll === true;
  if (targetAll) return { targetAll, corpIds: [] };
  if (!Array.isArray(b.targetCorpIds) || !b.targetCorpIds.length) throw bad('대상 법인(targetCorpIds)을 하나 이상 고르거나 전 법인(targetAll)으로 지정하세요.');
  const corpIds = [...new Set(b.targetCorpIds.map((x) => intId(x, 'targetCorpIds')))];
  for (const id of corpIds) if (!db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(id)) throw bad(`법인 ${id} 가 없습니다.`);
  return { targetAll, corpIds };
}

function writeTargets(db, policyId, corpIds) {
  db.prepare('DELETE FROM policy_targets WHERE policy_id = ?').run(policyId);
  const ins = db.prepare('INSERT INTO policy_targets (policy_id, corp_id) VALUES (?, ?)');
  for (const id of corpIds) ins.run(policyId, id);
}

export function policiesRouter(db) {
  const r = express.Router();

  r.get('/', requireCentral, (_req, res) => res.json(listPolicies(db)));

  /** 감시 정책 미리보기 — 발행 전, 이 설정이면 지금·지난 7일 얼마나 울리는지(policy/preview.js). 읽기만 하므로 중앙 조회자도. */
  r.post('/preview', requireCentral, wrap((req, res) => {
    const b = req.body || {};
    const nr = normalizeRules('monitoring', b.rules);
    if (nr.error) throw bad(nr.error);
    const { targetAll, corpIds } = targetsInput(db, b);
    const ids = targetAll ? db.prepare("SELECT id FROM corporations WHERE status = 'active'").all().map((c) => c.id) : corpIds;
    res.json(previewMonitoring(db, nr.rules, ids));
  }));

  r.post('/', requireCentralAdmin, wrap((req, res) => {
    const b = req.body || {};
    const type = oneOf(b.type, POLICY_TYPES, 'type');
    const nr = normalizeRules(type, b.rules);
    if (nr.error) throw bad(nr.error);
    const enforcement = type === 'monitoring' ? 'audit' : oneOf(b.enforcement, ENFORCEMENTS, 'enforcement', 'audit');
    const { targetAll, corpIds } = targetsInput(db, b);
    const t = now();
    const id = tx(db, () => {
      const info = db.prepare(
        `INSERT INTO policies (name, type, description, enforcement, rules, target_all, enabled, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      ).run(reqStr(b.name, 100, 'name'), type, optStr(b.description, 1000, 'description') || '', enforcement,
        JSON.stringify(nr.rules), targetAll ? 1 : 0, b.enabled === false ? 0 : 1, req.user.id, t, t);
      const pid = Number(info.lastInsertRowid);
      writeTargets(db, pid, corpIds);
      return pid;
    });
    const p = getPolicy(db, id);
    audit(db, req.user, 'policy.create', { target: p.name, detail: { type, enforcement, targetAll, corpIds, rules: nr.rules } });
    res.status(201).json(p);
  }));

  r.patch('/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = getPolicy(db, intId(req.params.id));
    if (!cur) throw notFound('policy');
    const b = req.body || {};
    let rules = cur.rules;
    if (b.rules !== undefined) {
      const nr = normalizeRules(cur.type, b.rules);
      if (nr.error) throw bad(nr.error);
      rules = nr.rules;
    }
    const enforcement = cur.type === 'monitoring' ? 'audit'
      : (b.enforcement === undefined ? cur.enforcement : oneOf(b.enforcement, ENFORCEMENTS, 'enforcement'));
    const targets = b.targetAll === undefined && b.targetCorpIds === undefined
      ? { targetAll: cur.targetAll, corpIds: cur.targetCorpIds }
      : targetsInput(db, { targetAll: b.targetAll ?? false, targetCorpIds: b.targetCorpIds });
    const name = b.name === undefined ? cur.name : reqStr(b.name, 100, 'name');
    const description = optStr(b.description, 1000, 'description') ?? cur.description;
    const enabled = b.enabled === undefined ? cur.enabled : b.enabled === true;
    tx(db, () => {
      db.prepare(
        `UPDATE policies SET name = ?, description = ?, enforcement = ?, rules = ?, target_all = ?, enabled = ?,
                version = version + 1, updated_at = ? WHERE id = ?`,
      ).run(name, description, enforcement, JSON.stringify(rules), targets.targetAll ? 1 : 0, enabled ? 1 : 0, now(), cur.id);
      writeTargets(db, cur.id, targets.corpIds);
    });
    const p = getPolicy(db, cur.id);
    audit(db, req.user, 'policy.update', { target: p.name, detail: { version: p.version, enforcement, enabled, targets, rules } });
    res.json(p);
  }));

  r.delete('/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = getPolicy(db, intId(req.params.id));
    if (!cur) throw notFound('policy');
    db.prepare('DELETE FROM policies WHERE id = ?').run(cur.id);
    audit(db, req.user, 'policy.delete', { target: cur.name });
    res.json({ ok: true });
  }));

  return r;
}
