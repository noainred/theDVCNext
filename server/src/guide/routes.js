// 장애 대응 가이드 — 이벤트 하나에 대해 '지금 무엇을 볼지' 를 모아 준다(외부 전송 없음).
//
//   GET  /api/corps/:corpId/events/:id/guide   기본 가이드 + 운영 가이드(중앙·법인) + 상황 사실 + 비슷한 과거 조치
//   POST /api/corps/:corpId/events/:id/notes   조치 기록 남기기 — 그 법인 관리자·운영자만
//   GET/POST/PATCH/DELETE /api/runbooks        운영 가이드 — 전 법인용은 중앙 관리자, 법인용은 그 법인 관리자
//
// 비슷한 과거 조치는 볼 수 있는 법인의 기록만 보인다(다른 법인 기록이 새지 않게).
import express from 'express';
import { requireAuth, readableCorpIds, canManageDevices, canManageCorp, canReadCorp, isCentralAdmin } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { eventOut } from '../routes/events.js';
import { analyzeIncident } from '../incident/incidents.js';
import { activeDowntimes, muteOf } from '../monitor/downtime.js';
import { vcMaintMutedIds } from '../hostmaint/hostmaint.js';
import { ancestors } from '../dependency/dependency.js';
import { DEVICE_TYPES } from '../policy/engine.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, forbidden, intId, reqStr, optStr } from '../validate.js';
import { builtinGuides, GUIDE_KINDS } from './templates.js';
import { KIND_LABEL } from '../edge/events.js';
import { busyVms, BUSY_KINDS } from '../vms/busy.js';
import { hwLogsOf } from '../compute/server.js';
import { bmcNewSigs, logSig } from '../hwlog/bmcNew.js';

const DAY = 86400000;
const MAX_STEPS = 30;

const SELECT = `SELECT e.*, d.name AS device_name, d.type AS device_type, d.tags AS dtags, d.datacenter_id AS dc_id, d.status AS dstatus, c.code AS corp_code, u.username AS acked_by_name
  FROM events e JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id LEFT JOIN users u ON u.id = e.acked_by`;

const noteOut = (n) => ({ id: n.id, corpId: n.corp_id, eventId: n.event_id, deviceId: n.device_id, deviceName: n.device_name, deviceType: n.device_type, kind: n.kind, text: n.text, by: n.username, at: n.created_at });
const rbOut = (r) => ({ id: r.id, corpId: r.corp_id, corpCode: r.corp_code ?? null, kind: r.kind, kindLabel: KIND_LABEL[r.kind] || r.kind, deviceType: r.device_type || null, tagFilter: r.tag_filter || '', title: r.title, steps: r.steps.split('\n').filter(Boolean), updatedBy: r.updated_by, updatedAt: r.updated_at });

/** 이벤트 + 장비 상황 → 사실 목록(판단 재료). 추정은 추정이라고 적는다. */
function facts(db, e, t) {
  const out = [];
  const since30 = t - 30 * DAY;
  const same = db.prepare('SELECT started_at, ended_at FROM events WHERE device_id = ? AND kind = ? AND started_at >= ? AND id != ?').all(e.device_id, e.kind, since30, e.id);
  if (same.length) {
    const closed = same.filter((x) => x.ended_at);
    const avg = closed.length ? closed.reduce((a, x) => a + (x.ended_at - x.started_at), 0) / closed.length : null;
    out.push({ tone: same.length >= 3 ? 'warn' : '', text: `이 장비에서 같은 이벤트가 지난 30일 ${same.length}번 더 있었습니다${avg !== null ? ` (평균 ${Math.max(1, Math.round(avg / 60000))}분 지속)` : ''}.` });
  } else out.push({ tone: '', text: '이 장비에서 지난 30일 동안 처음 난 이벤트입니다.' });
  const day = same.filter((x) => x.started_at >= t - DAY).length;
  if (day >= 3 && e.kind !== 'stale') out.push({ tone: 'warn', text: `24시간 안에 ${day + 1}번 열렸습니다 — 깜빡임이면 감시 정책의 지속 시간(forMinutes)을 검토하세요.` });
  const others = db.prepare('SELECT COUNT(DISTINCT e.device_id) n FROM events e JOIN devices d ON d.id = e.device_id WHERE e.corp_id = ? AND d.datacenter_id = ? AND e.ended_at IS NULL AND e.device_id != ?').get(e.corp_id, e.dc_id, e.device_id).n;
  if (others) out.push({ tone: others >= 3 ? 'warn' : '', text: `같은 데이터센터에서 지금 열린 이벤트가 있는 장비가 ${others}대 더 있습니다.` });
  if (e.incident_id) {
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(e.incident_id);
    if (inc) {
      const h = analyzeIncident(db, inc).hypotheses[0];
      out.push({ tone: '', text: `사건 #${inc.id} 에 묶여 있습니다${h ? ` — 원인 후보(추정): ${h.title}` : ''}.`, href: `#/corps/${e.corp_id}/incidents/${inc.id}` });
    }
  }
  const mute = muteOf({ id: e.device_id, tags: colToTags(e.dtags), status: e.dstatus, ancestors: ancestors(db, e.device_id), vcMaint: vcMaintMutedIds(db, e.corp_id, t).has(e.device_id) }, activeDowntimes(db, e.corp_id, t));
  if (mute) out.push({ tone: '', text: mute.vcMaint ? 'vCenter 유지보수 모드라 알림은 보내지 않습니다(설정에서 끌 수 있습니다).' : '지금 점검 시간(무음)입니다 — 알림은 보내지 않습니다.' });
  if (e.kind.startsWith('breach:')) {
    const m = e.kind.slice(7);
    const f = db.prepare('SELECT * FROM device_forecasts WHERE device_id = ? AND metric = ?').get(e.device_id, m);
    if (f) out.push({ tone: f.days_to_full !== null && f.days_to_full < 14 ? 'warn' : '', text: `용량 예측(추정): 하루 +${f.slope_per_day}%p 추세${f.days_to_full !== null ? `, 100% 까지 약 ${Math.round(f.days_to_full)}일` : ''}.` });
    const a = db.prepare('SELECT * FROM device_anomalies WHERE device_id = ? AND metric = ?').get(e.device_id, m);
    if (a) out.push({ tone: 'warn', text: `평소(같은 시각 지난 14일 ${a.expected}%)보다 크게 높습니다 — 갑자기 생긴 부하일 가능성이 큽니다(추정).` });
    else if (db.prepare("SELECT 1 FROM metrics_rollup WHERE device_id = ? AND res = 3600 LIMIT 1").get(e.device_id)) out.push({ tone: '', text: '평소 범위를 크게 벗어난 것으로 보이지 않습니다 — 원래 높은 장비일 수 있습니다(추정, 임계치 검토 후보).' });
  }
  return out;
}

function runbooksFor(db, e) {
  const tags = colToTags(e.dtags);
  return db.prepare(`SELECT r.*, c.code AS corp_code FROM runbooks r LEFT JOIN corporations c ON c.id = r.corp_id
    WHERE r.kind = ? AND (r.corp_id IS NULL OR r.corp_id = ?) AND (r.device_type = '' OR r.device_type = ?) ORDER BY r.corp_id IS NULL, r.updated_at DESC`)
    .all(e.kind, e.corp_id, e.device_type)
    .filter((r) => { if (!r.tag_filter) return true; const tf = parseTagFilter(r.tag_filter); return !tf.error && matchTags(tags, tf.terms); })
    .map(rbOut);
}

function similarNotes(db, user, e) {
  const ids = readableCorpIds(user);
  const scope = ids === null ? '' : ` AND n.corp_id IN (SELECT value FROM json_each('${JSON.stringify(ids.map(Number))}'))`;
  // 같은 장비 → 같은 종류 장비의 같은 이벤트 순. 이 이벤트 자신의 기록은 따로 보인다.
  return db.prepare(`SELECT n.* FROM event_notes n WHERE n.kind = ? AND (n.device_id = ? OR n.device_type = ?) AND (n.event_id IS NULL OR n.event_id != ?)${scope}
    ORDER BY (n.device_id = ?) DESC, n.created_at DESC LIMIT 10`).all(e.kind, e.device_id, e.device_type, e.id, e.device_id).map(noteOut);
}

function runbookInput(b, cur) {
  const kind = b.kind === undefined && cur ? cur.kind : b.kind;
  if (!GUIDE_KINDS.includes(kind)) throw bad(`kind 는 ${GUIDE_KINDS.join(', ')} 중 하나입니다.`);
  const deviceType = b.deviceType === undefined ? (cur?.device_type || '') : (b.deviceType || '');
  if (deviceType && !DEVICE_TYPES.includes(deviceType)) throw bad('deviceType 이 올바르지 않습니다.');
  const tagFilter = (b.tagFilter === undefined ? (cur?.tag_filter || '') : (optStr(b.tagFilter, 200, 'tagFilter') || '')).trim();
  if (tagFilter) { const tf = parseTagFilter(tagFilter); if (tf.error) throw bad(`태그 범위: ${tf.error}`); }
  const title = b.title === undefined && cur ? cur.title : reqStr(b.title, 120, 'title');
  let steps = cur ? cur.steps : '';
  if (b.steps !== undefined) {
    const raw = Array.isArray(b.steps) ? b.steps : typeof b.steps === 'string' ? b.steps.split('\n') : null;
    if (!raw) throw bad('steps 는 문자열 배열이나 줄바꿈 문자열입니다.');
    const list = raw.filter((x) => typeof x === 'string').map((x) => x.replace(/\r/g, '').trim().replace(/^(?:\d{1,2}\s*[.)]|[-*•·])\s*/, '').slice(0, 500))  // 화면이 번호를 붙이므로 입력한 번호·글머리는 뗀다.filter(Boolean);
    if (!list.length || list.length > MAX_STEPS) throw bad(`단계는 1~${MAX_STEPS}개입니다.`);
    steps = list.join('\n');
  }
  if (!steps) throw bad('단계(steps)를 하나 이상 적으세요.');
  return { kind, deviceType, tagFilter, title, steps };
}

/** 하드웨어 이벤트의 장비 BMC 하드웨어 기록(엣지 0.12.0+, 마지막 수집) — 기록을 모르면 null. isNew = 지금 '새 위험 기록'(hwlog/bmcNew.js). */
function hwLogsFor(db, deviceId, at) {
  const row = db.prepare('SELECT data, observed_at FROM device_hardware WHERE device_id = ?').get(deviceId);
  if (!row?.data) return null;
  try {
    const data = JSON.parse(row.data);
    if (!Array.isArray(data?.logs)) return null;
    const fresh = bmcNewSigs(db, deviceId, at);
    return { observedAt: row.observed_at, logs: hwLogsOf(data.logs).map((l) => ({ ...l, isNew: fresh.has(logSig(l)) })) };
  } catch { return null; }
}

export function guideRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  const readEvent = (req) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const e = db.prepare(`${SELECT} WHERE e.id = ? AND e.corp_id = ?`).get(intId(req.params.id), c.id);
    if (!e) throw notFound('event');
    return { c, e };
  };

  r.get('/corps/:corpId/events/:id(\\d+)/guide', wrap((req, res) => {
    const { c, e } = readEvent(req);
    const t = now();
    res.json({
      event: { ...eventOut(e), datacenterId: e.dc_id },
      builtin: builtinGuides(e.kind, e.device_type, e.detail),
      runbooks: runbooksFor(db, e),
      facts: facts(db, e, t),
      // ESXi 호스트의 CPU·준비율·메모리 이벤트 — 그 호스트에서 가장 많이 쓰는 VM(마지막 표본, vms/busy.js). 해당 없으면 null.
      busyVms: e.device_type === 'esxi_host' && BUSY_KINDS[e.kind] ? busyVms(db, e.device_id, e.kind, 5) : null,
      // 하드웨어·BMC 새 위험 기록 이벤트 — 그 장비 BMC 이벤트 로그의 경고·위험(마지막 수집, 새것부터). 모르면 null.
      hwLogs: e.kind === 'hardware' || e.kind === 'bmclog' ? hwLogsFor(db, e.device_id, t) : null,
      notes: db.prepare('SELECT * FROM event_notes WHERE event_id = ? AND corp_id = ? ORDER BY created_at').all(e.id, c.id).map(noteOut),
      similar: similarNotes(db, req.user, e),
      canNote: canManageDevices(req.user, c.id),
      canEditCorpRunbook: canManageCorp(req.user, c.id),
    });
  }));

  r.post('/corps/:corpId/events/:id(\\d+)/notes', wrap((req, res) => {
    const { c, e } = readEvent(req);
    if (!canManageDevices(req.user, c.id)) throw forbidden('법인 소속 관리자·운영자만 조치 기록을 남길 수 있습니다.');
    const text = reqStr(req.body?.text, 2000, 'text');
    const info = db.prepare(`INSERT INTO event_notes (corp_id, event_id, device_id, device_name, device_type, kind, text, user_id, username, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, e.id, e.device_id, e.device_name, e.device_type, e.kind, text, req.user.id, req.user.username, now());
    audit(db, req.user, 'event.note', { corpId: c.id, target: e.device_name, detail: { eventId: e.id, kind: e.kind } });
    res.status(201).json(noteOut(db.prepare('SELECT * FROM event_notes WHERE id = ?').get(info.lastInsertRowid)));
  }));

  // ── 운영 가이드 ──
  const canEdit = (user, corpId) => (corpId === null ? isCentralAdmin(user) : canManageCorp(user, corpId));

  r.get('/runbooks', (req, res) => {
    const ids = readableCorpIds(req.user);
    const rows = db.prepare('SELECT r.*, c.code AS corp_code FROM runbooks r LEFT JOIN corporations c ON c.id = r.corp_id ORDER BY r.corp_id IS NOT NULL, c.code, r.kind, r.title').all()
      .filter((x) => x.corp_id === null || ids === null || ids.includes(x.corp_id));
    res.json(rows.map((x) => ({ ...rbOut(x), canEdit: canEdit(req.user, x.corp_id) })));
  });

  r.post('/runbooks', wrap((req, res) => {
    const b = req.body || {};
    const corpId = b.corpId === undefined || b.corpId === null || b.corpId === '' ? null : intId(b.corpId, 'corpId');
    if (corpId !== null && !canReadCorp(req.user, corpId)) throw notFound('corporation');
    if (corpId !== null && !db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(corpId)) throw notFound('corporation');
    if (!canEdit(req.user, corpId)) throw forbidden(corpId === null ? '전 법인 가이드는 중앙 관리자만 등록합니다.' : '법인 가이드는 그 법인 관리자만 등록합니다.');
    const x = runbookInput(b, null);
    const info = db.prepare('INSERT INTO runbooks (corp_id, kind, device_type, tag_filter, title, steps, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(corpId, x.kind, x.deviceType, x.tagFilter, x.title, x.steps, req.user.username, now());
    audit(db, req.user, 'runbook.create', { corpId, target: x.title });
    res.status(201).json(rbOut(db.prepare('SELECT * FROM runbooks WHERE id = ?').get(info.lastInsertRowid)));
  }));

  const readRunbook = (req) => {
    const cur = db.prepare('SELECT * FROM runbooks WHERE id = ?').get(intId(req.params.id));
    if (!cur || (cur.corp_id !== null && !canReadCorp(req.user, cur.corp_id))) throw notFound('runbook');
    if (!canEdit(req.user, cur.corp_id)) throw forbidden('이 가이드를 고칠 권한이 없습니다.');
    return cur;
  };

  r.patch('/runbooks/:id', wrap((req, res) => {
    const cur = readRunbook(req);
    const x = runbookInput(req.body || {}, cur);
    db.prepare('UPDATE runbooks SET kind = ?, device_type = ?, tag_filter = ?, title = ?, steps = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(x.kind, x.deviceType, x.tagFilter, x.title, x.steps, req.user.username, now(), cur.id);
    audit(db, req.user, 'runbook.update', { corpId: cur.corp_id, target: x.title });
    res.json(rbOut(db.prepare('SELECT * FROM runbooks WHERE id = ?').get(cur.id)));
  }));

  r.delete('/runbooks/:id', wrap((req, res) => {
    const cur = readRunbook(req);
    db.prepare('DELETE FROM runbooks WHERE id = ?').run(cur.id);
    audit(db, req.user, 'runbook.delete', { corpId: cur.corp_id, target: cur.title });
    res.json({ ok: true });
  }));

  return r;
}
