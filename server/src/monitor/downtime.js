// 점검 시간(무음, downtime) — 정해진 시간 동안 그 범위 장비의 알림을 보내지 않는다. 이벤트는 그대로 남긴다(무음 표시).
//
// 범위: 장비 하나(device_id) · 태그 범위(tag_filter) · 둘 다 없으면 법인 전체.
// 운영 상태가 '점검(maintenance)' 인 장비는 점검 시간 없이도 무음이다.
// 만들기·취소: 그 법인의 corp_admin·corp_operator(장비 쓰기 권한과 같다). 조회: 법인을 볼 수 있는 사용자.
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, notFound, forbidden, optStr } from '../validate.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { activeScheduleWindows } from './schedule.js';

export const MAX_DOWNTIME_MS = 30 * 86400000;
const KEEP_ENDED_MS = 30 * 86400000;

/** 지금(at) 걸려 있는 점검 시간(1회성 + 반복 일정의 진행 중인 창) — 판정용으로 태그 조건을 미리 풀어 둔다. */
export function activeDowntimes(db, corpId, at) {
  return [...db.prepare('SELECT * FROM downtimes WHERE corp_id = ? AND starts_at <= ? AND ends_at > ?').all(corpId, at, at), ...activeScheduleWindows(db, corpId, at)]
    .map((d) => ({ ...d, terms: d.tag_filter ? parseTagFilter(d.tag_filter).terms || [] : null }));
}

/** 장비가 무음인가 — device: { id, tags[], status }. 맞는 점검 시간(가장 늦게 끝나는 것) 또는 'maintenance' 를 돌려준다. */
export function muteOf(device, downtimes) {
  let hit = null;
  for (const d of downtimes) {
    const match = d.device_id ? d.device_id === device.id : d.terms ? matchTags(device.tags || [], d.terms) : true;
    if (match && (!hit || d.ends_at > hit.ends_at)) hit = d;
  }
  if (hit) return { until: hit.ends_at, reason: hit.reason, downtimeId: hit.id };
  if (device.status === 'maintenance') return { until: null, reason: '운영 상태가 점검', downtimeId: null };
  return null;
}

/** 법인 장비 id → 무음 정보 Map(무음인 장비만). */
export function mutedMap(db, corpId, at) {
  const dts = activeDowntimes(db, corpId, at);
  const out = new Map();
  const rows = dts.length
    ? db.prepare('SELECT id, tags, status FROM devices WHERE corp_id = ?').all(corpId)
    : db.prepare("SELECT id, tags, status FROM devices WHERE corp_id = ? AND status = 'maintenance'").all(corpId);
  for (const r of rows) {
    const m = muteOf({ id: r.id, tags: colToTags(r.tags), status: r.status }, dts);
    if (m) out.set(r.id, m);
  }
  return out;
}

export function pruneDowntimes(db, at = Date.now()) {
  return db.prepare('DELETE FROM downtimes WHERE ends_at < ?').run(at - KEEP_ENDED_MS).changes;
}

const dtOut = (d, devName, at) => ({
  id: d.id, corpId: d.corp_id, deviceId: d.device_id, deviceName: devName || null, tagFilter: d.tag_filter,
  scope: d.device_id ? 'device' : d.tag_filter ? 'tags' : 'corp',
  startsAt: d.starts_at, endsAt: d.ends_at, reason: d.reason, createdBy: d.created_by_name, createdAt: d.created_at,
  state: d.starts_at > at ? 'scheduled' : d.ends_at > at ? 'active' : 'ended',
});

const tsOf = (v, field) => {
  const n = typeof v === 'string' && v.trim() !== '' && !/^\d+$/.test(v) ? Date.parse(v) : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw bad(`${field} 는 시각(ms 또는 ISO 문자열)이어야 합니다.`);
  return Math.floor(n);
};

export function downtimeRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/corps/:corpId/downtimes', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const at = now();
    const names = new Map(db.prepare('SELECT d.id, d.name FROM devices d JOIN downtimes t ON t.device_id = d.id WHERE t.corp_id = ?').all(c.id).map((x) => [x.id, x.name]));
    const rows = db.prepare('SELECT * FROM downtimes WHERE corp_id = ? ORDER BY (ends_at <= ?), starts_at DESC LIMIT 200').all(c.id, at);
    res.json({ items: rows.map((d) => dtOut(d, names.get(d.device_id), at)), canManage: canManageDevices(req.user, c.id) });
  }));

  r.post('/corps/:corpId/downtimes', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    if (!canManageDevices(req.user, c.id)) throw forbidden('점검 시간은 이 법인의 관리자·운영자만 정할 수 있습니다.');
    const b = req.body || {};
    const at = now();
    const startsAt = b.startsAt === undefined || b.startsAt === null || b.startsAt === '' ? at : tsOf(b.startsAt, 'startsAt');
    let endsAt;
    if (b.durationMinutes !== undefined) {
      const m = Number(b.durationMinutes);
      if (!Number.isInteger(m) || m < 1) throw bad('durationMinutes 는 1 이상 정수입니다.');
      endsAt = startsAt + m * 60000;
    } else endsAt = tsOf(b.endsAt, 'endsAt');
    if (endsAt <= startsAt) throw bad('끝 시각이 시작 시각보다 뒤여야 합니다.');
    if (endsAt <= at) throw bad('이미 지난 시간입니다.');
    if (endsAt - startsAt > MAX_DOWNTIME_MS) throw bad('점검 시간은 30일까지입니다.');
    let deviceId = null;
    if (b.deviceName !== undefined && b.deviceName !== null && b.deviceName !== '') {
      const d = db.prepare('SELECT id FROM devices WHERE corp_id = ? AND name = ?').get(c.id, String(b.deviceName).slice(0, 128));
      if (!d) throw bad('이 법인에 그 이름의 장비가 없습니다.');
      deviceId = d.id;
    }
    let tagFilter = '';
    if (typeof b.tagFilter === 'string' && b.tagFilter.trim()) {
      if (deviceId) throw bad('장비와 태그 범위는 함께 지정할 수 없습니다.');
      if (b.tagFilter.length > 200) throw bad('태그 범위는 200자까지입니다.');
      const tf = parseTagFilter(b.tagFilter.trim());
      if (tf.error) throw bad(tf.error);
      tagFilter = b.tagFilter.trim().replace(/\s+/g, ' ');
    }
    const reason = optStr(b.reason, 200, 'reason') || '';
    const info = db.prepare(`INSERT INTO downtimes (corp_id, device_id, tag_filter, starts_at, ends_at, reason, created_by, created_by_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, deviceId, tagFilter, startsAt, endsAt, reason, req.user.id, req.user.username, at);
    const row = db.prepare('SELECT * FROM downtimes WHERE id = ?').get(info.lastInsertRowid);
    audit(db, req.user, 'downtime.create', { corpId: c.id, target: b.deviceName || tagFilter || '법인 전체', detail: { startsAt, endsAt, reason } });
    res.status(201).json(dtOut(row, b.deviceName, at));
  }));

  /** 취소 — 진행 중이면 지금 끝내고(기록 유지), 시작 전이면 지운다. */
  r.delete('/corps/:corpId/downtimes/:id(\\d+)', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT * FROM downtimes WHERE id = ? AND corp_id = ?').get(Number(req.params.id), c.id);
    if (!d) throw notFound('downtime');
    if (!canManageDevices(req.user, c.id)) throw forbidden('점검 시간은 이 법인의 관리자·운영자만 바꿀 수 있습니다.');
    const at = now();
    if (d.starts_at > at) db.prepare('DELETE FROM downtimes WHERE id = ?').run(d.id);
    else if (d.ends_at > at) db.prepare('UPDATE downtimes SET ends_at = ? WHERE id = ?').run(at, d.id);
    const devName = d.device_id ? db.prepare('SELECT name FROM devices WHERE id = ?').get(d.device_id)?.name : null;
    audit(db, req.user, 'downtime.cancel', { corpId: c.id, target: d.tag_filter || devName || (d.device_id ? String(d.device_id) : '법인 전체') });
    res.json({ ok: true });
  }));

  return r;
}
