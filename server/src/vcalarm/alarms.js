// vCenter 경보 — vCenter 가 직접 띄운 경보(triggeredAlarmState)를 vCenter 장비 단위로 보관하고, 확인 안 된 빨강 경보가 있으면 이벤트로 연다.
//
//   이벤트(kind 'vcalarm', vCenter 장비): 확인(acknowledge)되지 않은 빨강(red) 경보가 1건 이상이면 열림(값 = 건수, 최신값, 내용 = 경보 이름 @ 대상),
//   0건이면 닫힘. 노랑(yellow)·확인된 경보는 화면에만 보인다. 이번 보고에 경보 목록이 없으면(못 읽음·끔) 판단하지 않는다.
//   vCenter 에서 경보를 확인(Acknowledge)하면 다음 보고에서 닫힌다 — 포탈의 '확인' 과는 별개다.
export const MAX_ALARMS = 1000;
const KEY_RE = /^[\w.:\-]{1,128}$/;
export const ENTITY_TYPES = { Datacenter: '데이터센터', ClusterComputeResource: '클러스터', HostSystem: '호스트', Datastore: '데이터스토어', VirtualMachine: 'VM', Folder: '폴더' };

const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/** 엣지 경보 목록 정제 — 배열이 아니면 null(판단 안 함). 아는 필드만·키 중복은 첫 것만·상한. 시작 시각은 받은 시각을 넘지 못한다. */
export function sanitizeAlarms(list, receivedAt = Date.now()) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const a of list) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || typeof a.key !== 'string' || !KEY_RE.test(a.key) || seen.has(a.key)) continue;
    if (a.status !== 'red' && a.status !== 'yellow') continue;
    seen.add(a.key);
    const t = typeof a.time === 'string' ? Date.parse(a.time) : NaN;
    out.push({
      key: a.key, entityType: Object.hasOwn(ENTITY_TYPES, a.entityType) ? a.entityType : null, entity: str(a.entity, 200), alarm: str(a.alarm, 200) || '이름 모름',
      status: a.status, since: Number.isFinite(t) ? Math.min(t, receivedAt) : null, acknowledged: a.acknowledged === true,
    });
    if (out.length >= MAX_ALARMS) break;
  }
  return out;
}

/** 이벤트 조건 — 확인 안 된 빨강 경보(오래된 순). */
export const alarmCondition = (items) => items.filter((a) => a.status === 'red' && !a.acknowledged).sort((x, y) => (x.since ?? Infinity) - (y.since ?? Infinity));

export function alarmDetail(red) {
  return `${red.slice(0, 3).map((a) => `${a.alarm} @ ${a.entity || '?'}`).join(' · ')}${red.length > 3 ? ` 외 ${red.length - 3}` : ''}`;
}

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서. 있던 경보는 처음 본 시각을 지키고, 이번 목록에 없는 경보는 지운다. */
export function alarmWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO vc_alarms (vcenter_id, a_key, corp_id, entity_type, entity, alarm, status, since, acknowledged, first_seen, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (vcenter_id, a_key) DO UPDATE SET entity_type = excluded.entity_type, entity = excluded.entity, alarm = excluded.alarm, status = excluded.status,
      since = excluded.since, acknowledged = excluded.acknowledged, updated_at = excluded.updated_at`);
  const gone = db.prepare('DELETE FROM vc_alarms WHERE vcenter_id = ? AND updated_at < ?');
  return (vcenterId, items, at) => {
    for (const a of items) up.run(vcenterId, a.key, corpId, a.entityType, a.entity, a.alarm, a.status, a.since, a.acknowledged ? 1 : 0, at, at);
    gone.run(vcenterId, at);
  };
}

const aOut = (r) => ({
  vcenterId: r.vcenter_id, key: r.a_key, entityType: r.entity_type, entity: r.entity, alarm: r.alarm, status: r.status,
  since: r.since, acknowledged: r.acknowledged === 1, firstSeen: r.first_seen, updatedAt: r.updated_at, vcenterName: r.vcenter_name,
});
const ORDER = "ORDER BY a.status = 'red' DESC, a.acknowledged, COALESCE(a.since, a.first_seen)";

export function vcenterAlarms(db, vcenterId) {
  return db.prepare(`SELECT a.*, v.name AS vcenter_name FROM vc_alarms a JOIN devices v ON v.id = a.vcenter_id WHERE a.vcenter_id = ? ${ORDER} LIMIT 500`).all(vcenterId).map(aOut);
}

/** ESXi 장비 — 같은 법인 vCenter 가 이 호스트(이름) 에 띄운 경보. */
export function hostAlarms(db, corpId, hostName) {
  return db.prepare(`SELECT a.*, v.name AS vcenter_name FROM vc_alarms a JOIN devices v ON v.id = a.vcenter_id
    WHERE a.corp_id = ? AND v.status != 'retired' AND a.entity_type = 'HostSystem' AND a.entity = ? ${ORDER} LIMIT 200`).all(corpId, hostName).map(aOut);
}

/**
 * 조회 범위의 vCenter 경보 — corpIds 는 볼 수 있는 법인만. status('red'|'yellow'|null) · unacked(확인 안 된 것만) ·
 * datacenterIds(vCenter 의 데이터센터) · name(경보·대상·vCenter 이름 일부). 위험·미확인·오래된 순. { total, rows }
 */
export function listVcAlarms(db, corpIds, { status = null, unacked = false, datacenterIds = [], name = null, limit = 200 } = {}) {
  const where = ["v.status != 'retired'", 'a.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [JSON.stringify(corpIds)];
  if (status) { where.push('a.status = ?'); args.push(status); }
  if (unacked) where.push('a.acknowledged = 0');
  if (datacenterIds.length) { where.push('v.datacenter_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(datacenterIds)); }
  if (name) { where.push("(instr(lower(a.alarm), ?) > 0 OR instr(lower(COALESCE(a.entity, '')), ?) > 0 OR instr(lower(v.name), ?) > 0)"); const n = String(name).toLowerCase().slice(0, 64); args.push(n, n, n); }
  const FROM = `FROM vc_alarms a JOIN devices v ON v.id = a.vcenter_id JOIN corporations k ON k.id = a.corp_id LEFT JOIN datacenters d ON d.id = v.datacenter_id WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n ${FROM}`).get(...args).n;
  const rows = db.prepare(`SELECT a.*, v.name AS vcenter_name, k.code AS corp_code, d.code AS dc_code ${FROM} ${ORDER} LIMIT ?`).all(...args, limit)
    .map((r) => ({ ...aOut(r), corpId: r.corp_id, corpCode: r.corp_code, datacenterCode: r.dc_code }));
  return { total, rows };
}
