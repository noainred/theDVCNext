// 알림 채널 API — 조회는 중앙 역할, 만들기·고치기·지우기·시험 발송은 중앙 관리자.
import express from 'express';
import { channelHealth, failingChannels } from './health.js';
import { parseTagFilter } from '../tags.js';
import { requireCentral, requireCentralAdmin } from '../auth/access.js';
import { audit } from '../audit.js';
import { tx, now } from '../db.js';
import { wrap, bad, notFound, reqStr, optStr, oneOf, intId, mapUnique } from '../validate.js';
import { FORMATS, EVENT_KINDS, urlProblem, channelOut, buildPayload, postWebhook, errorText, sealUrl, openUrl } from './notify.js';
import { getPortalBase, portalLink, withLink, routes } from './portalLink.js';
import { routePreview, DEVICE_EVENT_KINDS } from './routePreview.js';
import { previewDaily } from './daily.js';
import { validTz } from '../monitor/schedule.js';

function targetsOf(db, id) {
  return db.prepare('SELECT corp_id FROM notify_targets WHERE channel_id = ? ORDER BY corp_id').all(id).map((r) => r.corp_id);
}
const getChannel = (db, id) => {
  const row = db.prepare('SELECT * FROM notify_channels WHERE id = ?').get(id);
  return row ? channelOut(row, targetsOf(db, id), openUrl(db, row.id, row.url)) : null;
};

const dailyMinuteOf = (s) => (s ? Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) : -1);

function input(db, b, cur) {
  const out = {
    name: b.name === undefined && cur ? cur.name : reqStr(b.name, 100, 'name'),
    format: b.format === undefined && cur ? cur.format : oneOf(b.format, FORMATS, 'format', 'generic'),
    onOpen: b.onOpen === undefined ? (cur ? cur.onOpen : true) : b.onOpen === true,
    onClose: b.onClose === undefined ? (cur ? cur.onClose : true) : b.onClose === true,
    groupIncidents: b.groupIncidents === undefined ? (cur ? cur.groupIncidents : true) : b.groupIncidents === true,
    enabled: b.enabled === undefined ? (cur ? cur.enabled : true) : b.enabled === true,
    ratePerMin: cur ? cur.ratePerMin : 20,
    escalateMin: cur ? cur.escalateMin : 0,
    dailyMinute: cur ? dailyMinuteOf(cur.dailyAt) : -1,
    dailyTz: cur ? cur.dailyTz : 'Asia/Seoul',
    tagFilter: cur ? cur.tagFilter : '',
    kinds: cur ? cur.kinds : [],
    targetAll: cur ? cur.targetAll : true,
    corpIds: cur ? cur.targetCorpIds : [],
    url: null,
  };
  if (b.kinds !== undefined) {
    if (!Array.isArray(b.kinds)) throw bad('kinds 는 배열이어야 합니다.');
    out.kinds = [...new Set(b.kinds.filter((k) => EVENT_KINDS.includes(k)))];
  }
  if (b.targetAll !== undefined || b.targetCorpIds !== undefined) {
    out.targetAll = b.targetAll === true;
    out.corpIds = out.targetAll ? [] : [...new Set((Array.isArray(b.targetCorpIds) ? b.targetCorpIds : []).map((x) => intId(x, 'targetCorpIds')))];
    if (!out.targetAll && !out.corpIds.length) throw bad('대상 법인을 하나 이상 고르거나 전 법인으로 지정하세요.');
    for (const id of out.corpIds) if (!db.prepare('SELECT 1 FROM corporations WHERE id = ?').get(id)) throw bad(`법인 ${id} 가 없습니다.`);
  }
  if (b.url !== undefined && b.url !== '') {
    const p = urlProblem(b.url);
    if (p) throw bad(p);
    out.url = b.url.trim();
  } else if (!cur) throw bad('웹훅 URL 을 입력하세요.');
  if (b.ratePerMin !== undefined) {
    const n = typeof b.ratePerMin === 'number' ? b.ratePerMin : NaN; // '' · null 을 0(제한 없음)으로 읽지 않는다
    if (!Number.isInteger(n) || n < 0 || n > 600) throw bad('분당 최대 발송(ratePerMin)은 0~600 정수입니다(0 = 제한 없음).');
    out.ratePerMin = n;
  }
  if (b.tagFilter !== undefined) {
    const t = optStr(b.tagFilter, 200, 'tagFilter') || '';
    if (t) { const tf = parseTagFilter(t); if (tf.error) throw bad(tf.error); }
    out.tagFilter = t.replace(/\s+/g, ' ');
  }
  if (b.escalateMin !== undefined) {
    const n = typeof b.escalateMin === 'number' ? b.escalateMin : NaN;
    if (!Number.isInteger(n) || n < 0 || n > 10080) throw bad('미확인 재알림(escalateMin)은 0~10080 분 정수입니다(0 = 끔).');
    out.escalateMin = n;
  }
  // 아침 요약 — 'HH:MM'(현지 시각) 또는 ''(끔).
  if (b.dailyAt !== undefined) {
    if (b.dailyAt === '' || b.dailyAt === null) out.dailyMinute = -1;
    else {
      const m = typeof b.dailyAt === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(b.dailyAt) : null;
      if (!m) throw bad('아침 요약 시각(dailyAt)은 HH:MM(00:00~23:59)이거나 비워 둡니다(끔).');
      out.dailyMinute = Number(m[1]) * 60 + Number(m[2]);
    }
  }
  if (b.dailyTz !== undefined) {
    const tz = typeof b.dailyTz === 'string' ? b.dailyTz.trim() : '';
    if (!validTz(tz)) throw bad('아침 요약 시간대(dailyTz)는 IANA 시간대 이름입니다(예: Asia/Seoul, Europe/Warsaw).');
    out.dailyTz = tz;
  }
  if (!out.onOpen && !out.onClose && !out.escalateMin && out.dailyMinute < 0) throw bad('발생·복구·미확인 재알림·아침 요약 중 하나는 보내야 합니다.');
  return out;
}

export function notifyRouter(db) {
  const r = express.Router();

  /** 알림 경로 미리보기 — ?deviceId=&kind=&phase=open|close. 보내지 않고, 받을 채널과 못 받는 이유를 돌려준다. */
  r.get('/route-preview', requireCentral, wrap((req, res) => {
    const deviceId = intId(req.query.deviceId);
    const kind = String(req.query.kind || '');
    const phase = req.query.phase === undefined || req.query.phase === '' ? 'open' : String(req.query.phase);
    if (!DEVICE_EVENT_KINDS.includes(kind)) throw bad(`kind 는 ${DEVICE_EVENT_KINDS.join(', ')} 중 하나입니다.`);
    if (phase !== 'open' && phase !== 'close') throw bad('phase 는 open 또는 close 입니다.');
    const device = db.prepare('SELECT d.*, c.code AS corp_code FROM devices d JOIN corporations c ON c.id = d.corp_id WHERE d.id = ?').get(deviceId);
    if (!device) throw notFound('device');
    res.json(routePreview(db, device, kind, phase));
  }));

  r.get('/channels', requireCentral, (_req, res) => {
    const at = Date.now();
    res.json(db.prepare('SELECT id FROM notify_channels ORDER BY name').all().map((x) => ({ ...getChannel(db, x.id), health: channelHealth(db, x.id, at) })));
  });

  /** 실패 중인 채널(사용 중인 것만) — 현황 화면 경고. 중앙 역할만. */
  r.get('/health', requireCentral, (_req, res) => {
    const failing = failingChannels(db);
    res.json({ channels: db.prepare('SELECT COUNT(*) AS n FROM notify_channels WHERE enabled = 1').get().n, failing });
  });

  r.post('/channels', requireCentralAdmin, wrap((req, res) => {
    const v = input(db, req.body || {}, null);
    const t = now();
    let id;
    try {
      id = tx(db, () => {
        const info = db.prepare(
          `INSERT INTO notify_channels (name, format, url, target_all, kinds, on_open, on_close, group_incidents, rate_per_min, escalate_min, daily_minute, daily_tz, tag_filter, enabled, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(v.name, v.format, '', v.targetAll ? 1 : 0, JSON.stringify(v.kinds), v.onOpen ? 1 : 0, v.onClose ? 1 : 0, v.groupIncidents ? 1 : 0, v.ratePerMin, v.escalateMin, v.dailyMinute, v.dailyTz, v.tagFilter, v.enabled ? 1 : 0, t, t);
        const cid = Number(info.lastInsertRowid);
        db.prepare('UPDATE notify_channels SET url = ? WHERE id = ?').run(sealUrl(db, cid, v.url), cid); // id 가 정해진 뒤 그 id 로 묶어 암호화
        for (const c of v.corpIds) db.prepare('INSERT INTO notify_targets (channel_id, corp_id) VALUES (?, ?)').run(cid, c);
        return cid;
      });
    } catch (e) { mapUnique(e, '같은 이름의 채널이 있습니다.'); }
    audit(db, req.user, 'notify.create', { target: v.name, detail: { format: v.format, targetAll: v.targetAll, corpIds: v.corpIds, kinds: v.kinds } });
    res.status(201).json(getChannel(db, id));
  }));

  r.patch('/channels/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = getChannel(db, intId(req.params.id));
    if (!cur) throw notFound('channel');
    const v = input(db, req.body || {}, cur);
    try {
      tx(db, () => {
        db.prepare(
          `UPDATE notify_channels SET name = ?, format = ?, url = COALESCE(?, url), target_all = ?, kinds = ?, on_open = ?, on_close = ?, group_incidents = ?, rate_per_min = ?, escalate_min = ?,
             daily_minute = ?, daily_tz = ?, tag_filter = ?, enabled = ?, updated_at = ?
            WHERE id = ?`,
        ).run(v.name, v.format, v.url ? sealUrl(db, cur.id, v.url) : null, v.targetAll ? 1 : 0, JSON.stringify(v.kinds), v.onOpen ? 1 : 0, v.onClose ? 1 : 0, v.groupIncidents ? 1 : 0, v.ratePerMin, v.escalateMin,
          v.dailyMinute, v.dailyTz, v.tagFilter, v.enabled ? 1 : 0, now(), cur.id);
        db.prepare('DELETE FROM notify_targets WHERE channel_id = ?').run(cur.id);
        for (const c of v.corpIds) db.prepare('INSERT INTO notify_targets (channel_id, corp_id) VALUES (?, ?)').run(cur.id, c);
      });
    } catch (e) { mapUnique(e, '같은 이름의 채널이 있습니다.'); }
    audit(db, req.user, 'notify.update', { target: v.name, detail: { urlChanged: !!v.url, enabled: v.enabled, dailyAt: v.dailyMinute < 0 ? '' : `${v.dailyMinute}`, dailyTz: v.dailyTz } });
    res.json(getChannel(db, cur.id));
  }));

  r.delete('/channels/:id', requireCentralAdmin, wrap((req, res) => {
    const cur = getChannel(db, intId(req.params.id));
    if (!cur) throw notFound('channel');
    db.prepare('DELETE FROM notify_channels WHERE id = ?').run(cur.id);
    audit(db, req.user, 'notify.delete', { target: cur.name });
    res.json({ ok: true });
  }));

  /** 시험 발송 — 대기열을 거치지 않고 바로 보내 결과를 돌려준다. */
  r.post('/channels/:id/test', requireCentralAdmin, wrap(async (req, res) => {
    const row = db.prepare('SELECT * FROM notify_channels WHERE id = ?').get(intId(req.params.id));
    if (!row) throw notFound('channel');
    try {
      const url = openUrl(db, row.id, row.url);
      if (url == null) throw new Error('웹훅 주소를 풀 수 없음(서버 키 확인)');
      await postWebhook(url, withLink(row.format, buildPayload(row.format, 'test', {}), portalLink(getPortalBase(db), routes.home())));
      audit(db, req.user, 'notify.test', { target: row.name, detail: { ok: true } });
      res.json({ ok: true });
    } catch (e) {
      audit(db, req.user, 'notify.test', { target: row.name, detail: { ok: false } });
      res.json({ ok: false, error: errorText(e) });
    }
  }));

  /** 아침 요약 미리보기 — 지금 보낸다면 나갈 본문(보내지 않는다). 시각을 꺼 둔 채널도 볼 수 있다. */
  r.get('/channels/:id/daily-preview', requireCentral, wrap((req, res) => {
    const row = db.prepare('SELECT * FROM notify_channels WHERE id = ?').get(intId(req.params.id));
    if (!row) throw notFound('channel');
    res.json({ text: previewDaily(db, row).text });
  }));

  r.get('/outbox', requireCentral, (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const rows = db.prepare(
      `SELECT o.id, o.channel_id, c.name AS channel, o.event_id, o.phase, o.status, o.attempts, o.last_error, o.created_at, o.sent_at, o.payload
         FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id ORDER BY o.id DESC LIMIT ?`,
    ).all(limit);
    res.json(rows.map((o) => {
      let text = '';
      try { text = JSON.parse(o.payload).text || ''; } catch { text = ''; }
      return {
        id: o.id, channelId: o.channel_id, channel: o.channel, eventId: o.event_id, phase: o.phase, status: o.status,
        attempts: o.attempts, lastError: o.last_error, createdAt: o.created_at, sentAt: o.sent_at, text,
      };
    }));
  });

  return r;
}
