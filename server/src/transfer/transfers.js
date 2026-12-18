// 법인 간 장비 이관 — 보내는 법인이 요청하고 받는 법인이 수락한다(두 법인 소속 관리자·운영자의 합의). 중앙 역할은 쓰기를 하지 않는다.
//
//   요청(보내는 법인 canManageDevices) → pending → 수락(받는 법인 canManageDevices, 받는 데이터센터 지정) · 거절(받는 법인) · 취소(보내는 법인).
//   장비 하나에 대기 중 요청은 하나. 받는 법인에 같은 이름 장비가 있으면 요청·수락 모두 409.
//   수락하면 장비의 corp_id·datacenter_id 를 바꾸고, 보내는 법인에 묶인 실시간 상태(상태·하드웨어·TLS·스토리지·네트워크·대기 조건·이상 탐지)를 지운다 —
//   받는 법인 엣지가 다음 주기에 다시 채운다. 열린 이벤트는 이관 시각으로 닫는다(보내는 법인 이력에 남음, 알림은 보내지 않음).
//   지표 추이·구성 변경 이력은 장비의 이력이라 그대로 둔다(장비 상세에서 받는 법인도 본다).
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { closeIncidentIfDone } from '../incident/incidents.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { wrap, bad, notFound, forbidden, conflict, intId, optStr } from '../validate.js';

const RECENT_MS = 30 * 86400000;
const LIVE_TABLES = ['device_status', 'device_hardware', 'device_tls', 'device_storage', 'device_network', 'pending_conditions', 'device_anomalies', 'check_status', 'host_maintenance'];

const SELECT = `SELECT t.*, d.name AS device_name, d.type AS device_type, d.serial AS device_serial,
    fc.code AS from_code, fc.name AS from_name, tc.code AS to_code, tc.name AS to_name, ru.username AS requested_by_name, du.username AS decided_by_name
  FROM device_transfers t JOIN devices d ON d.id = t.device_id
  JOIN corporations fc ON fc.id = t.from_corp_id JOIN corporations tc ON tc.id = t.to_corp_id
  LEFT JOIN users ru ON ru.id = t.requested_by LEFT JOIN users du ON du.id = t.decided_by`;

const out = (r) => ({
  id: r.id, deviceId: r.device_id, deviceName: r.device_name, deviceType: r.device_type, deviceSerial: r.device_serial || '',
  fromCorp: { id: r.from_corp_id, code: r.from_code, name: r.from_name }, toCorp: { id: r.to_corp_id, code: r.to_code, name: r.to_name },
  status: r.status, note: r.note, requestedBy: r.requested_by_name || null, requestedAt: r.requested_at,
  decidedBy: r.decided_by_name || null, decidedAt: r.decided_at, toDatacenterId: r.to_datacenter_id,
});

/** 수락 — 호출 쪽 트랜잭션 안에서. 장비 이동 + 실시간 상태 정리 + 열린 이벤트 닫기. */
export function moveDevice(db, deviceId, toCorpId, toDcId, at) {
  db.prepare('UPDATE devices SET corp_id = ?, datacenter_id = ?, upstream_id = NULL, updated_at = ? WHERE id = ?').run(toCorpId, toDcId, at, deviceId);
  db.prepare('UPDATE devices SET upstream_id = NULL WHERE upstream_id = ?').run(deviceId); // 의존 관계는 법인 안에서만
  for (const tbl of LIVE_TABLES) db.prepare(`DELETE FROM ${tbl} WHERE device_id = ?`).run(deviceId);
  db.prepare('UPDATE device_config SET corp_id = ? WHERE device_id = ?').run(toCorpId, deviceId); // 구성 기준값은 이어간다(버전 변경 판정 유지)
  const open = db.prepare('SELECT id, incident_id FROM events WHERE device_id = ? AND ended_at IS NULL').all(deviceId);
  db.prepare("UPDATE events SET ended_at = ?, detail = substr(detail || ' · 법인 이관으로 닫음', 1, 200) WHERE device_id = ? AND ended_at IS NULL").run(at, deviceId);
  for (const e of open) closeIncidentIfDone(db, e.incident_id, at);
  return open.length;
}

export function transfersRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  const loadPending = (id) => {
    const t = db.prepare(`${SELECT} WHERE t.id = ?`).get(intId(id));
    if (!t) throw notFound('transfer');
    return t;
  };

  /** 이관 대상으로 고를 수 있는 법인(운영 중) — 코드·이름만. 장비를 관리하는 사용자만. */
  r.get('/transfer-targets', wrap((req, res) => {
    if (!(req.user.memberships || []).some((m) => canManageDevices(req.user, m.corpId))) throw forbidden('법인 소속 관리자·운영자만 장비를 이관할 수 있습니다.');
    res.json(db.prepare("SELECT id, code, name FROM corporations WHERE status = 'active' ORDER BY code").all());
  }));

  /** 법인의 이관 — 들어오는 요청·나가는 요청(대기), 최근 30일 처리분. */
  r.get('/corps/:corpId/transfers', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const rows = db.prepare(`${SELECT} WHERE (t.from_corp_id = ? OR t.to_corp_id = ?) AND (t.status = 'pending' OR t.decided_at >= ?) ORDER BY t.requested_at DESC LIMIT 200`)
      .all(c.id, c.id, now() - RECENT_MS).map(out);
    res.json({
      incoming: rows.filter((x) => x.status === 'pending' && x.toCorp.id === c.id),
      outgoing: rows.filter((x) => x.status === 'pending' && x.fromCorp.id === c.id),
      recent: rows.filter((x) => x.status !== 'pending'),
      canManage: canManageDevices(req.user, c.id),
    });
  }));

  /** 요청 — 보내는 법인 관리자·운영자. */
  r.post('/corps/:corpId/devices/:id/transfer', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const d = db.prepare('SELECT * FROM devices WHERE id = ? AND corp_id = ?').get(intId(req.params.id), c.id);
    if (!d) throw notFound('device');
    if (!canManageDevices(req.user, c.id)) throw forbidden('법인 소속 관리자·운영자만 장비를 이관할 수 있습니다.');
    const toId = intId(req.body?.toCorpId, 'toCorpId');
    if (toId === c.id) throw bad('같은 법인으로는 이관할 수 없습니다.');
    const to = db.prepare('SELECT * FROM corporations WHERE id = ?').get(toId);
    if (!to) throw bad('받는 법인이 없습니다.');
    if (to.status !== 'active') throw conflict('운영 중인 법인으로만 이관할 수 있습니다.');
    const note = optStr(req.body?.note, 500, 'note') || '';
    if (db.prepare('SELECT 1 FROM devices WHERE corp_id = ? AND name = ?').get(to.id, d.name)) throw conflict(`받는 법인에 같은 이름(${d.name}) 장비가 있습니다. 이름을 바꾼 뒤 요청하세요.`);
    const at = now();
    let id;
    try {
      id = Number(db.prepare(`INSERT INTO device_transfers (device_id, from_corp_id, to_corp_id, status, note, requested_by, requested_at)
        VALUES (?, ?, ?, 'pending', ?, ?, ?)`).run(d.id, c.id, to.id, note, req.user.id, at).lastInsertRowid);
    } catch (e) {
      if (/UNIQUE constraint failed/.test(String(e.message))) throw conflict('이 장비에는 이미 대기 중인 이관 요청이 있습니다.');
      throw e;
    }
    audit(db, req.user, 'transfer.request', { corpId: c.id, target: d.name, detail: { transferId: id, to: to.code } });
    res.status(201).json(out(db.prepare(`${SELECT} WHERE t.id = ?`).get(id)));
  }));

  /** 수락 — 받는 법인 관리자·운영자, 받는 데이터센터 지정. */
  r.post('/transfers/:id/accept', wrap((req, res) => {
    const t = loadPending(req.params.id);
    readCorpOr404(db, req.user, t.to_corp_id); // 받는 법인을 못 보면 404
    if (!canManageDevices(req.user, t.to_corp_id)) throw forbidden('받는 법인의 관리자·운영자만 수락할 수 있습니다.');
    if (t.status !== 'pending') throw conflict('이미 처리된 요청입니다.');
    const dcId = intId(req.body?.datacenterId, 'datacenterId');
    if (!db.prepare('SELECT 1 FROM datacenters WHERE id = ? AND corp_id = ?').get(dcId, t.to_corp_id)) throw bad('받는 법인의 데이터센터를 고르세요.');
    const to = db.prepare('SELECT status FROM corporations WHERE id = ?').get(t.to_corp_id);
    if (to.status !== 'active') throw conflict('운영 중인 법인만 장비를 받을 수 있습니다.');
    const at = now();
    let closed = 0;
    tx(db, () => {
      const d = db.prepare('SELECT corp_id, name FROM devices WHERE id = ?').get(t.device_id);
      if (!d || d.corp_id !== t.from_corp_id) throw conflict('장비가 이미 다른 곳으로 옮겨졌거나 삭제됐습니다.');
      if (db.prepare('SELECT 1 FROM devices WHERE corp_id = ? AND name = ?').get(t.to_corp_id, d.name)) throw conflict(`이 법인에 같은 이름(${d.name}) 장비가 있습니다.`);
      // 상태 조건을 걸어 동시 처리(두 번 수락·수락과 취소 경합)를 막는다.
      if (!db.prepare("UPDATE device_transfers SET status = 'accepted', decided_by = ?, decided_at = ?, to_datacenter_id = ? WHERE id = ? AND status = 'pending'")
        .run(req.user.id, at, dcId, t.id).changes) throw conflict('이미 처리된 요청입니다.');
      closed = moveDevice(db, t.device_id, t.to_corp_id, dcId, at);
    });
    audit(db, req.user, 'transfer.accept', { corpId: t.to_corp_id, target: t.device_name, detail: { transferId: t.id, from: t.from_code, eventsClosed: closed } });
    audit(db, req.user, 'transfer.accept', { corpId: t.from_corp_id, target: t.device_name, detail: { transferId: t.id, to: t.to_code } });
    res.json(out(db.prepare(`${SELECT} WHERE t.id = ?`).get(t.id)));
  }));

  /** 거절(받는 법인) · 취소(보내는 법인). */
  for (const [action, side, status] of [['reject', 'to_corp_id', 'rejected'], ['cancel', 'from_corp_id', 'cancelled']]) {
    r.post(`/transfers/:id/${action}`, wrap((req, res) => {
      const t = loadPending(req.params.id);
      readCorpOr404(db, req.user, t[side]);
      if (!canManageDevices(req.user, t[side])) throw forbidden(action === 'reject' ? '받는 법인의 관리자·운영자만 거절할 수 있습니다.' : '보내는 법인의 관리자·운영자만 취소할 수 있습니다.');
      if (!db.prepare(`UPDATE device_transfers SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'`).run(status, req.user.id, now(), t.id).changes) {
        throw conflict('이미 처리된 요청입니다.');
      }
      audit(db, req.user, `transfer.${action}`, { corpId: t[side], target: t.device_name, detail: { transferId: t.id } });
      res.json(out(db.prepare(`${SELECT} WHERE t.id = ?`).get(t.id)));
    }));
  }

  return r;
}
