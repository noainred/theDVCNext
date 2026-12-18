// 가상 머신 목록 API — 조회 범위는 장비와 같다(중앙은 전 법인, 법인 사용자는 소속 법인. 범위 밖 법인을 지정하면 404). 쓰기 없음(엣지만 보낸다).
//   GET /api/vms · GET /api/vms/changes(VM 변경 기록, vms/changes.js)
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { wrap, bad, intId } from '../validate.js';
import { now } from '../db.js';
import { listVms, FLAGS, SNAPSHOT_DAYS, OFF_DAYS } from './vms.js';
import { VLAN_MAX } from './vlan.js';
import { GUEST_OS_ASOF, OS_SOON_DAYS } from './guestOs.js';
import { listVmChanges, KINDS, KEEP_DAYS } from './changes.js';
import { vmServiceMatcher } from '../service/services.js';

/** 목록 줄마다 서비스(소속 규칙 그대로 — 직접 지정 → 이름 패턴). 서비스 없으면 null. */
function withServices(db, rows) {
  const corpIds = [...new Set(rows.map((r) => r.corpId))];
  if (!corpIds.length) return rows;
  const match = vmServiceMatcher(db, corpIds);
  const names = new Map(db.prepare('SELECT id, name FROM services WHERE corp_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(corpIds)).map((x) => [x.id, x.name]));
  for (const r of rows) {
    const { sid } = match({ vcenter_id: r.vcenterId, vm_key: r.key, corp_id: r.corpId, name: r.name });
    r.service = sid !== null && names.has(sid) ? { id: sid, name: names.get(sid) } : null;
  }
  return rows;
}

const POWER = ['on', 'off', 'suspended'];
const optId = (v, field) => (v === undefined || v === '' ? null : intId(v, field));

export function vmsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/vms', wrap((req, res) => {
    const q = req.query;
    let corpIds = readableCorpIds(req.user);
    let corpId = null;
    if (q.corpId !== undefined && q.corpId !== '') { corpId = readCorpOr404(db, req.user, q.corpId).id; corpIds = null; }
    const scope = { corpIds, corpId, datacenterId: optId(q.datacenterId, 'datacenterId'), vcenterId: optId(q.vcenterId, 'vcenterId'), hostId: optId(q.hostId, 'hostId') };
    const filter = {};
    if (typeof q.q === 'string' && q.q.trim()) filter.q = q.q.trim().slice(0, 64);
    if (q.power !== undefined && q.power !== '') { if (!POWER.includes(q.power)) throw bad(`power 는 ${POWER.join(', ')} 중 하나입니다.`); filter.power = q.power; }
    if (q.flag !== undefined && q.flag !== '') { if (!Object.hasOwn(FLAGS, q.flag)) throw bad(`flag 는 ${Object.keys(FLAGS).join(', ')} 중 하나입니다.`); filter.flag = q.flag; }
    if (typeof q.net === 'string' && q.net.trim()) filter.net = q.net.trim().slice(0, 80);
    if (q.vlan !== undefined && q.vlan !== '') {
      const v = Number(q.vlan);
      if (!/^\d{1,4}$/.test(String(q.vlan)) || v > VLAN_MAX) throw bad(`vlan 은 0~${VLAN_MAX} 정수입니다.`);
      filter.vlan = v;
    }
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
    if (scope.corpIds !== null && !scope.corpIds.length) {
      return res.json({ rows: [], total: 0, summary: { total: 0 }, sync: [], flags: FLAGS, snapshotDays: SNAPSHOT_DAYS, offDays: OFF_DAYS, osLifeAsOf: GUEST_OS_ASOF, osSoonDays: OS_SOON_DAYS });
    }
    const out = listVms(db, scope, filter, limit, now());
    withServices(db, out.rows);
    res.json({ ...out, flags: FLAGS, snapshotDays: SNAPSHOT_DAYS, offDays: OFF_DAYS, osLifeAsOf: GUEST_OS_ASOF, osSoonDays: OS_SOON_DAYS });
  }));

  /** VM 변경 기록 — ?corpId=&days=1|7|30|90&kind=&q=&vcenterId=&limit= (최근 먼저, 종류별 수) */
  r.get('/vms/changes', wrap((req, res) => {
    const q = req.query;
    let corpIds = readableCorpIds(req.user); // null = 전 법인(중앙)
    if (q.corpId !== undefined && q.corpId !== '') corpIds = [readCorpOr404(db, req.user, q.corpId).id];
    else if (corpIds === null) corpIds = db.prepare('SELECT id FROM corporations').all().map((c) => c.id);
    const days = [1, 7, 30, KEEP_DAYS].includes(Number(q.days)) ? Number(q.days) : 7;
    if (q.kind !== undefined && q.kind !== '' && !Object.hasOwn(KINDS, q.kind)) throw bad(`kind 는 ${Object.keys(KINDS).join(', ')} 중 하나입니다.`);
    const opts = {
      days, kind: q.kind || null, vcenterId: optId(q.vcenterId, 'vcenterId'),
      q: typeof q.q === 'string' && q.q.trim() ? q.q.trim().slice(0, 64) : null,
      limit: Math.min(Math.max(Number(q.limit) || 200, 1), 1000),
    };
    if (!corpIds.length) return res.json({ rows: [], more: false, counts: {}, total: 0, kinds: KINDS, days });
    res.json({ ...listVmChanges(db, corpIds, opts, now()), kinds: KINDS, days });
  }));

  return r;
}
