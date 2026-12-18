// ESXi 재부팅 — 재부팅 필요(vSphere summary.rebootRequired: 설치한 패치·구성이 재부팅 뒤 적용)와 부팅 시각(runtime.bootTime, 엣지 0.14.0).
//   부팅 시각은 구성(device_config)에 분 단위로 저장되고, 바뀌면 구성 변경 기록에 '부팅 시각' 변경으로 남는다 = 재부팅 기록(추이 표시·사건 직전 변경·타임라인).
//   판정 하나 — 가상화 화면·물리 서버 한 대가 같이 쓴다. 재부팅 필요 = 주의, 24시간 안 재부팅 = 참고(계획한 것인지 확인). 못 읽은 값은 세지 않는다.
import { SEC } from '../inventory/inventory.js';

export const REBOOT_RECENT_HOURS = 24;
const HOUR = 3600000;
const DAY = 86400000;

/** cfg = 구성 값 → { known, bootAt(ms|null), uptimeDays, rebootRequired(true|false|null), recent } */
export function bootOf(cfg, at = Date.now()) {
  const bt = typeof cfg?.bootTime === 'string' ? Date.parse(cfg.bootTime) : NaN;
  const bootAt = Number.isFinite(bt) ? bt : null;
  const rr = cfg?.rebootRequired === SEC.NEEDED ? true : cfg?.rebootRequired === SEC.NONE ? false : null;
  return {
    known: bootAt !== null || rr !== null, bootAt, rebootRequired: rr,
    uptimeDays: bootAt === null ? null : Math.max(0, Math.floor((at - bootAt) / DAY)),
    recent: bootAt !== null && at - bootAt >= 0 && at - bootAt < REBOOT_RECENT_HOURS * HOUR,
  };
}

/** 법인들의 ESXi 재부팅 수(퇴역 제외) — 컴퓨팅 요약·아침 요약·주간 리포트. 구성을 못 읽은 호스트는 세지 않는다. → { known, rebootRequired, recent } */
export function bootCounts(db, corpIds, at = Date.now()) {
  const out = { known: 0, rebootRequired: 0, recent: 0 };
  if (!corpIds.length) return out;
  for (const r of db.prepare(`SELECT c.data FROM device_config c JOIN devices d ON d.id = c.device_id
    WHERE d.type = 'esxi_host' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))) {
    let cfg = null;
    try { cfg = JSON.parse(r.data); } catch { cfg = null; }
    const b = bootOf(cfg, at);
    if (!b.known) continue;
    out.known += 1;
    if (b.rebootRequired === true) out.rebootRequired += 1;
    if (b.recent) out.recent += 1;
  }
  return out;
}

const names = (xs) => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ' 외' : ''}`;
const agoH = (ms) => (ms < HOUR ? `${Math.max(1, Math.floor(ms / 60000))}분 전` : `${Math.floor(ms / HOUR)}시간 전`);

/** 클러스터 볼 것 줄 — hosts = [{ name, deviceId, boot }]. 재부팅 필요(주의) · 24시간 안 재부팅(참고), 종류마다 한 줄. 한 대면 그 서버로. */
export function bootChecks(cluster, hosts, at = Date.now()) {
  const out = [];
  const one = (xs) => (xs.length === 1 ? { host: xs[0].name, deviceId: xs[0].deviceId ?? null } : {});
  const need = hosts.filter((h) => h.boot?.rebootRequired === true);
  if (need.length) out.push({ level: 'warn', kind: 'reboot', cluster: cluster.key, ...one(need), text: `${cluster.name}: 재부팅이 필요한 호스트 ${need.length}대(${names(need.map((h) => h.name))}) — 설치한 패치·구성이 재부팅 뒤에 적용됩니다.` });
  const recent = hosts.filter((h) => h.boot?.recent);
  if (recent.length) {
    const when = recent.length === 1 ? ` ${agoH(at - recent[0].boot.bootAt)}` : '';
    out.push({ level: 'info', kind: 'reboot', cluster: cluster.key, ...one(recent), text: `${cluster.name}: ${REBOOT_RECENT_HOURS}시간 안에 재부팅한 호스트 ${recent.length}대(${names(recent.map((h) => h.name))})${when} — 계획한 재부팅인지 확인하세요.` });
  }
  return out;
}
