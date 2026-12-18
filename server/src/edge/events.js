// 장애 이벤트 — 엣지 보고로 상태가 바뀔 때 발생·복구를 남긴다.
//
//   down         : 엣지가 down 을 보고 → 열림, up 을 보고 → 닫힘. unknown 이면 판단하지 않고 그대로 둔다.
//   breach:<m>   : 지표가 임계치 이상 → 열림(값 갱신), 미만 → 닫힘. 값이 없으면(null) 그대로 둔다. 임계치가 없어지면 닫힘.
//   hardware     : 엣지가 보낸 Redfish 전체 상태가 warning·critical → 열림(내용 = 이상 부속), ok → 닫힘. 하드웨어 값이 없으면 그대로.
//   cert         : 엣지가 읽은 TLS 인증서의 남은 날수가 certDays(기본 30, 0 = 끔) 이하 → 열림, 갱신되어 넘으면 닫힘.
//                  점검 결과가 없거나 오류(TLS 아님·응답 없음)면 그대로 둔다. 인증서는 깜빡이지 않으므로 지속 시간을 적용하지 않는다.
//   port         : 스위치 err-disabled 포트가 1개 이상 → 열림(값 = 포트 수, 최신값), 0 이면 닫힘. 포트 정보가 없으면 그대로.
//   port_errors  : 스위치 포트 오류 증가분(직전 수집 이후)이 portErrors 이상 → 열림, 미만 → 닫힘. 임계치가 없으면 끔. 증가분을 모르면 그대로.
//   check        : 서비스 점검(HTTP) 중 하나라도 실패 → 열림(값 = 실패 수, 최신값, 내용 = 점검 이름: 이유), 결과가 온 점검이 모두 성공이거나 점검이 없으면 닫힘.
//                  이번 보고에 점검 결과가 없으면 그대로(엣지가 못 본 것은 판단하지 않는다).
//   log          : 엣지 syslog 요약에서 이번 주기 심각(emerg·alert·crit) 로그가 1건 이상 → 열림(값 = 건수, 최신값, 내용 = 가장 심각한 패턴),
//                  요약이 왔는데 0건이면 닫힘. syslog 를 켜지 않은 엣지(요약 없음)는 판단하지 않는다.
//   datastore    : vCenter 보고의 데이터스토어 중 사용률이 datastore(기본 85%, 0 = 끔) 이상이거나 접근 불가(유지보수 제외)인 곳이 있으면 열림
//                  (값 = 넘은 곳 최고 사용률, 최신값), 없으면 닫힘. 데이터스토어 목록이 없는 보고는 판단하지 않는다(datastore/datastores.js).
//   cluster      : vCenter 보고의 클러스터 중 호스트 1대 장애 시 메모리 사용률(N+1)이 clusterN1(기본 100%, 0 = 끔) 이상인 곳이 있으면 열림
//                  (값 = 가장 나쁜 곳, 최신값), 없으면 닫힘. 클러스터 목록이 없는 보고는 판단하지 않는다(cluster/clusters.js).
//   vcalarm      : vCenter 보고의 경보 중 확인 안 된 빨강이 1건 이상 → 열림(값 = 건수, 최신값, 내용 = 경보 @ 대상), 0건이면 닫힘.
//                  경보 목록이 없는 보고는 판단하지 않는다(vcalarm/alarms.js).
//   appliance    : vCenter 어플라이언스 상태(엣지 0.15.0+) 중 저장소·메모리·부하·스왑·DB 저장소·관리 서비스가 주황·빨강이거나 시스템 전체가 빨강 → 열림
//                  (값 = 걸린 항목 수, 최신값), 모두 읽었고 걸린 것이 없으면 닫힘. 상태를 못 읽은 보고는 판단하지 않는다(appliance/appliance.js).
//   bmclog       : BMC 하드웨어 기록(엣지 0.12.0+)에 처음 보는 위험 기록이 있으면 열림(값 = 처음 본 지 24시간 안의 새 위험 기록 수, 최신값),
//                  24시간이 지나 새 기록이 없으면 닫힘(hwlog/bmcNew.js). 전체 하드웨어 상태가 경고·위험이면 하드웨어 이벤트가 같은 기록을 싣고 있어 새로 열지 않는다.
//                  판정 근거(report.bmcNew)가 없는 보고는 판단하지 않는다. 지속 시간을 적용하지 않는다(기록은 깜빡이지 않는다).
//   forecast     : 보고가 아니라 인사이트 주기(10분)가 연다 — insight/forecastEvents.js(용량 예측상 fullDays 안에 100%).
//   stale        : 보고가 '수집 주기 × 3' 넘게 없으면 주기 점검(sweepStale)이 연다. 다음 보고가 오면 닫힌다.
// '판단할 수 없음' 은 열지도 닫지도 않는다 — 못 읽은 값을 정상으로도 장애로도 세지 않는다.
//
// 지속 시간(forMinutes > 0): down·breach 는 조건이 처음 보인 시각을 pending_conditions 에 적어 두고, 그 뒤 보고에서도
//   이어지며 forMinutes 가 지나야 이벤트를 연다(발생 시각 = 처음 보인 시각). 중간에 조건이 풀리면 대기를 지운다.
// 무음(점검 시간·운영 상태 '점검'): 이벤트는 열고 닫되 muted 로 표시하고 알림은 보내지 않는다.
import { COND_METRICS, condValue, staleAfterMs } from './health.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { effectiveMonitoring } from '../policy/engine.js';
import { enqueueEvents } from '../notify/notify.js';
import { mutedMap } from '../monitor/downtime.js';
import { assignIncident, closeIncidentIfDone } from '../incident/incidents.js';
import { getAlerting } from '../settings.js';
import { markSuppressed } from '../dependency/dependency.js';
import { datastorePct, datastoreCondition, datastoreDetail } from '../datastore/datastores.js';
import { clusterN1Pct, clusterCondition, clusterDetail } from '../cluster/clusters.js';
import { alarmCondition, alarmDetail } from '../vcalarm/alarms.js';
import { applianceCondition, applianceDetail } from '../appliance/appliance.js';
import { bmcNewDetail } from '../hwlog/bmcNew.js';

export const EVENT_RETENTION_MS = 90 * 24 * 3600 * 1000;

/**
 * 순수 함수 — 보고 1건과 열린 이벤트 종류로 열 것·닫을 것·갱신할 것을 정한다.
 * @returns {{ open: [{kind,value,threshold,detail}], close: [kind], update: [{kind,value}] }}
 */
export const DEFAULT_CERT_DAYS = 30;
const certDays = (thresholds) => (thresholds?.certDays == null ? DEFAULT_CERT_DAYS : thresholds.certDays);
const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10); // KST 날짜

export function diffConditions(report, thresholds, openKinds) {
  const open = []; const close = []; const update = [];
  const has = (k) => openKinds.has(k);
  const t = report.tls;
  const warn = certDays(thresholds);
  if (warn === 0) { if (has('cert')) close.push('cert'); } // 경고를 끄면 열린 것도 닫는다
  else if (t && t.daysLeft != null) {
    if (t.daysLeft <= warn) {
      if (!has('cert')) {
        const who = [t.subject && `CN ${t.subject}`, t.selfSigned ? '자체 서명' : t.issuer && `발급 ${t.issuer}`].filter(Boolean).join(' · ');
        open.push({ kind: 'cert', value: t.daysLeft, threshold: warn, detail: `${t.daysLeft < 0 ? '만료됨' : '만료'} ${ymd(t.notAfter)}${who ? ` · ${who}` : ''}` });
      } else update.push({ kind: 'cert', value: t.daysLeft }); // 남은 날수는 최신값으로(최댓값 아님)
    } else if (has('cert')) close.push('cert');
  }
  const net = report.network;
  const ed = net?.ports?.errDisabled ?? null;
  if (ed !== null) {
    if (ed > 0) {
      if (!has('port')) open.push({ kind: 'port', value: ed, threshold: null, detail: `err-disabled: ${(net.errDisabled || []).slice(0, 8).join(', ') || `${ed}개`}` });
      else update.push({ kind: 'port', value: ed });
    } else if (has('port')) close.push('port');
  }
  const pe = thresholds?.portErrors;
  if (pe == null) { if (has('port_errors')) close.push('port_errors'); }
  else if (net?.errorsDelta != null) {
    if (net.errorsDelta >= pe) {
      if (!has('port_errors')) open.push({ kind: 'port_errors', value: net.errorsDelta, threshold: pe, detail: (net.topErrors || []).slice(0, 5).map((e) => `${e.name} +${e.delta}`).join(', ') });
      else update.push({ kind: 'port_errors', value: net.errorsDelta });
    } else if (has('port_errors')) close.push('port_errors');
  }
  const ck = report.checks;
  if (ck) {
    if (ck.failing.length) {
      if (!has('check')) open.push({ kind: 'check', value: ck.failing.length, threshold: null, detail: ck.failing.slice(0, 4).map((f) => `${f.name}: ${f.reason}`).join(' · ') + (ck.failing.length > 4 ? ` 외 ${ck.failing.length - 4}` : '') });
      else update.push({ kind: 'check', value: ck.failing.length });
    } else if (has('check')) close.push('check');
  }
  const lg = report.logs;
  if (lg) {
    if (lg.critical > 0) {
      const top = lg.patterns.filter((p) => p.sev <= 2).slice(0, 3).map((p) => `${p.p} ×${p.n}`).join(' · ');
      if (!has('log')) open.push({ kind: 'log', value: lg.critical, threshold: null, detail: top.slice(0, 200) || `심각 로그 ${lg.critical}건` });
      else update.push({ kind: 'log', value: lg.critical });
    } else if (has('log')) close.push('log');
  }
  if (report.datastores) {
    const c = datastoreCondition(report.datastores, datastorePct(thresholds));
    if (c.over.length || c.inaccessible.length) {
      if (!has('datastore')) open.push({ kind: 'datastore', value: c.max, threshold: datastorePct(thresholds) || null, detail: datastoreDetail(c), acute: c.inaccessible.length > 0 });
      else update.push({ kind: 'datastore', value: c.max });
    } else if (has('datastore')) close.push('datastore');
  }
  if (report.clusters) {
    const c = clusterCondition(report.clusters, clusterN1Pct(thresholds));
    if (c.over.length) {
      if (!has('cluster')) open.push({ kind: 'cluster', value: c.max, threshold: clusterN1Pct(thresholds) || null, detail: clusterDetail(c) });
      else update.push({ kind: 'cluster', value: c.max });
    } else if (has('cluster')) close.push('cluster');
  }
  if (report.alarms) {
    const red = alarmCondition(report.alarms);
    if (red.length) {
      if (!has('vcalarm')) open.push({ kind: 'vcalarm', value: red.length, threshold: null, detail: alarmDetail(red) });
      else update.push({ kind: 'vcalarm', value: red.length });
    } else if (has('vcalarm')) close.push('vcalarm');
  }
  const apBad = applianceCondition(report.appliance);
  if (apBad) {
    if (apBad.length) {
      if (!has('appliance')) open.push({ kind: 'appliance', value: apBad.length, threshold: null, detail: applianceDetail(apBad) });
      else update.push({ kind: 'appliance', value: apBad.length });
    } else if (has('appliance')) close.push('appliance');
  }
  if (report.state === 'down') { if (!has('down')) open.push({ kind: 'down', value: null, threshold: null, detail: report.detail || '' }); }
  else if (report.state === 'up' && has('down')) close.push('down');
  if (has('stale')) close.push('stale');
  const hw = report.hardware?.health ?? null;
  if (hw === 'warning' || hw === 'critical') {
    if (!has('hardware')) open.push({ kind: 'hardware', value: null, threshold: null, detail: hardwareDetail(report.hardware) });
  } else if (hw === 'ok' && has('hardware')) close.push('hardware');
  const bn = report.bmcNew;
  if (bn) {
    if (bn.count > 0) {
      if (has('bmclog')) update.push({ kind: 'bmclog', value: bn.count });
      else if (hw !== 'warning' && hw !== 'critical') open.push({ kind: 'bmclog', value: bn.count, threshold: null, detail: bmcNewDetail(bn) });
    } else if (has('bmclog')) close.push('bmclog');
  }
  for (const m of COND_METRICS) {
    const k = `breach:${m}`;
    const th = thresholds?.[m];
    const v = condValue(report, m);
    if (th == null) { if (has(k)) close.push(k); continue; }
    if (v === null || v === undefined) continue;
    if (v >= th) { if (has(k)) update.push({ kind: k, value: v }); else open.push({ kind: k, value: v, threshold: th, detail: '' }); }
    else if (has(k)) close.push(k);
  }
  return { open, close, update };
}

/** 조건이 '확실히 아님' 인 종류 — 대기(pending)를 지울 근거. 값이 없거나 상태가 unknown 이면 넣지 않는다. */
const KIND_KO = { temp: '온도', fan: '팬', psu: '전원공급장치', drive: '디스크', controller: '컨트롤러', cpu: '프로세서', memory: '메모리' };
const HW_LOG_FRESH_MS = 86400000;
/**
 * 하드웨어 이벤트 내용 — 이상 부속, 그리고 BMC 하드웨어 기록(엣지 0.12.0+)에 지난 24시간 기록이 있으면 원인 한 줄
 * (전체 상태가 심각이면 위험 기록 먼저, 같은 등급이면 새것). 기록을 모르거나 오래됐으면 붙이지 않는다.
 */
export function hardwareDetail(hw, at = Date.now()) {
  const bad = (hw.components || []).filter((c) => c.health === 'warning' || c.health === 'critical');
  const head = hw.health === 'critical' ? '심각' : '경고';
  const base = `${head}: ${bad.length ? bad.slice(0, 6).map((c) => `${KIND_KO[c.kind] || c.kind} ${c.name}`).join(', ') + (bad.length > 6 ? ` 외 ${bad.length - 6}` : '') : '시스템 상태'}`;
  const logs = (Array.isArray(hw.logs) ? hw.logs : []).filter((l) => l && typeof l.at === 'number' && l.at >= at - HW_LOG_FRESH_MS && typeof l.message === 'string' && l.message);
  const rank = (l) => (hw.health === 'critical' && l.severity === 'critical' ? 0 : 1);
  const pick = logs.sort((a, b) => rank(a) - rank(b) || b.at - a.at)[0];
  return pick ? `${base} · BMC 기록: ${pick.message.slice(0, 120)}` : base;
}

export function falseKinds(report, thresholds) {
  const out = [];
  if (report.tls?.daysLeft != null && (certDays(thresholds) === 0 || report.tls.daysLeft > certDays(thresholds))) out.push('cert');
  if (report.state === 'up') out.push('down');
  if (report.network?.ports?.errDisabled === 0) out.push('port');
  if (report.checks && !report.checks.failing.length) out.push('check');
  if (report.logs && report.logs.critical === 0) out.push('log');
  if (thresholds?.portErrors == null || (report.network?.errorsDelta != null && report.network.errorsDelta < thresholds.portErrors)) out.push('port_errors');
  if (report.hardware?.health === 'ok') out.push('hardware');
  if (report.bmcNew && report.bmcNew.count === 0) out.push('bmclog');
  if (report.datastores) {
    const c = datastoreCondition(report.datastores, datastorePct(thresholds));
    if (!c.over.length && !c.inaccessible.length) out.push('datastore');
  }
  if (report.clusters && !clusterCondition(report.clusters, clusterN1Pct(thresholds)).over.length) out.push('cluster');
  if (report.alarms && !alarmCondition(report.alarms).length) out.push('vcalarm');
  if (applianceCondition(report.appliance)?.length === 0) out.push('appliance');
  for (const m of COND_METRICS) {
    const th = thresholds?.[m];
    const v = condValue(report, m);
    if (th == null || (v !== null && v !== undefined && v < th)) out.push(`breach:${m}`);
  }
  return out;
}

/**
 * 플래핑 판정기 — 새로 여는 이벤트가 '같은 장비·같은 종류가 최근 window 분 안에 count 번째(이상) 열림' 이면
 * { first: 이번이 딱 count 번째, count, windowMin } 를, 아니면 null 을 돌려준다. 설정 count 0 이면 늘 null.
 * 플래핑 이벤트는 기록·사건 묶기는 그대로 하고, 알림은 첫 판정 때 한 번만 보낸다(notify.enqueueEvents).
 */
export function flapChecker(db, at) {
  const { flapCount, flapWindowMin } = getAlerting(db);
  if (!flapCount) return () => null;
  const q = db.prepare('SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND kind = ? AND started_at >= ?');
  return (deviceId, kind) => {
    const n = q.get(deviceId, kind, at - flapWindowMin * 60000).n + 1; // 이번 것 포함
    return n >= flapCount ? { first: n === flapCount, count: n, windowMin: flapWindowMin } : null;
  };
}

/**
 * 보고 반영 — 호출 쪽 트랜잭션 안에서 부른다.
 * items: Map(name → 정제된 보고) · devices: Map(name → { id, tags[], status }) · resolve: (tags) → 감시 설정
 */
export function applyEvents(db, corpId, items, devices, resolve, at) {
  const openRows = db.prepare('SELECT id, device_id, kind, muted, incident_id, flapping, suppressed_by FROM events WHERE corp_id = ? AND ended_at IS NULL').all(corpId);
  const byDevice = new Map();
  for (const r of openRows) {
    if (!byDevice.has(r.device_id)) byDevice.set(r.device_id, new Map());
    byDevice.get(r.device_id).set(r.kind, r);
  }
  const pendingRows = db.prepare('SELECT p.* FROM pending_conditions p JOIN devices d ON d.id = p.device_id WHERE d.corp_id = ?').all(corpId);
  const pending = new Map(pendingRows.map((p) => [`${p.device_id}|${p.kind}`, p]));
  const muted = mutedMap(db, corpId, at);
  const ins = db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, value, threshold, detail, muted, flapping) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const flap = flapChecker(db, at);
  const end = db.prepare('UPDATE events SET ended_at = ? WHERE id = ?');
  const upd = db.prepare('UPDATE events SET value = MAX(COALESCE(value, ?), ?) WHERE id = ?');
  const updSet = db.prepare('UPDATE events SET value = ? WHERE id = ?');
  const pIns = db.prepare('INSERT INTO pending_conditions (device_id, kind, since, value) VALUES (?, ?, ?, ?)');
  const pUpd = db.prepare('UPDATE pending_conditions SET value = ? WHERE device_id = ? AND kind = ?');
  const pDel = db.prepare('DELETE FROM pending_conditions WHERE device_id = ? AND kind = ?');
  let opened = 0; let closed = 0; let held = 0;
  const changes = [];
  for (const [name, rep] of items) {
    const dev = devices.get(name);
    const deviceId = dev.id;
    const mon = resolve(dev.tags);
    const forMs = (mon.forMinutes || 0) * 60000;
    const isMuted = muted.has(deviceId);
    const cur = byDevice.get(deviceId) || new Map();
    const d = diffConditions(rep, mon.thresholds, new Set(cur.keys()));
    for (const k of falseKinds(rep, mon.thresholds)) {
      if (pending.has(`${deviceId}|${k}`)) { pDel.run(deviceId, k); pending.delete(`${deviceId}|${k}`); }
    }
    for (const o of d.open) {
      let startedAt = at;
      let value = o.value;
      if (forMs > 0 && o.kind !== 'cert' && o.kind !== 'bmclog') {
        const key = `${deviceId}|${o.kind}`;
        const p = pending.get(key);
        if (!p) { pIns.run(deviceId, o.kind, at, o.value); pending.set(key, { since: at, value: o.value }); held += 1; continue; }
        const v = p.value === null ? o.value : o.value === null ? p.value : Math.max(p.value, o.value);
        if (at - p.since < forMs) { pUpd.run(v, deviceId, o.kind); held += 1; continue; }
        pDel.run(deviceId, o.kind);
        pending.delete(key);
        startedAt = p.since;
        value = v;
      }
      const f = o.kind === 'cert' ? null : flap(deviceId, o.kind);
      const info = ins.run(corpId, deviceId, o.kind, startedAt, value, o.threshold, String(o.detail).slice(0, 200), isMuted ? 1 : 0, f ? 1 : 0);
      const eventId = Number(info.lastInsertRowid);
      // 인증서 만료·데이터스토어 용량·클러스터 N+1 은 장애 묶음(사건)에 넣지 않는다 — 몇 주씩 열려 있는 예고성 이벤트라 같은 시각 장애와 상관이 없다.
      // 데이터스토어 접근 불가로 열린 것(acute)은 장애라 사건에 넣는다.
      const noIncident = o.kind === 'cert' || o.kind === 'cluster' || (o.kind === 'datastore' && !o.acute);
      changes.push({ eventId, phase: 'open', muted: isMuted, flap: f, incident: noIncident ? null : assignIncident(db, eventId, corpId, deviceId, at) });
      opened += 1;
    }
    for (const k of d.close) {
      const e = cur.get(k);
      end.run(at, e.id);
      changes.push({ eventId: e.id, phase: 'close', muted: isMuted || !!e.muted, suppressed: !!e.suppressed_by, flap: e.flapping ? { first: false } : null, incidentClosed: closeIncidentIfDone(db, e.incident_id, at) });
      closed += 1;
    }
    for (const u of d.update) {
      if (u.kind === 'cert' || u.kind === 'port' || u.kind === 'check' || u.kind === 'log' || u.kind === 'datastore' || u.kind === 'cluster' || u.kind === 'vcalarm' || u.kind === 'appliance' || u.kind === 'bmclog') updSet.run(u.value, cur.get(u.kind).id);
      else upd.run(u.value, u.value, cur.get(u.kind).id);
    }
  }
  const suppressed = markSuppressed(db, changes);
  const queued = enqueueEvents(db, changes.filter((c) => !c.muted && !c.suppressed), at);
  return { opened, closed, held, queued, suppressed, mutedChanges: changes.filter((c) => c.muted).length };
}

/** 보고가 끊긴 장비에 stale 이벤트를 연다(엣지가 한 번이라도 보고한 장비만). 주기적으로 부른다. */
export function sweepStale(db, at = Date.now()) {
  const all = listPolicies(db);
  const corps = db.prepare('SELECT DISTINCT corp_id FROM device_status').all().map((r) => r.corp_id);
  const ins = db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail, muted, flapping) VALUES (?, ?, 'stale', ?, ?, ?, ?)");
  const flap = flapChecker(db, at);
  let opened = 0;
  db.exec('BEGIN');
  try {
    for (const corpId of corps) {
      const limit = at - staleAfterMs(effectiveMonitoring(policiesForCorp(db, corpId, all)));
      const rows = db.prepare(
        `SELECT s.device_id, s.observed_at FROM device_status s
          WHERE s.corp_id = ? AND s.observed_at < ?
            AND NOT EXISTS (SELECT 1 FROM events e WHERE e.device_id = s.device_id AND e.kind = 'stale' AND e.ended_at IS NULL)`,
      ).all(corpId, limit);
      if (!rows.length) continue;
      const muted = mutedMap(db, corpId, at);
      const changes = [];
      for (const r of rows) {
        const m = muted.has(r.device_id);
        const f = flap(r.device_id, 'stale');
        const eventId = Number(ins.run(corpId, r.device_id, r.observed_at, '엣지 보고가 끊김', m ? 1 : 0, f ? 1 : 0).lastInsertRowid);
        changes.push({ eventId, phase: 'open', muted: m, flap: f, incident: assignIncident(db, eventId, corpId, r.device_id, at) });
        opened += 1;
      }
      markSuppressed(db, changes);
      enqueueEvents(db, changes.filter((c) => !c.muted && !c.suppressed), at);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return opened;
}

/** 오래 전에 닫힌 이벤트 정리 — 한 번에 최대 5,000건(긴 블로킹 방지). */
export function pruneEvents(db, at = Date.now()) {
  return db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ended_at IS NOT NULL AND ended_at < ? LIMIT 5000)')
    .run(at - EVENT_RETENTION_MS).changes;
}

export const KIND_LABEL = { down: '장애', stale: '보고 끊김', 'breach:cpu': 'CPU 임계 초과', 'breach:memory': '메모리 임계 초과', 'breach:disk': '디스크 임계 초과', 'breach:ready': 'CPU 준비율 임계 초과', 'breach:latency': '디스크 지연 임계 초과', hardware: '하드웨어 이상', cert: '인증서 만료 임박', forecast: '용량 가득 참 예고', port: '스위치 포트 err-disabled', port_errors: '스위치 포트 오류 증가', check: '서비스 점검 실패', log: '심각 로그(syslog)', datastore: '데이터스토어 용량', cluster: '클러스터 N+1 부족', vcalarm: 'vCenter 경보', appliance: 'vCenter 어플라이언스 상태', bmclog: 'BMC 새 위험 기록' };
