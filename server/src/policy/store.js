// 정책 조회 — DB 행을 엔진이 쓰는 모양으로 바꾼다.

export function rowToPolicy(row, targets = []) {
  let rules = {};
  try { rules = JSON.parse(row.rules); } catch { rules = {}; }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    description: row.description,
    enforcement: row.enforcement,
    rules,
    targetAll: !!row.target_all,
    targetCorpIds: targets,
    enabled: !!row.enabled,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function targetsOf(db, policyId) {
  return db.prepare('SELECT corp_id FROM policy_targets WHERE policy_id = ? ORDER BY corp_id').all(policyId).map((r) => r.corp_id);
}

export function getPolicy(db, id) {
  const row = db.prepare('SELECT * FROM policies WHERE id = ?').get(id);
  return row ? rowToPolicy(row, targetsOf(db, row.id)) : null;
}

export function listPolicies(db) {
  const rows = db.prepare('SELECT * FROM policies ORDER BY id').all();
  const targets = new Map();
  for (const t of db.prepare('SELECT policy_id, corp_id FROM policy_targets ORDER BY corp_id').all()) {
    if (!targets.has(t.policy_id)) targets.set(t.policy_id, []);
    targets.get(t.policy_id).push(t.corp_id);
  }
  return rows.map((r) => rowToPolicy(r, targets.get(r.id) || []));
}

/** 법인에 적용되는 정책(활성 여부 무관 — 평가 시 엔진이 enabled 를 본다). */
export function policiesForCorp(db, corpId, all = listPolicies(db)) {
  const cid = Number(corpId);
  return all.filter((p) => p.targetAll || p.targetCorpIds.includes(cid));
}
