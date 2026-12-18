// 물리 서버 한 대 — 컴퓨팅 › 물리 서버에서 서버를 누르면 여는 화면(#/compute/server?id=). 조회만.
//   하드웨어 구성 요소(Redfish) · 구성(모델·시리얼·BIOS·BMC·버전 기준선) · 수명(보증·EOL) · 걸린 서비스 · 최근 이벤트를 한 곳에,
//   ESXi 호스트면 소속 클러스터와 이 호스트의 VM(사용률 마지막 표본·서비스)까지. 판정은 각 모듈의 것을 그대로 쓴다
//   (서버 줄 = serversView, 부품 = partsOf, 기준선 = deviceBaselines, 서비스 = servicesForDevices, VM 점검 = vmCell).
import { serversView, vmCell, PARTS, PART_TEXT, SOON_DAYS } from './compute.js';
import { deviceBaselines } from '../baseline/baselines.js';
import { servicesForDevices } from '../service/impact.js';
import { vmServiceMatcher } from '../service/services.js';
import { KIND_LABEL } from '../edge/events.js';
import { hostSecurityOf, SECURE_SINCE_FIELDS } from './hostSecurity.js';
import { bootOf, REBOOT_RECENT_HOURS } from './hostBoot.js';
import { hostNicsOf, nicOf, NIC_STALE_MIN } from '../hostnet/nics.js';
import { hostPathsOf, pathOf, PATH_STALE_MIN } from '../hoststor/paths.js';
import { hostSensorsOf, sensorOf, SENSOR_STALE_MIN } from '../hosthw/sensors.js';
import { clusterDrift, driftForHost } from '../hostnet/portgroups.js';
import { bmcNewSigs, logSig } from '../hwlog/bmcNew.js';

const DAY = 86400000;
const EVENT_DAYS = 14;
const MAX_EVENTS = 30;
const HEALTH_RANK = { critical: 0, warning: 1, ok: 2 };
const PART_OF = Object.fromEntries(Object.entries(PARTS).flatMap(([part, kinds]) => kinds.map((k) => [k, part])));

/** dev = { id, corp_id, datacenter_id, type } (조회 범위 확인은 라우트가 한다). 서버 종류가 아니면 null. */
const LOG_RECENT_MS = 7 * 86400000;
/** 저장된 하드웨어 기록(이미 정제됨)을 한 번 더 모양만 맞춘다 — 새것부터. */
export function hwLogsOf(list) {
  return list.filter((l) => l && typeof l === 'object' && (l.severity === 'warning' || l.severity === 'critical')).slice(0, 20).map((l) => ({
    at: typeof l.at === 'number' ? l.at : null, severity: l.severity, message: typeof l.message === 'string' ? l.message : '', msgId: typeof l.msgId === 'string' ? l.msgId : null,
    source: typeof l.source === 'string' ? l.source : null,
  })).sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity));
}

export function serverDetail(db, dev, at = Date.now()) {
  const corp = db.prepare('SELECT id, code, name FROM corporations WHERE id = ?').get(dev.corp_id);
  const view = serversView(db, [corp], at, { datacenterId: dev.datacenter_id });
  const dc = view.datacenters[0];
  const s = dc?.servers.find((x) => x.id === dev.id);
  if (!s) return null;

  // 하드웨어 구성 요소 — 나쁜 것 먼저, 같은 부분끼리
  let comps = [];
  let logs = null; // BMC 하드웨어 기록(엣지 0.12.0+, 정제된 값) — null = 모름(옛 엣지·알려진 로그 없음), [] = 경고 없음
  const hwRow = db.prepare('SELECT data FROM device_hardware WHERE device_id = ?').get(dev.id);
  if (hwRow?.data) {
    try {
      const data = JSON.parse(hwRow.data);
      if (Array.isArray(data?.logs)) {
        // 새 위험 기록(처음 본 지 24시간 안, 알림 대상 — hwlog/bmcNew.js)은 isNew
        const fresh = bmcNewSigs(db, dev.id, at);
        logs = hwLogsOf(data.logs).map((l) => ({ ...l, isNew: fresh.has(logSig(l)) }));
      }
      if (Array.isArray(data?.components)) {
        comps = data.components.filter((c) => c && typeof c === 'object').slice(0, 300).map((c) => ({
          kind: String(c.kind || ''), part: PART_OF[c.kind] || 'other', name: String(c.name || '').slice(0, 120), health: c.health in HEALTH_RANK ? c.health : null,
          reading: typeof c.reading === 'number' ? c.reading : null, unit: typeof c.unit === 'string' ? c.unit.slice(0, 12) : '', threshold: typeof c.threshold === 'number' ? c.threshold : null,
        })).sort((a, b) => (HEALTH_RANK[a.health] ?? 3) - (HEALTH_RANK[b.health] ?? 3) || a.part.localeCompare(b.part) || a.name.localeCompare(b.name));
      }
    } catch { comps = []; }
  }

  const baselines = deviceBaselines(db, dev.id);
  const services = servicesForDevices(db, dev.corp_id, [dev.id], at);
  const events = db.prepare(`SELECT id, kind, started_at, ended_at, value, threshold, detail, acked_at, muted FROM events
    WHERE device_id = ? AND (ended_at IS NULL OR started_at >= ?) ORDER BY ended_at IS NOT NULL, started_at DESC LIMIT ?`).all(dev.id, at - EVENT_DAYS * DAY, MAX_EVENTS)
    .map((e) => ({ id: e.id, kind: e.kind, kindLabel: KIND_LABEL[e.kind] || e.kind, startedAt: e.started_at, endedAt: e.ended_at, value: e.value, threshold: e.threshold, detail: e.detail, acked: !!e.acked_at, muted: !!e.muted }));

  // ESXi 호스트 — 클러스터의 호스트 값(코어·메모리)과 이 호스트의 VM
  let host = null;
  if (s.type === 'esxi_host') {
    let hj = null;
    if (s.role.vcenterId) {
      const c = db.prepare('SELECT hosts_json FROM clusters WHERE vcenter_id = ? AND name = ?').get(s.role.vcenterId, s.role.cluster);
      try { hj = c ? JSON.parse(c.hosts_json).find((h) => h.name === s.name) || null : null; } catch { hj = null; }
    }
    const rows = db.prepare(`SELECT v.*, d.name AS vcenter_name FROM vms v JOIN devices d ON d.id = v.vcenter_id WHERE v.host_id = ? ORDER BY v.power != 'on', v.name`).all(dev.id);
    const match = rows.length ? vmServiceMatcher(db, [dev.corp_id]) : null;
    const svcName = new Map(db.prepare('SELECT id, name FROM services WHERE corp_id = ?').all(dev.corp_id).map((x) => [x.id, x.name]));
    const vms = rows.map((r) => {
      const sid = match(r).sid;
      return { ...vmCell(r, at), vcenterId: r.vcenter_id, vcenter: r.vcenter_name, service: sid ? { id: sid, name: svcName.get(sid) || '' } : null };
    });
    const on = vms.filter((v) => v.power === 'on');
    const vcpuOn = on.reduce((a, v) => a + (v.cpu || 0), 0);
    const memMbOn = on.reduce((a, v) => a + (v.memMb || 0), 0);
    // 보안 구성(엣지 0.13.0) — 가상화 화면과 같은 판정. 읽은 적이 없으면 null
    let cfg = null;
    try { cfg = JSON.parse(db.prepare('SELECT data FROM device_config WHERE device_id = ?').get(dev.id)?.data || 'null'); } catch { cfg = null; }
    const changed = Object.fromEntries(db.prepare('SELECT field, MAX(ts) AS ts FROM config_changes WHERE device_id = ? AND field IN (SELECT value FROM json_each(?)) GROUP BY field')
      .all(dev.id, JSON.stringify(SECURE_SINCE_FIELDS)).map((r) => [r.field, r.ts]));
    const sec = hostSecurityOf(cfg, changed, at);
    host = {
      cluster: s.role.cluster, vcenterId: s.role.vcenterId, vcenter: s.role.vcenter, security: sec.known ? { values: sec.values, issues: sec.issues } : null,
      boot: (() => { const b = bootOf(cfg, at); return b.known ? { rebootRequired: b.rebootRequired, bootAt: b.bootAt, uptimeDays: b.uptimeDays, recent: b.recent } : null; })(),
      // 물리 NIC 링크·업링크(엣지 0.16.0) — 가상화 화면과 같은 판정(hostnet/nics.js). 받은 적이 없으면 null
      nics: nicOf(hostNicsOf(db, [dev.id]).get(dev.id), at), nicStaleMin: NIC_STALE_MIN,
      // 스토리지 경로(멀티패스, 엣지 0.20.0) — 가상화 화면과 같은 판정(hoststor/paths.js). 받은 적이 없으면 null
      paths: pathOf(hostPathsOf(db, [dev.id]).get(dev.id), at), pathStaleMin: PATH_STALE_MIN,
      // vCenter 하드웨어 센서(엣지 0.21.0) — Redfish 와 출처가 다르다(hosthw/sensors.js). 받은 적이 없으면 null
      sensors: sensorOf(hostSensorsOf(db, [dev.id]).get(dev.id), at), sensorStaleMin: SENSOR_STALE_MIN,
      // 같은 클러스터 호스트와 다른 네트워크 구성(엣지 0.18.0, hostnet/portgroups.js) — 비교할 수 없으면 null
      netDrift: s.role.vcenterId && s.role.cluster ? driftForHost(clusterDrift(db, dev.corp_id, s.role.vcenterId, s.role.cluster, at), s.name) : null,
      cores: hj?.cores ?? null, memTotalMb: hj?.memTotalMb ?? null, connection: hj?.connection ?? null,
      vms, vmsOn: on.length, vcpuOn, memGbOn: Math.round(memMbOn / 1024),
      // 이 호스트만의 vCPU:코어 · 메모리 할당(켜진 VM 설정 합 ÷ 물리) — 클러스터 과할당과 같은 식, 못 읽으면 null
      vcpuRatio: hj?.cores > 0 && on.every((v) => v.cpu > 0) ? Math.round((vcpuOn / hj.cores) * 100) / 100 : null,
      memAllocPct: hj?.memTotalMb > 0 && on.every((v) => v.memMb > 0) ? Math.round((memMbOn / hj.memTotalMb) * 1000) / 10 : null,
    };
  }

  // 살펴볼 것 — 사실만(추정은 추정이라고)
  const checks = [];
  const add = (level, text) => checks.push({ level, text });
  if (s.state === 'down') add('bad', '장비가 장애로 보고됐습니다.');
  else if (s.state === 'stale') add('warn', '보고가 끊겼습니다 — 엣지·수집 경로를 먼저 확인하세요.');
  const badParts = comps.filter((c) => c.health === 'critical'); const warnParts = comps.filter((c) => c.health === 'warning');
  if (badParts.length) add('bad', `하드웨어 위험: ${badParts.slice(0, 4).map((c) => c.name).join(', ')}${badParts.length > 4 ? ` 외 ${badParts.length - 4}개` : ''}.`);
  if (warnParts.length) add('warn', `하드웨어 경고: ${warnParts.slice(0, 4).map((c) => c.name).join(', ')}${warnParts.length > 4 ? ` 외 ${warnParts.length - 4}개` : ''}.`);
  if (host && s.maint && host.vmsOn) add('warn', `유지보수 모드 ${s.maint.days}일째인데 켜진 VM 이 ${host.vmsOn}대 있습니다.`);
  else if (s.maint) add('info', `vCenter 유지보수 모드 ${s.maint.days}일째입니다.`);
  for (const [label, days, ymd] of [['보증', s.warrantyDays, s.warrantyUntil], ['EOL', s.eolDays, s.eolDate]]) {
    if (days === null) continue;
    if (days < 0) add('warn', `${label}이 ${-days}일 지났습니다(${ymd}).`);
    else if (days <= SOON_DAYS) add('info', `${label}까지 ${days}일 남았습니다(${ymd}).`);
  }
  const below = baselines.filter((b) => b.status === 'below');
  if (below.length) add('warn', `버전 기준 미달: ${below.map((b) => `${b.fieldLabel} ${b.value ?? '—'} < ${b.minimum}`).join(', ')}.`);
  const open = events.filter((e) => !e.endedAt);
  if (open.length) add(open.some((e) => e.kind === 'down' || e.kind === 'hardware') ? 'bad' : 'warn', `열린 이벤트 ${open.length}건: ${[...new Set(open.map((e) => e.kindLabel))].join(', ')}.`);
  if (host && host.vmsOn && services.length) add('info', `이 호스트가 멈추면 영향받는 서비스: ${services.map((x) => x.name).join(', ')} (켜진 VM ${host.vmsOn}대).`);
  if (host?.boot?.rebootRequired) add('warn', '재부팅이 필요합니다 — 설치한 패치·구성이 재부팅 뒤에 적용됩니다(유지보수 모드로 VM 을 옮긴 뒤).');
  if (host?.boot?.recent) add('info', `${REBOOT_RECENT_HOURS}시간 안에 재부팅했습니다 — 계획한 재부팅인지 확인하세요.`);
  for (const i of host?.security?.issues || []) {
    const tail = i.key === 'ssh' || i.key === 'shell' ? (i.level === 'warn' ? '. 작업이 끝났으면 끄세요' : '. 작업 중으로 보입니다') : '';
    add(i.level, `ESXi 보안 구성: ${i.text}${tail}.`);
  }
  for (const i of host?.nics?.issues || []) {
    add(i.level === 'bad' && s.maint ? 'warn' : i.level, `물리 NIC: ${i.text}${i.level === 'bad' && host.vmsOn ? ` — 켜진 VM ${host.vmsOn}대` : ''}.`);
  }
  const drift = host?.netDrift || [];
  for (const x of drift.filter((i) => i.level === 'warn')) add('warn', `네트워크 구성(같은 클러스터 호스트와 비교): ${x.text}.`);
  const driftInfo = drift.filter((i) => i.level === 'info');
  if (driftInfo.length) add('info', `켜진 VM 이 쓰지 않는 표준 포트그룹 ${driftInfo.length}개가 같은 클러스터 호스트와 다릅니다(${driftInfo.slice(0, 3).map((x) => `'${x.name}'`).join(', ')}${driftInfo.length > 3 ? ' 외' : ''}).`);
  if (host?.nics?.stale) add('info', `물리 NIC 링크를 ${NIC_STALE_MIN}분 넘게 받지 못했습니다 — 마지막으로 받은 값을 보여 줍니다(판정하지 않음).`);
  for (const i of host?.paths?.issues || []) {
    add(i.level === 'bad' && s.maint ? 'warn' : i.level, `${i.text}${i.level === 'bad' && host.vmsOn ? ` — 켜진 VM ${host.vmsOn}대` : ''}.`);
  }
  for (const i of host?.sensors?.issues || []) add(i.level === 'bad' && s.maint ? 'warn' : i.level, `vCenter ${i.text}.`);
  if (host?.sensors?.stale) add('info', `vCenter 하드웨어 센서를 ${SENSOR_STALE_MIN}분 넘게 받지 못했습니다 — 마지막으로 받은 값을 보여 줍니다(판정하지 않음).`);
  if (host?.paths?.stale) add('info', `스토리지 경로를 ${PATH_STALE_MIN}분 넘게 받지 못했습니다 — 마지막으로 받은 값을 보여 줍니다(판정하지 않음).`);
  const recent = (logs || []).filter((l) => l.severity === 'critical' && l.at !== null && l.at >= at - LOG_RECENT_MS);
  if (recent.length) add('warn', `BMC 하드웨어 기록 — 최근 7일 위험 ${recent.length}건: ${recent[0].message || recent[0].msgId || '(내용 없음)'}`);
  const rank = { bad: 0, warn: 1, info: 2 };
  checks.sort((a, b) => rank[a.level] - rank[b.level]);

  const partSummary = Object.keys(PARTS).map((p) => {
    const xs = comps.filter((c) => c.part === p);
    return { part: p, label: PART_TEXT[p], count: xs.length, bad: xs.filter((c) => c.health === 'critical').length, warn: xs.filter((c) => c.health === 'warning').length, tone: s.hw?.parts?.[p] ?? null };
  });
  return {
    server: { ...s, datacenterCode: dc.code, datacenterName: dc.name, corpName: corp.name },
    components: comps, partSummary, baselines, services, events, host, checks, soonDays: SOON_DAYS, logs,
  };
}
