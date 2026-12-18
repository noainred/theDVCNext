// SLO API — 전 법인 SLO 는 중앙 관리자, 법인 SLO 는 그 법인 관리자가 만든다. 조회는 조회 범위 법인만(전 법인 SLO 는 보이는 법인마다 계산).
import express from 'express';
import { requireAuth, readableCorpIds, canReadCorp, canManageCorp, isCentralAdmin } from '../auth/access.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, forbidden, reqStr, intId } from '../validate.js';
import { parseTagFilter } from '../tags.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { evaluateSlo, WINDOWS } from './slo.js';

const TYPES = DEVICE_TYPES;

const sloOut = (r) => ({
  id: r.id, corpId: r.corp_id, corpCode: r.corp_code || null, name: r.name, target: r.target, windowDays: r.window_days,
  deviceTypes: JSON.parse(r.device_types || '[]'), tagFilter: r.tag_filter, updatedBy: r.updated_by, updatedAt: r.updated_at,
});

function sloInput(b, cur) {
  const name = b.name === undefined && cur ? cur.name : reqStr(b.name, 100, 'name');
  const target = b.target === undefined && cur ? cur.target : Number(b.target);
  if (!Number.isFinite(target) || target < 50 || target >= 100) throw bad('목표(target)는 50 이상 100 미만(%)입니다. 예: 99.9');
  if (Math.round(target * 1000) !== target * 1000) throw bad('목표는 소수 셋째 자리까지입니다.');
  const windowDays = b.windowDays === undefined && cur ? cur.windowDays : Number(b.windowDays);
  if (!WINDOWS.includes(windowDays)) throw bad(`기간(windowDays)은 ${WINDOWS.join('·')}일 중 하나입니다.`);
  let deviceTypes = cur ? cur.deviceTypes : [];
  if (b.deviceTypes !== undefined) {
    if (!Array.isArray(b.deviceTypes)) throw bad('deviceTypes 는 배열이어야 합니다.');
    deviceTypes = [...new Set(b.deviceTypes.filter((t) => TYPES.includes(t)))];
  }
  let tagFilter = cur ? cur.tagFilter : '';
  if (b.tagFilter !== undefined) {
    tagFilter = typeof b.tagFilter === 'string' ? b.tagFilter.trim().replace(/\s+/g, ' ').slice(0, 200) : '';
    if (tagFilter) { const tf = parseTagFilter(tagFilter); if (tf.error) throw bad(`태그 범위: ${tf.error}`); }
  }
  return { name, target, windowDays, deviceTypes, tagFilter };
}

export function sloRouter(db) {
  const r = express.Router();
  r.use(requireAuth);
  const canEdit = (user, corpId) => (corpId === null ? isCentralAdmin(user) : canManageCorp(user, corpId));
  const all = () => db.prepare('SELECT s.*, c.code AS corp_code FROM slos s LEFT JOIN corporations c ON c.id = s.corp_id ORDER BY s.corp_id IS NOT NULL, c.code, s.name').all();
  const visibleCorps = (user) => {
    const ids = readableCorpIds(user);
    return db.prepare("SELECT id, code, name FROM corporations WHERE status = 'active' ORDER BY code").all().filter((c) => ids === null || ids.includes(c.id));
  };

  /** 목록 + 법인별 평가. ?corpId= 로 한 법인만. */
  r.get('/slos', wrap((req, res) => {
    const only = req.query.corpId ? intId(req.query.corpId, 'corpId') : null;
    if (only !== null && !canReadCorp(req.user, only)) throw notFound('corporation');
    const corps = visibleCorps(req.user).filter((c) => only === null || c.id === only);
    const at = now();
    const out = [];
    for (const row of all()) {
      if (row.corp_id !== null && !corps.some((c) => c.id === row.corp_id)) continue;
      const s = sloOut(row);
      const targets = row.corp_id === null ? corps : corps.filter((c) => c.id === row.corp_id);
      out.push({ ...s, canEdit: canEdit(req.user, s.corpId), results: targets.map((c) => ({ ...evaluateSlo(db, c.id, s, { at }), corpCode: c.code, corpName: c.name }))
        // 전 법인 SLO 는 대상 장비가 없는 법인을 뺀다(목록이 '자료 없음' 으로 채워지지 않게)
        .filter((x) => row.corp_id !== null || x.devices > 0) });
    }
    res.json(out);
  }));

  const readSlo = (req) => {
    const row = db.prepare('SELECT s.*, c.code AS corp_code FROM slos s LEFT JOIN corporations c ON c.id = s.corp_id WHERE s.id = ?').get(intId(req.params.id));
    if (!row || (row.corp_id !== null && !canReadCorp(req.user, row.corp_id))) throw notFound('slo');
    return row;
  };

  /** 상세 — 법인 하나(?corpId=, 법인 SLO 는 생략 가능)의 일별 가용률·장애 기여 장비. */
  r.get('/slos/:id(\\d+)', wrap((req, res) => {
    const row = readSlo(req);
    const corpId = row.corp_id ?? (req.query.corpId ? intId(req.query.corpId, 'corpId') : null);
    if (corpId === null) throw bad('전 법인 SLO 는 corpId 를 지정하세요.');
    if (!canReadCorp(req.user, corpId)) throw notFound('corporation');
    const c = db.prepare('SELECT code, name FROM corporations WHERE id = ?').get(corpId);
    if (!c) throw notFound('corporation');
    res.json({ ...sloOut(row), canEdit: canEdit(req.user, row.corp_id), result: { ...evaluateSlo(db, corpId, sloOut(row), { detail: true }), corpCode: c.code, corpName: c.name } });
  }));

  r.post('/slos', wrap((req, res) => {
    const b = req.body || {};
    const corpId = b.corpId === undefined || b.corpId === null || b.corpId === '' ? null : intId(b.corpId, 'corpId');
    if (corpId !== null && (!canReadCorp(req.user, corpId) || !db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(corpId))) throw notFound('corporation');
    if (!canEdit(req.user, corpId)) throw forbidden(corpId === null ? '전 법인 SLO 는 중앙 관리자만 만듭니다.' : '법인 SLO 는 그 법인 관리자만 만듭니다.');
    const x = sloInput(b, null);
    const info = db.prepare('INSERT INTO slos (corp_id, name, target, window_days, device_types, tag_filter, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(corpId, x.name, x.target, x.windowDays, JSON.stringify(x.deviceTypes), x.tagFilter, req.user.username, now());
    audit(db, req.user, 'slo.create', { corpId, target: x.name, detail: { target: x.target, windowDays: x.windowDays } });
    res.status(201).json(sloOut(db.prepare('SELECT s.*, c.code AS corp_code FROM slos s LEFT JOIN corporations c ON c.id = s.corp_id WHERE s.id = ?').get(info.lastInsertRowid)));
  }));

  const editable = (req) => {
    const row = readSlo(req);
    if (!canEdit(req.user, row.corp_id)) throw forbidden('이 SLO 를 고칠 권한이 없습니다.');
    return row;
  };
  r.patch('/slos/:id(\\d+)', wrap((req, res) => {
    const row = editable(req);
    const x = sloInput(req.body || {}, sloOut(row));
    db.prepare('UPDATE slos SET name = ?, target = ?, window_days = ?, device_types = ?, tag_filter = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(x.name, x.target, x.windowDays, JSON.stringify(x.deviceTypes), x.tagFilter, req.user.username, now(), row.id);
    audit(db, req.user, 'slo.update', { corpId: row.corp_id, target: x.name, detail: { target: x.target, windowDays: x.windowDays } });
    res.json(sloOut(db.prepare('SELECT s.*, c.code AS corp_code FROM slos s LEFT JOIN corporations c ON c.id = s.corp_id WHERE s.id = ?').get(row.id)));
  }));
  r.delete('/slos/:id(\\d+)', wrap((req, res) => {
    const row = editable(req);
    db.prepare('DELETE FROM slos WHERE id = ?').run(row.id);
    audit(db, req.user, 'slo.delete', { corpId: row.corp_id, target: row.name });
    res.json({ ok: true });
  }));
  return r;
}
