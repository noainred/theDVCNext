// 묶음 감시 API — 정책 › 묶음 감시.
//   GET    /api/group-monitors            목록(볼 수 있는 것) + 울리는 묶음 + 만들 수 있는 범위
//   GET    /api/group-monitors/alerts     울리는 묶음만(현황 카드)
//   POST   /api/group-monitors/preview    저장 전 미리보기(지금 값·지난 24시간에 울렸을 횟수 — 추정)
//   POST   /api/group-monitors · PATCH/DELETE /api/group-monitors/:id
//   전 법인 감시는 중앙 관리자, 법인 감시는 그 법인 관리자가 고친다(canEditScopedRule). 볼 수 없는 법인 감시는 404.
import express from 'express';
import { requireAuth, readableCorpIds, canReadCorp, canEditScopedRule, isCentralAdmin, canManageCorp } from '../auth/access.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { wrap, bad, notFound, forbidden, conflict, reqStr, oneOf, intId } from '../validate.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { UNIT } from '../metrics/explore.js';
import { monitorOut, previewMonitor, activeAlerts, conditionText, BYS, MIN_FOR, MAX_FOR, MAX_MONITORS } from './groupMonitors.js';

const SELECT = `SELECT m.*, c.code AS corp_code, u.username AS created_by_name FROM group_monitors m
  LEFT JOIN corporations c ON c.id = m.corp_id LEFT JOIN users u ON u.id = m.created_by`;

/** 입력 검증 — cur 가 있으면 보낸 필드만 바꾼다. 알 수 없는 필드는 버린다. */
export function monitorInput(b, cur) {
  const pick = (k, f) => (b[k] === undefined && cur ? cur[k] : f(b[k]));
  const x = {
    name: pick('name', (v) => reqStr(v, 60, 'name')),
    metric: pick('metric', (v) => oneOf(v, Object.keys(UNIT), 'metric', 'cpu')),
    by: pick('by', (v) => oneOf(v, BYS, 'by', 'datacenter')),
    agg: pick('agg', (v) => oneOf(v, ['avg', 'max'], 'agg', 'avg')),
    op: pick('op', (v) => oneOf(v, ['>', '<'], 'op', '>')),
    threshold: pick('threshold', (v) => {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
      if (!Number.isFinite(n) || Math.abs(n) > 1e9) throw bad('임계(threshold)는 숫자여야 합니다.');
      return Math.round(n * 100) / 100;
    }),
    forMinutes: pick('forMinutes', (v) => {
      const n = v === undefined ? 15 : Number(v);
      if (!Number.isInteger(n) || n < MIN_FOR || n > MAX_FOR || n % 5 !== 0) throw bad(`지속 시간(forMinutes)은 ${MIN_FOR}~${MAX_FOR}분, 5분 단위입니다.`);
      return n;
    }),
    type: pick('type', (v) => (v === undefined || v === null || v === '' ? '' : oneOf(v, DEVICE_TYPES, 'type'))),
    enabled: pick('enabled', (v) => {
      if (v === undefined) return true;
      if (typeof v !== 'boolean') throw bad('enabled 는 true/false 입니다.');
      return v;
    }),
  };
  return x;
}

export function groupMonitorRouter(db) {
  const r = express.Router();
  r.use('/group-monitors', requireAuth);
  const visible = (user, row) => row.corp_id === null || canReadCorp(user, row.corp_id);
  const read = (req) => {
    const row = db.prepare(`${SELECT} WHERE m.id = ?`).get(intId(req.params.id));
    if (!row || !visible(req.user, row)) throw notFound('group_monitor');
    return row;
  };
  const editable = (req) => {
    const row = read(req);
    if (!canEditScopedRule(req.user, row.corp_id)) throw forbidden(row.corp_id === null ? '전 법인 묶음 감시는 중앙 관리자만 고칩니다.' : '법인 묶음 감시는 그 법인 관리자만 고칩니다.');
    return row;
  };
  const corpIdOf = (v, user) => {
    if (v === undefined || v === null || v === '') return null;
    const id = intId(v, 'corpId');
    if (!canReadCorp(user, id) || !db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(id)) throw notFound('corporation');
    return id;
  };

  r.get('/group-monitors', wrap((req, res) => {
    const ids = readableCorpIds(req.user);
    const monitors = db.prepare(`${SELECT} ORDER BY m.corp_id IS NOT NULL, c.code, m.name`).all().filter((row) => visible(req.user, row))
      .map((row) => ({ ...monitorOut(row), condition: conditionText(monitorOut(row)), canEdit: canEditScopedRule(req.user, row.corp_id) }));
    const alerts = activeAlerts(db, ids).filter((a) => monitors.some((m) => m.id === a.monitorId));
    const corps = db.prepare('SELECT id FROM corporations ORDER BY code').all().map((c) => c.id).filter((id) => canManageCorp(req.user, id));
    res.json({ canCreate: { all: isCentralAdmin(req.user), corpIds: corps }, monitors, alerts });
  }));

  r.get('/group-monitors/alerts', wrap((req, res) => {
    const ids = readableCorpIds(req.user);
    const shown = new Set(db.prepare('SELECT id, corp_id FROM group_monitors').all().filter((row) => visible(req.user, row)).map((row) => row.id));
    res.json(activeAlerts(db, ids).filter((a) => shown.has(a.monitorId)));
  }));

  r.post('/group-monitors/preview', wrap((req, res) => {
    const b = req.body || {};
    const corpId = corpIdOf(b.corpId, req.user);
    const x = monitorInput({ name: 'preview', ...b }, null);
    res.json({ condition: conditionText(x), unit: UNIT[x.metric], ...previewMonitor(db, { ...x, corpId }, readableCorpIds(req.user)) });
  }));

  r.post('/group-monitors', wrap((req, res) => {
    const b = req.body || {};
    const corpId = corpIdOf(b.corpId, req.user);
    if (!canEditScopedRule(req.user, corpId)) throw forbidden(corpId === null ? '전 법인 묶음 감시는 중앙 관리자만 만듭니다.' : '법인 묶음 감시는 그 법인 관리자만 만듭니다.');
    const x = monitorInput(b, null);
    if (db.prepare('SELECT COUNT(*) AS n FROM group_monitors').get().n >= MAX_MONITORS) throw conflict(`묶음 감시는 ${MAX_MONITORS}개까지입니다.`);
    const t = now();
    const id = db.prepare(`INSERT INTO group_monitors (corp_id, name, metric, by_kind, agg, op, threshold, for_minutes, type_filter, enabled, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(corpId, x.name, x.metric, x.by, x.agg, x.op, x.threshold, x.forMinutes, x.type, x.enabled ? 1 : 0, req.user.id ?? null, t, t).lastInsertRowid;
    audit(db, req.user, 'groupmon.create', { corpId, target: x.name, detail: { condition: conditionText(x), by: x.by, type: x.type } });
    const row = db.prepare(`${SELECT} WHERE m.id = ?`).get(id);
    res.status(201).json({ ...monitorOut(row), condition: conditionText(monitorOut(row)), canEdit: true });
  }));

  r.patch('/group-monitors/:id(\\d+)', wrap((req, res) => {
    const row = editable(req);
    const cur = monitorOut(row);
    const x = monitorInput(req.body || {}, cur);
    // 묶는 방법·지표·값·범위가 바뀌거나 끄면 울리던 묶음은 알림 없이 지운다(다른 감시가 된 셈) — 임계·지속 시간만 바뀌면 다음 판정이 정한다.
    const reshaped = x.metric !== cur.metric || x.by !== cur.by || x.agg !== cur.agg || x.type !== cur.type || !x.enabled;
    tx(db, () => {
      db.prepare('UPDATE group_monitors SET name = ?, metric = ?, by_kind = ?, agg = ?, op = ?, threshold = ?, for_minutes = ?, type_filter = ?, enabled = ?, updated_at = ? WHERE id = ?')
        .run(x.name, x.metric, x.by, x.agg, x.op, x.threshold, x.forMinutes, x.type, x.enabled ? 1 : 0, now(), row.id);
      if (reshaped) db.prepare('DELETE FROM group_monitor_states WHERE monitor_id = ?').run(row.id);
    });
    audit(db, req.user, 'groupmon.update', { corpId: row.corp_id, target: x.name, detail: { condition: conditionText(x), enabled: x.enabled } });
    const out = db.prepare(`${SELECT} WHERE m.id = ?`).get(row.id);
    res.json({ ...monitorOut(out), condition: conditionText(monitorOut(out)), canEdit: true });
  }));

  r.delete('/group-monitors/:id(\\d+)', wrap((req, res) => {
    const row = editable(req);
    db.prepare('DELETE FROM group_monitors WHERE id = ?').run(row.id);
    audit(db, req.user, 'groupmon.delete', { corpId: row.corp_id, target: row.name });
    res.json({ ok: true });
  }));
  return r;
}
