// 하드웨어·환경 사실 — 주간 리포트(그 주)와 아침 요약(지난 24시간)이 같이 쓴다(판정 하나).
//   흡기 = 데이터센터 묶음 롤업(metrics_group_dc, 1시간) inlet_max 의 기간 최고 — ASHRAE 권장 18~27°C · A1 허용 32°C.
//   하드웨어 이상 이벤트 = 기간 안에 열린 것. BMC 위험 기록 = 마지막 수집에 남은 기록 중 기간 안(엣지 0.12.0+, 기록을 읽은 서버가 없으면 null).
//   교체 대상 = 지금 기준(보증·EOL 중 이른 날 — compute/refresh.js dueOf): 지남 · soonDays 안 · 모름.
import { effectiveWarrantySql } from '../warranty/warranty.js';
import { dueOf } from './refresh.js';
import { kstDay } from '../util/dailyTrend.js';

export const INLET_RECOMMENDED_MAX = 27; // ASHRAE 권장 범위 위 끝(18~27°C)
export const INLET_ALLOWED_MAX = 32; // ASHRAE A1 허용 상한
const DAY = 86400000;

/** 법인 1곳. 서버(ESXi·물리)가 없으면 null. */
export function hardwareFacts(db, corpId, from, to, at, soonDays) {
  const servers = db.prepare(`SELECT d.id, d.eol_date, ${effectiveWarrantySql('d')} AS warranty_until, h.data FROM devices d LEFT JOIN device_hardware h ON h.device_id = d.id
    WHERE d.corp_id = ? AND d.status != 'retired' AND d.type IN ('esxi_host', 'server')`).all(corpId);
  if (!servers.length) return null;
  const inlet = db.prepare(`SELECT g.datacenter_id AS id, dc.code, MAX(g.inlet_max) AS maxc FROM metrics_group_dc g JOIN datacenters dc ON dc.id = g.datacenter_id
    WHERE g.corp_id = ? AND g.res = 3600 AND g.bucket >= ? AND g.bucket < ? AND g.inlet_max IS NOT NULL GROUP BY g.datacenter_id`)
    .all(corpId, Math.floor(from / 1000), Math.floor(to / 1000)).map((r) => ({ datacenterId: r.id, code: r.code, maxC: Math.round(r.maxc * 10) / 10 }))
    .sort((a, b) => b.maxC - a.maxC || a.code.localeCompare(b.code));
  const ev = db.prepare("SELECT COUNT(*) AS n FROM events WHERE corp_id = ? AND kind = 'hardware' AND started_at >= ? AND started_at < ?").get(corpId, from, to).n;
  const evDevices = db.prepare("SELECT COUNT(DISTINCT device_id) AS n FROM events WHERE corp_id = ? AND kind = 'hardware' AND started_at >= ? AND started_at < ?").get(corpId, from, to).n;
  let bmcKnown = 0; let bmcCritical = 0; let bmcDevices = 0;
  for (const r of servers) {
    if (!r.data) continue;
    let logs;
    try { logs = JSON.parse(r.data)?.logs; } catch { logs = null; }
    if (!Array.isArray(logs)) continue;
    bmcKnown += 1;
    const n = logs.filter((l) => l && l.severity === 'critical' && typeof l.at === 'number' && l.at >= from && l.at < to).length;
    if (n) { bmcCritical += n; bmcDevices += 1; }
  }
  const today = kstDay(at);
  const soonEnd = new Date(Date.parse(`${today}T00:00:00Z`) + soonDays * DAY).toISOString().slice(0, 10);
  let past = 0; let soon = 0; let unknown = 0;
  for (const r of servers) {
    const due = dueOf({ warrantyUntil: r.warranty_until, eolDate: r.eol_date });
    if (!due) unknown += 1;
    else if (due.ymd < today) past += 1;
    else if (due.ymd <= soonEnd) soon += 1;
  }
  return {
    servers: servers.length,
    inlet: { datacenters: inlet, overRecommended: inlet.filter((x) => x.maxC > INLET_RECOMMENDED_MAX).length, overAllowed: inlet.filter((x) => x.maxC > INLET_ALLOWED_MAX).length },
    events: { opened: ev, devices: evDevices },
    bmc: bmcKnown ? { known: bmcKnown, critical: bmcCritical, devices: bmcDevices } : null,
    refresh: { past, soon, soonDays, unknown },
  };
}
