// vCenter 유지보수 모드 호스트 — 엣지가 ESXi 호스트 보고에 싣는 vcMaintenance(참/거짓)를 기록한다.
//   참: 처음 본 시각(since)을 지키고 마지막으로 본 시각(seen_at)만 갱신 · 거짓: 지운다 · 값 없음(옛 엣지·vCenter 를 거치지 않은 보고): 건드리지 않는다.
// 쓰임 ① 알림 자동 무음(설정 alerting.vcMaintMute, 기본 켬) — 패치·재부팅 중 '꺼짐·응답 없음' 알림을 보내지 않는다(이벤트는 남긴다).
//        seen_at 이 MAINT_FRESH_MS 안일 때만 — 엣지가 멈춰 소식이 끊기면 2시간 뒤 무음이 풀린다.
//     ② 오래된 유지보수 모드(alerting.maintLongDays, 기본 3일) — 클러스터 용량에서 빠진 채 잊힌 호스트를 용량 화면·아침 요약에 보인다.
// 일수는 '처음 본 때부터' 다 — vCenter 속성에는 들어간 시각이 없다(이 기능을 켜기 전부터 유지보수 모드였던 호스트는 켠 때부터 센다).
import { getAlerting } from '../settings.js';

export const MAINT_FRESH_MS = 2 * 3600000;
const DAY = 86400000;

/** 보고 반영 — (장비 id, 참/거짓/null, 관측 시각). 늦게 온 옛 '거짓' 이 새 '참' 을 지우지 않게 seen_at 과 비교한다. */
export function maintWriter(db, corpId) {
  const upsert = db.prepare(`INSERT INTO host_maintenance (device_id, corp_id, since, seen_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET corp_id = excluded.corp_id, seen_at = MAX(host_maintenance.seen_at, excluded.seen_at)`);
  const del = db.prepare('DELETE FROM host_maintenance WHERE device_id = ? AND seen_at <= ?');
  return (deviceId, flag, at) => {
    if (flag === true) upsert.run(deviceId, corpId, at, at);
    else if (flag === false) del.run(deviceId, at);
  };
}

/** 법인에서 지금 무음으로 볼 유지보수 모드 호스트 id(설정이 꺼져 있으면 빈 집합). 법인은 장비 표 기준(이관 직후 옛 행을 믿지 않는다). */
export function vcMaintMutedIds(db, corpId, at, alerting = getAlerting(db)) {
  if (!alerting.vcMaintMute) return new Set();
  return new Set(db.prepare(`SELECT m.device_id FROM host_maintenance m JOIN devices d ON d.id = m.device_id
    WHERE d.corp_id = ? AND d.status != 'retired' AND m.seen_at >= ?`).all(corpId, at - MAINT_FRESH_MS).map((r) => r.device_id));
}

/** 장비 하나 — 유지보수 모드면 { since, seenAt, days, long, fresh, muted }, 아니면 null. */
export function deviceMaint(db, deviceId, at, alerting = getAlerting(db)) {
  const m = db.prepare('SELECT since, seen_at FROM host_maintenance WHERE device_id = ?').get(deviceId);
  return m ? maintOut(m, at, alerting) : null;
}

const maintOut = (m, at, alerting) => {
  const days = Math.max(0, Math.floor((at - m.since) / DAY));
  const fresh = m.seen_at >= at - MAINT_FRESH_MS;
  return { since: m.since, seenAt: m.seen_at, days, long: at - m.since >= alerting.maintLongDays * DAY, fresh, muted: fresh && alerting.vcMaintMute };
};

/** 법인별 { hosts, long } — corpIds 는 볼 수 있는 법인만. 오래 소식이 없는(fresh 아님) 행은 세지 않는다. */
export function maintCountsByCorp(db, corpIds, at, alerting = getAlerting(db)) {
  const out = new Map();
  for (const r of db.prepare(`SELECT d.corp_id, COUNT(*) AS n, SUM(m.since <= ?) AS long_n FROM host_maintenance m JOIN devices d ON d.id = m.device_id
    WHERE d.status != 'retired' AND m.seen_at >= ? AND d.corp_id IN (SELECT value FROM json_each(?)) GROUP BY d.corp_id`)
    .all(at - alerting.maintLongDays * DAY, at - MAINT_FRESH_MS, JSON.stringify(corpIds))) {
    out.set(r.corp_id, { hosts: r.n, long: r.long_n || 0 });
  }
  return out;
}

/**
 * 유지보수 모드 호스트 목록(오래된 것 먼저) — corpIds 는 볼 수 있는 법인만. longOnly 면 기준 일수를 넘은 것만.
 * 소속 클러스터(있으면)와 그 클러스터의 N+1 상태를 같이 준다 — 유지보수 모드 호스트는 클러스터 여유에서 빠진다.
 */
export function listMaintHosts(db, corpIds, at, { longOnly = false, datacenterIds = [], limit = 200 } = {}, alerting = getAlerting(db)) {
  const where = ["d.status != 'retired'", 'm.seen_at >= ?', 'd.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [at - MAINT_FRESH_MS, JSON.stringify(corpIds)];
  if (longOnly) { where.push('m.since <= ?'); args.push(at - alerting.maintLongDays * DAY); }
  if (datacenterIds.length) { where.push('d.datacenter_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(datacenterIds)); }
  const rows = db.prepare(`SELECT m.*, d.name, d.corp_id AS dcorp, d.datacenter_id, k.code AS corp_code, dc.code AS dc_code, s.state, s.detail,
      (SELECT json_object('name', c.name, 'vcenter', v.name, 'status', c.status) FROM clusters c JOIN devices v ON v.id = c.vcenter_id, json_each(c.hosts_json) j
        WHERE c.corp_id = d.corp_id AND v.status != 'retired' AND json_extract(j.value, '$.name') = d.name LIMIT 1) AS cl
    FROM host_maintenance m JOIN devices d ON d.id = m.device_id JOIN corporations k ON k.id = d.corp_id LEFT JOIN datacenters dc ON dc.id = d.datacenter_id
    LEFT JOIN device_status s ON s.device_id = d.id
    WHERE ${where.join(' AND ')} ORDER BY m.since, d.name LIMIT ?`).all(...args, limit);
  return rows.map((r) => {
    let cluster = null;
    try { cluster = r.cl ? JSON.parse(r.cl) : null; } catch { cluster = null; }
    return {
      deviceId: r.device_id, name: r.name, corpId: r.dcorp, corpCode: r.corp_code, datacenterId: r.datacenter_id, datacenterCode: r.dc_code,
      state: r.state || 'unknown', cluster, ...maintOut(r, at, alerting),
    };
  });
}
