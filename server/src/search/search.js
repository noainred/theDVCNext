// 빠른 찾기 — 머리글 질문 칸에서 이름으로 바로 가기. 조회 범위 안 법인·데이터센터·장비만.
//   장비는 이름·관리 주소·시리얼 부분 일치(이름 앞부분 일치를 먼저), 법인은 코드·이름, 데이터센터는 코드·이름,
//   가상 머신은 이름·IP 부분 일치(이름 앞부분 일치를 먼저 — 은퇴한 vCenter 의 VM 은 뺀다), 서비스는 이름·키·담당 부분 일치.
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';

const LIMIT = { corps: 5, datacenters: 5, devices: 12, vms: 8, services: 5 };
const esc = (s) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

export function quickSearch(db, user, raw) {
  const q = String(raw || '').trim().slice(0, 64);
  const out = { q, corps: [], datacenters: [], devices: [], vms: [], services: [] };
  if (q.length < 2) return out;
  const ids = readableCorpIds(user);
  if (ids !== null && !ids.length) return out;
  const scope = (col) => (ids === null ? { sql: '', args: [] } : { sql: ` AND ${col} IN (${ids.map(() => '?').join(',')})`, args: ids });
  const like = `%${esc(q)}%`; const prefix = `${esc(q)}%`;
  let s = scope('c.id');
  out.corps = db.prepare(`SELECT c.id, c.code, c.name FROM corporations c WHERE (c.code LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\')${s.sql} ORDER BY c.code LIMIT ?`)
    .all(like, like, ...s.args, LIMIT.corps);
  s = scope('d.corp_id');
  out.datacenters = db.prepare(`SELECT d.id, d.code, d.name, d.corp_id AS corpId, c.code AS corpCode FROM datacenters d JOIN corporations c ON c.id = d.corp_id
    WHERE (d.code LIKE ? ESCAPE '\\' OR d.name LIKE ? ESCAPE '\\')${s.sql} ORDER BY d.code LIMIT ?`).all(like, like, ...s.args, LIMIT.datacenters);
  s = scope('v.corp_id');
  out.devices = db.prepare(`SELECT v.id, v.name, v.type, v.mgmt_address AS mgmtAddress, v.corp_id AS corpId, c.code AS corpCode, d.code AS dcCode,
      CASE WHEN v.name LIKE ? ESCAPE '\\' THEN 0 WHEN v.name LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END AS rank
    FROM devices v JOIN corporations c ON c.id = v.corp_id JOIN datacenters d ON d.id = v.datacenter_id
    WHERE (v.name LIKE ? ESCAPE '\\' OR v.mgmt_address LIKE ? ESCAPE '\\' OR v.serial LIKE ? ESCAPE '\\')${s.sql}
    ORDER BY rank, v.name LIMIT ?`).all(prefix, like, like, like, like, ...s.args, LIMIT.devices)
    .map(({ rank, ...d }) => ({ ...d, matched: rank < 2 ? 'name' : 'other' }));
  s = scope('m.corp_id');
  out.vms = db.prepare(`SELECT m.vm_key AS key, m.name, m.ip, m.power, m.host_name AS host, m.corp_id AS corpId, c.code AS corpCode, m.vcenter_id AS vcenterId, v.name AS vcenterName,
      CASE WHEN m.name LIKE ? ESCAPE '\\' THEN 0 WHEN m.name LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END AS rank
    FROM vms m JOIN devices v ON v.id = m.vcenter_id JOIN corporations c ON c.id = m.corp_id
    WHERE (m.name LIKE ? ESCAPE '\\' OR m.ip LIKE ? ESCAPE '\\') AND v.status != 'retired'${s.sql}
    ORDER BY rank, m.name LIMIT ?`).all(prefix, like, like, like, ...s.args, LIMIT.vms)
    .map(({ rank, ...v }) => ({ ...v, matched: rank < 2 ? 'name' : 'ip' }));
  s = scope('sv.corp_id');
  out.services = db.prepare(`SELECT sv.id, sv.name, sv.key, sv.tier, sv.owner, sv.corp_id AS corpId, c.code AS corpCode,
      CASE WHEN sv.name LIKE ? ESCAPE '\\' OR sv.key LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS rank
    FROM services sv JOIN corporations c ON c.id = sv.corp_id
    WHERE (sv.name LIKE ? ESCAPE '\\' OR sv.key LIKE ? ESCAPE '\\' OR sv.owner LIKE ? ESCAPE '\\')${s.sql}
    ORDER BY rank, sv.tier, sv.name LIMIT ?`).all(prefix, prefix, like, like, like, ...s.args, LIMIT.services)
    .map(({ rank, ...x }) => x);
  return out;
}

export function searchRouter(db) {
  const r = express.Router();
  r.get('/search', requireAuth, (req, res) => res.json(quickSearch(db, req.user, req.query.q)));
  return r;
}
