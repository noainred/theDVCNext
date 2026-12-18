// 자연어 질문 API — POST /api/ask { q }
// 해석(parse.js) → 사용자가 볼 수 있는 법인 안에서만 조회. 질문 문장은 저장하지 않는다.
// 범위: 법인 조회 규칙과 같다(중앙은 전 법인, 법인 사용자는 소속 법인). 질문에 볼 수 없는 법인 코드를 넣어도
// 해석 단계에서 알아듣지 못한 낱말로 남을 뿐 그 법인을 드러내지 않는다.
import { listChecks } from '../checks/checks.js';
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { evaluateDevice, monitoringFor } from '../policy/engine.js';
import { listPolicies, policiesForCorp } from '../policy/store.js';
import { loadStatusMap } from '../edge/status.js';
import { deviceHealth } from '../edge/health.js';
import { deviceOut } from '../routes/corps.js';
import { eventOut } from '../routes/events.js';
import { listIncidents } from '../incident/routes.js';
import { A, F, F_ORDER, aOut, fOut } from '../insight/routes.js';
import { parseTagFilter, matchTags, colToTags } from '../tags.js';
import { wrap, bad } from '../validate.js';
import { tlsOut, certState } from '../cert/tls.js';
import { DEFAULT_CERT_DAYS } from '../edge/events.js';
import { CONFIG_FIELDS } from '../inventory/inventory.js';
import { evaluateSlo } from '../slo/slo.js';
import { corpStorage } from '../storage/storage.js';
import { corpNetwork } from '../network/network.js';
import { parseQuestion, MAX_LEN, RUNWAY_ASK_DAYS } from './parse.js';
import { inletOf } from '../util/inlet.js';
import { findDatastores } from '../datastore/datastores.js';
import { listClusters, soonClusters } from '../cluster/clusters.js';
import { effectiveWarrantySql } from '../warranty/warranty.js';
import { belowRows } from '../baseline/baselines.js';
import { listVms, FLAGS as VM_FLAGS } from '../vms/vms.js';
import { listMaintHosts } from '../hostmaint/hostmaint.js';
import { listVcAlarms } from '../vcalarm/alarms.js';
import { applianceList } from '../appliance/appliance.js';
import { getAlerting } from '../settings.js';
import { buildServices, summarize, byBadness } from '../service/services.js';
import { serviceSlos } from '../service/slo.js';
import { reclaimView } from '../capacity/reclaim.js';
import { headroomView } from '../capacity/headroom.js';
import { refreshPlan } from '../compute/refresh.js';
import { nicList } from '../hostnet/nics.js';
import { pathList } from '../hoststor/paths.js';
import { sensorList } from '../hosthw/sensors.js';
import { driftList } from '../hostnet/portgroups.js';
import { rightsizeView } from '../capacity/rightsize.js';
import { listVmChanges, KINDS as VM_CHANGE_KINDS } from '../vms/changes.js';
import { hostSecurityList } from '../compute/hostSecurity.js';

const SHOW = 200;
const HW_BAD = new Set(['warning', 'critical']);

function scopeOf(db, user) {
  const ids = readableCorpIds(user);
  const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
  const cset = new Set(corps.map((c) => c.id));
  const dcs = db.prepare('SELECT id, code, name, corp_id AS corpId FROM datacenters ORDER BY code').all().filter((d) => cset.has(d.corpId));
  return { corps, dcs };
}

/** 질문의 공통 필터(데이터센터·종류·이름·태그)를 장비 하나에 적용 */
function deviceFilter(p) {
  const tf = parseTagFilter(p.tags.join(' '));
  const terms = tf.error ? null : tf.terms;
  return (d) => (!p.dcIds.length || p.dcIds.includes(d.datacenterId))
    && (!p.types.length || p.types.includes(d.type))
    && (!p.names?.length || p.names.some((n) => d.name.toLowerCase().includes(n)))
    && (!terms || !terms.length || matchTags(d.tags, terms));
}

function metricValue(d, m) {
  if (m === 'temp') return d.hw?.maxTempC ?? null;
  if (m === 'inlet') return d.hw ? inletOf(d.hw) : null;
  if (m === 'power') return d.hw?.powerWatts ?? null;
  return d.live?.[m] ?? null;
}

function askDevices(db, p, corps, dcCode) {
  const all = listPolicies(db);
  const match = deviceFilter(p);
  const t = Date.now();
  const rows = [];
  for (const c of corps) {
    const policies = policiesForCorp(db, c.id, all);
    const resolve = monitoringFor(policies);
    const statuses = loadStatusMap(db, c.id);
    const hw = new Map();
    for (const h of db.prepare('SELECT device_id, health, data FROM device_hardware WHERE corp_id = ?').all(c.id)) {
      let data = null; try { data = JSON.parse(h.data); } catch { /* 근거로 쓰지 않음 */ }
      hw.set(h.device_id, { health: h.health, ...(data || {}) });
    }
    for (const row of db.prepare("SELECT * FROM devices WHERE corp_id = ? AND status != 'retired'").all(c.id)) {
      const d = deviceOut(row);
      if (!match(d)) continue;
      const live = statuses.get(d.id) || null;
      const health = deviceHealth(live, resolve(d.tags), t);
      const x = { ...d, corpCode: c.code, datacenterCode: dcCode.get(d.datacenterId) || '', live: health.state === 'stale' ? null : live, health, hw: hw.get(d.id) || null };
      if (p.states.length && !p.states.some((s) => (s === 'breaching' ? health.breaches.length > 0 : s === 'hardware' ? HW_BAD.has(x.hw?.health) : health.state === s))) continue;
      // 조건 지표는 '읽은 값' 만 비교한다 — 못 읽은 값(null)·보고 끊긴 장비의 옛 값은 조건을 만족하지 않는다.
      if (!p.conds.every((k) => { const v = metricValue(x, k.metric); return v !== null && (k.op === 'ge' ? v >= k.value : v <= k.value); })) continue;
      if (p.topic === 'violations') {
        x.violations = evaluateDevice(d, policies);
        if (!x.violations.length) continue;
      }
      rows.push(x);
    }
  }
  if (p.top) {
    const m = p.top.metric;
    const ranked = rows.filter((x) => metricValue(x, m) !== null).sort((a, b) => metricValue(b, m) - metricValue(a, m));
    rows.length = 0; rows.push(...ranked.slice(0, p.top.n));
  } else rows.sort((a, b) => a.corpCode.localeCompare(b.corpCode) || a.name.localeCompare(b.name));
  return rows.map((x) => ({
    id: x.id, corpId: x.corpId, corpCode: x.corpCode, datacenterCode: x.datacenterCode, name: x.name, type: x.type, tags: x.tags,
    health: x.health.state, breaches: x.health.breaches, cpu: x.live?.cpu ?? null, memory: x.live?.memory ?? null, disk: x.live?.disk ?? null,
    temp: x.hw?.maxTempC ?? null, inlet: x.hw ? inletOf(x.hw) : null, power: x.hw?.powerWatts ?? null, hardwareHealth: x.hw?.health ?? null,
    violations: x.violations?.map((v) => `[${v.policyName}] ${v.message}`) ?? undefined,
  }));
}

/** 인증서 — 기본은 만료·임박·못 읽음, '정상' 을 물으면 정상만. 남은 날수가 짧은 순. */
function askCerts(db, p, corps, at) {
  const match = deviceFilter(p);
  const rows = [];
  for (const c of corps) {
    const resolve = monitoringFor(policiesForCorp(db, c.id));
    for (const r of db.prepare(`SELECT t.*, d.name, d.type, d.tags, d.datacenter_id, dc.code AS dc_code FROM device_tls t
        JOIN devices d ON d.id = t.device_id JOIN datacenters dc ON dc.id = d.datacenter_id WHERE t.corp_id = ? AND d.status != 'retired'`).all(c.id)) {
      const tags = colToTags(r.tags);
      if (!match({ datacenterId: r.datacenter_id, type: r.type, name: r.name, tags })) continue;
      const t = tlsOut(r, at);
      const th = resolve(tags).thresholds?.certDays;
      const state = certState(t, th == null ? DEFAULT_CERT_DAYS : th);
      if (p.states.includes('up') ? state !== 'ok' : state === 'ok') continue;
      rows.push({ corpId: c.id, corpCode: c.code, deviceId: r.device_id, name: r.name, type: r.type, dc: r.dc_code, state,
        daysLeft: t?.daysLeft ?? null, notAfter: t?.notAfter ?? null, issuer: t?.selfSigned ? '자체 서명' : t?.issuer || '', error: t?.error || '' });
    }
  }
  return rows.sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) || a.name.localeCompare(b.name));
}

/** 스토리지 용량 — 사용률 높은 순. 법인 화면과 같은 corpStorage 로 만든다. */
function askStorage(db, p, corps, at) {
  const match = deviceFilter(p);
  const rows = [];
  for (const c of corps) {
    const dcOf = new Map(db.prepare('SELECT id, datacenter_id, tags FROM devices WHERE corp_id = ?').all(c.id).map((d) => [d.id, d]));
    for (const x of corpStorage(db, c.id, at, policiesForCorp(db, c.id)).items) {
      const d = dcOf.get(x.deviceId);
      if (!match({ datacenterId: d?.datacenter_id, type: x.type, name: x.name, tags: colToTags(d?.tags) })) continue;
      rows.push({ corpId: c.id, corpCode: c.code, ...x, pools: undefined, poolCount: x.pools?.length ?? null });
    }
  }
  return rows.sort((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1));
}

/** 스위치 포트 — 기본은 err-disabled·오류 증가·환경 이상이 있는 스위치만, '정상' 을 물으면 전부. */
function askPorts(db, p, corps, at) {
  const match = deviceFilter(p);
  const rows = [];
  for (const c of corps) {
    const dcOf = new Map(db.prepare('SELECT id, datacenter_id, tags FROM devices WHERE corp_id = ?').all(c.id).map((d) => [d.id, d]));
    for (const x of corpNetwork(db, c.id, at).items) {
      const d = dcOf.get(x.deviceId);
      if (!match({ datacenterId: d?.datacenter_id, type: x.type, name: x.name, tags: colToTags(d?.tags) })) continue;
      const problem = (x.ports?.errDisabled || 0) > 0 || (x.errorsDelta || 0) > 0 || x.health === 'warning' || x.health === 'critical';
      if (!p.states.includes('up') && !problem) continue;
      rows.push({ corpId: c.id, corpCode: c.code, ...x });
    }
  }
  return rows;
}

/** 서비스 점검 — 실패한 것(결과가 최신이고 실패). '정상' 을 물으면 사용 중인 점검 전부. */
function askChecks(db, p, corps, at) {
  const match = deviceFilter(p);
  const rows = [];
  for (const c of corps) {
    const devs = new Map(db.prepare('SELECT id, datacenter_id, type, name, tags FROM devices WHERE corp_id = ?').all(c.id).map((d) => [d.id, d]));
    for (const x of listChecks(db, c.id, { at })) {
      const d = devs.get(x.deviceId);
      if (!x.enabled || !d || !match({ datacenterId: d.datacenter_id, type: d.type, name: d.name, tags: colToTags(d.tags) })) continue;
      if (!p.states.includes('up') && !(x.result && !x.result.stale && !x.result.ok)) continue;
      rows.push({ corpId: c.id, corpCode: c.code, ...x });
    }
  }
  return rows;
}

/**
 * 보증·EOL — 기본은 '지났거나 곧'(보증 90일 · EOL 180일 안). '보증' 만 말하면 보증, 'EOL·단종·지원 종료' 만 말하면 EOL.
 * '전체'·'모든'·'정상' 이면 날짜가 있는 장비 전부. 날짜를 모르는 장비는 넣지 않는다.
 */
function askLifecycle(db, p, corps, at, q) {
  const match = deviceFilter(p);
  const wantW = /보증|워런티|warranty/i.test(q);
  const wantE = /단종|지원\s*종료|(?<![a-z])eol(?![a-z])|end\s*of\s*life/i.test(q);
  const both = wantW === wantE;
  const all = /전체|모든|모두|정상|(?<![a-z])all(?![a-z])/i.test(q) || p.states.includes('up');
  const today = Date.parse(new Date(at).toISOString().slice(0, 10));
  const days = (ymd) => (ymd ? Math.round((Date.parse(ymd) - today) / 86400000) : null);
  const rows = [];
  for (const c of corps) {
    for (const d of db.prepare(`SELECT * FROM (SELECT d.id, d.name, d.type, d.tags, d.datacenter_id, ${effectiveWarrantySql('d')} AS warranty_until, d.eol_date, dc.code AS dc_code FROM devices d
        JOIN datacenters dc ON dc.id = d.datacenter_id WHERE d.corp_id = ? AND d.status != 'retired') WHERE warranty_until != '' OR eol_date != ''`).all(c.id)) {
      if (!match({ datacenterId: d.datacenter_id, type: d.type, name: d.name, tags: colToTags(d.tags) })) continue;
      const w = days(d.warranty_until); const e = days(d.eol_date);
      const hitW = (both || wantW) && w !== null && (all || w <= 90);
      const hitE = (both || wantE) && e !== null && (all || e <= 180);
      if (!hitW && !hitE) continue;
      rows.push({ corpId: c.id, corpCode: c.code, deviceId: d.id, name: d.name, type: d.type, dc: d.dc_code,
        warrantyUntil: d.warranty_until || null, warrantyDays: w, eolDate: d.eol_date || null, eolDays: e, sortDays: Math.min(hitW ? w : 1e9, hitE ? e : 1e9) });
    }
  }
  return rows.sort((a, b) => a.sortDays - b.sortDays || a.name.localeCompare(b.name));
}

/**
 * 서버 교체 계획(compute/refresh.js — 물리 서버 › 교체 계획과 같은 계산)을 서버 한 줄씩 펼친다. 기한 이른 순(이미 지난 것 먼저).
 * 데이터센터 하나면 그 DC 로 좁혀 계산(클러스터 판정은 클러스터 전체 호스트로 — 계산 함수가 그렇게 한다), 여럿이면 계산 뒤 거른다.
 * 상태 낱말: '하드웨어 이상' = 하드웨어 경고·위험, 그 밖(장애·보고 끊김 등) = 장비 상태. 이름 조각은 서버 이름에 들어 있으면 맞음.
 */
function askRefresh(db, p, corps, at) {
  const r = refreshPlan(db, corps, { months: p.rfMonths || 12, datacenterId: p.dcIds.length === 1 ? p.dcIds[0] : null }, at);
  const names = (p.names || []).map((n) => n.toLowerCase());
  const hw = p.states.includes('hardware');
  const states = p.states.filter((x) => x !== 'hardware');
  const rows = [];
  const blocked = new Set();
  const svcs = new Set();
  for (const b of r.buckets) {
    if (p.rfPast && b.key !== 'past') continue;
    for (const s of b.servers) {
      if (p.dcIds.length && !p.dcIds.includes(s.datacenterId)) continue;
      if (p.rfType && s.type !== p.rfType) continue;
      if (hw && !s.hwIssue) continue;
      if (states.length && !states.includes(s.state)) continue;
      if (names.length && !names.some((n) => s.name.toLowerCase().includes(n))) continue;
      const c = s.role?.cluster ? b.clusters.find((x) => x.vcenterId === s.role.vcenterId && x.cluster === s.role.cluster) : null;
      if (c?.status === 'none') blocked.add(`${b.key}|${c.vcenterId}|${c.cluster}`);
      for (const x of s.services) if (!x.via) svcs.add(x.id);
      rows.push({
        id: s.id, corpId: s.corpId, corpCode: s.corpCode, datacenterCode: s.datacenterCode, name: s.name, type: s.type, vendor: s.vendor, model: s.model,
        state: s.state, hwIssue: s.hwIssue, due: s.due, bucket: b.key, bucketLabel: b.label, services: s.services, vmsOn: s.vmsOn,
        cluster: c ? { vcenterId: c.vcenterId, vcenter: c.vcenter, cluster: c.cluster, status: c.status, batch: c.batch, rounds: c.rounds, dueWorking: c.dueWorking } : null,
      });
    }
  }
  return { rows, extra: { rfMonths: r.months, rfUntil: r.until, rfPast: p.rfPast, rfUnknown: r.totals.unknown, rfBlocked: blocked.size, rfServices: svcs.size, rfTightPct: r.tightPct } };
}

/** 구성 변경 — 기간을 말하지 않으면 최근 7일. */
function askChanges(db, p, corps, at) {
  const match = deviceFilter(p);
  const since = p.since ?? at - 7 * 86400000;
  const until = p.until ?? at + 1;
  const rows = [];
  for (const c of corps) {
    for (const r of db.prepare(`SELECT x.*, d.name, d.type, d.tags, d.datacenter_id FROM config_changes x JOIN devices d ON d.id = x.device_id
        WHERE x.corp_id = ? AND x.ts >= ? AND x.ts < ? ORDER BY x.ts DESC LIMIT 2000`).all(c.id, since, until)) {
      if (!match({ datacenterId: r.datacenter_id, type: r.type, name: r.name, tags: colToTags(r.tags) })) continue;
      rows.push({ id: r.id, ts: r.ts, corpId: c.id, corpCode: c.code, deviceId: r.device_id, deviceName: r.name, field: r.field, fieldLabel: CONFIG_FIELDS[r.field] || r.field, old: r.old_value, new: r.new_value });
    }
  }
  return rows.sort((a, b) => b.ts - a.ts);
}

const SLO_ORDER = { breached: 0, at_risk: 1, ok: 2, no_data: 3 };
/** SLO — 볼 수 있는 법인의 결과. 나쁜 것부터. */
function askSlos(db, corps, at) {
  const rows = [];
  for (const s of db.prepare('SELECT * FROM slos ORDER BY name').all()) {
    const slo = { name: s.name, target: s.target, windowDays: s.window_days, deviceTypes: JSON.parse(s.device_types || '[]'), tagFilter: s.tag_filter };
    for (const c of corps) {
      if (s.corp_id !== null && s.corp_id !== c.id) continue;
      const r = evaluateSlo(db, c.id, slo, { at });
      if (s.corp_id === null && !r.devices) continue;
      rows.push({ ...r, sloId: s.id, sloName: s.name, target: s.target, windowDays: s.window_days, corpCode: c.code, corpName: c.name });
    }
  }
  // 서비스 SLO(가용성 목표를 정한 서비스) — 같은 표에 '서비스 이름' 으로
  const corpOf = new Map(corps.map((c) => [c.id, c]));
  const svc = db.prepare('SELECT id, corp_id, name, slo_target, slo_days FROM services WHERE slo_target IS NOT NULL AND corp_id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(corps.map((c) => c.id)));
  const res = serviceSlos(db, svc, at);
  for (const x of svc) {
    const r = res.get(x.id);
    rows.push({ ...r, kind: 'service', sloId: `s${x.id}`, sloName: `서비스 ${x.name}`, href: `#/compute/services?svc=${x.id}`, windowDays: r.days, corpId: x.corp_id, corpCode: corpOf.get(x.corp_id).code, corpName: corpOf.get(x.corp_id).name });
  }
  return rows.sort((a, b) => SLO_ORDER[a.status] - SLO_ORDER[b.status] || (a.budgetRemaining ?? 9) - (b.budgetRemaining ?? 9));
}

function eventKinds(p) {
  const k = new Set();
  for (const s of p.states) {
    if (s === 'down' || s === 'stale' || s === 'hardware') k.add(s);
    if (s === 'breaching') for (const m of ['cpu', 'memory', 'disk']) k.add(`breach:${m}`);
  }
  for (const m of [...p.conds.map((c) => c.metric), ...(p.metrics || [])]) if (['cpu', 'memory', 'disk'].includes(m)) k.add(`breach:${m}`);
  return [...k];
}

function askEvents(db, p, corpIds) {
  const where = ['e.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [JSON.stringify(corpIds)];
  const kinds = eventKinds(p);
  if (kinds.length) { where.push('e.kind IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(kinds)); }
  if (p.open) where.push('e.ended_at IS NULL');
  if (p.since) { where.push('(e.ended_at IS NULL OR e.ended_at >= ?)'); args.push(p.since); }
  if (p.until) { where.push('e.started_at < ?'); args.push(p.until); }
  const rows = db.prepare(`SELECT e.*, d.name AS device_name, d.type AS device_type, d.datacenter_id AS dc_id, d.tags AS dtags, c.code AS corp_code, u.username AS acked_by_name
    FROM events e JOIN devices d ON d.id = e.device_id JOIN corporations c ON c.id = e.corp_id LEFT JOIN users u ON u.id = e.acked_by
    WHERE ${where.join(' AND ')} ORDER BY e.started_at DESC LIMIT 2000`).all(...args);
  const match = deviceFilter(p);
  return rows.filter((r) => match({ datacenterId: r.dc_id, type: r.device_type, name: r.device_name, tags: colToTags(r.dtags) })).map(eventOut);
}

function askIncidents(db, p, corpIds) {
  const where = ['i.corp_id IN (SELECT value FROM json_each(?))'];
  const args = [JSON.stringify(corpIds)];
  if (p.open) where.push('i.closed_at IS NULL');
  if (p.since) { where.push('i.last_event_at >= ?'); args.push(p.since); }
  if (p.until) { where.push('i.opened_at < ?'); args.push(p.until); }
  if (p.dcIds.length) { where.push('i.datacenter_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(p.dcIds)); }
  return listIncidents(db, where, args, 500);
}

function askInsights(db, p, corpIds, kind) {
  const sql = kind === 'anomalies'
    ? `${A} WHERE a.corp_id IN (SELECT value FROM json_each(?)) ORDER BY ABS(a.score) DESC LIMIT 2000`
    : `${F} WHERE f.corp_id IN (SELECT value FROM json_each(?)) ${F_ORDER} LIMIT 2000`;
  const metrics = [...new Set([...p.conds.map((c) => c.metric), ...(p.metrics || []), ...(p.top?.metric ? [p.top.metric] : [])])];
  const match = deviceFilter(p);
  return db.prepare(sql).all(JSON.stringify(corpIds))
    .filter((r) => (!metrics.length || metrics.includes(r.metric)) && match({ datacenterId: r.dc_id, type: r.type, name: r.name, tags: colToTags(r.dtags) }))
    .map(kind === 'anomalies' ? aOut : fOut);
}

/** 받침 있으면 a, 없으면 b — 한글 끝 글자 기준 */
export function josa(word, a, b) {
  const c = String(word).charCodeAt(String(word).length - 1);
  return c >= 0xac00 && c <= 0xd7a3 && (c - 0xac00) % 28 ? a : b;
}

export const NOUN = { devices: '장비', violations: '정책 위반 장비', events: '이벤트', incidents: '사건', anomalies: '평소와 다른 지표', forecasts: '용량 예측', certs: '인증서', lifecycle: '보증·EOL 장비', changes: '구성 변경', baselines: '버전 기준 미달', slos: 'SLO 결과', storage: '스토리지', ports: '스위치', checks: '서비스 점검', vms: '가상 머신', datastores: '데이터스토어', clusters: '클러스터', maint: '유지보수 모드 호스트', vcalarms: 'vCenter 경보', services: '서비스', reclaim: '여유 호스트가 있는 클러스터', vmchanges: 'VM 변경', rightsize: '크기를 맞출 VM', headroom: 'VM 을 놓을 수 있는 클러스터', hostsec: '보안 구성이 걸린 ESXi 호스트', appliance: 'vCenter 어플라이언스', refresh: '교체 대상 물리 서버', nics: '업링크가 걸린 ESXi 호스트', storpaths: '스토리지 경로가 걸린 ESXi 호스트', sensors: '하드웨어 센서가 걸린 ESXi 호스트', netdrift: '호스트끼리 다른 네트워크 구성' };
export const UNIT = { devices: '대', violations: '대', events: '건', incidents: '건', anomalies: '건', forecasts: '건', certs: '건', lifecycle: '대', changes: '건', baselines: '건', slos: '건', storage: '대', ports: '대', checks: '개', vms: '대', datastores: '곳', clusters: '곳', maint: '대', vcalarms: '건', services: '개', reclaim: '곳', vmchanges: '건', rightsize: '대', headroom: '곳', hostsec: '대', appliance: '곳', refresh: '대', nics: '대', storpaths: '대', sensors: '대', netdrift: '건' };

export function answer(db, user, q, at = Date.now()) {
  const scope = scopeOf(db, user);
  const p = parseQuestion(q, scope, at);
  // 질문에 법인이 있으면 그 법인만(볼 수 있는 것 중에서), 없으면 볼 수 있는 전부
  const dcCorp = new Map(scope.dcs.map((d) => [d.id, d.corpId]));
  const corpIds = p.corpIds.length ? p.corpIds : p.dcIds.length ? [...new Set(p.dcIds.map((id) => dcCorp.get(id)))] : scope.corps.map((c) => c.id);
  const corps = scope.corps.filter((c) => corpIds.includes(c.id));
  const dcCode = new Map(scope.dcs.map((d) => [d.id, d.code]));
  let rows;
  let total = null;
  let extra = {};
  if (!corps.length) rows = [];
  else if (p.topic === 'vms') {
    // '포트그룹 X VM' 은 이름 조각을 네트워크 이름으로만 찾는다(VM 이름·IP 가 아니라)
    // 'VLAN 120 VM' 은 그 VLAN 을 쓰는 분산·표준 포트그룹에 붙은 VM(vms/vlan.js) — 이름 조각이 함께 오면 VM 이름 등으로 더 거른다
    const net = p.vmVlan !== undefined ? { vlan: p.vmVlan, q: p.names?.[0] } : p.vmNet ? { netLike: p.names?.[0] } : p.vmNoNet ? { noNet: true } : { q: p.names?.[0] };
    const r = listVms(db, { corpIds: corps.map((c) => c.id), datacenterIds: p.dcIds }, { ...net, power: p.vmPower, flag: p.vmFlag }, SHOW, at);
    rows = r.rows; total = r.total;
    if (p.vmNet || p.vmNoNet) extra = { vmNet: p.vmNet, vmNoNet: p.vmNoNet };
    if (r.vlan) extra = { vmVlan: r.vlan };
  }
  else if (p.topic === 'datastores') {
    const r = findDatastores(db, corps.map((c) => c.id), { mode: p.infraMode || 'hot', datacenterIds: p.dcIds, name: p.names?.[0], limit: SHOW });
    rows = r.rows; total = r.total;
  } else if (p.topic === 'vmchanges') {
    // 기간을 말하지 않았으면 최근 7일(보관 90일). 이름 조각은 첫 것만.
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = listVmChanges(db, corps.map((c) => c.id), { since: p.since ?? at - 7 * 86400000, until: p.until, kind: p.vmChangeKind, q: p.names?.[0] || null, datacenterIds: p.dcIds, limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.counts[p.vmChangeKind] ?? (p.vmChangeKind ? 0 : r.total);
    extra = { counts: r.counts, kinds: VM_CHANGE_KINDS, defaultPeriod: p.since === null };
  } else if (p.topic === 'rightsize') {
    // 이름 조각은 VM 이름이나 서비스 이름에 들어 있으면 맞음(조각 중 하나라도). 데이터센터는 VM 이 놓인 호스트가 아니라 vCenter 의 데이터센터로 거른다.
    const r = rightsizeView(db, corps, at, { top: 100000 });
    const dcOfVc = p.dcIds.length ? new Map(db.prepare("SELECT id, datacenter_id FROM devices WHERE type = 'vcenter' AND corp_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(corps.map((c) => c.id))).map((d) => [d.id, d.datacenter_id])) : null;
    const names = (p.names || []).map((n) => n.toLowerCase());
    const all = (p.rsMode === 'under' ? r.under : r.over).filter((x) => (!dcOfVc || p.dcIds.includes(dcOfVc.get(x.vcenterId)))
      && (!names.length || names.some((n) => x.name.toLowerCase().includes(n) || (x.service?.name || '').toLowerCase().includes(n))));
    rows = all.slice(0, SHOW); total = all.length;
    extra = { rsMode: p.rsMode, totals: r.totals, thresholds: r.thresholds };
  } else if (p.topic === 'headroom') {
    // 데이터센터를 하나 말했으면 그 데이터센터로 좁혀 계산, 여럿이면 계산 뒤 거른다. 다 들어가는 곳만 답(없으면 가장 많이 들어가는 곳 5곳을 함께).
    const r = headroomView(db, corps, p.hrSize, { count: p.hrCount, datacenterId: p.dcIds.length === 1 ? p.dcIds[0] : null }, at);
    const inDc = (x) => !p.dcIds.length || p.dcIds.includes(x.datacenterId);
    const fits = r.rows.filter((x) => x.fits && inDc(x));
    rows = fits.slice(0, SHOW); total = fits.length;
    extra = { size: r.size, hrCount: r.count, planPct: r.planPct, near: fits.length ? [] : r.rows.filter((x) => inDc(x) && x.slots > 0).slice(0, 5) };
  } else if (p.topic === 'hostsec') {
    // 이름 조각('kr-icn1')은 호스트 이름에 들어 있으면 맞음. 구성을 읽은 호스트 수를 함께(엣지 0.13.0 미만이면 0).
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = hostSecurityList(db, corps.map((c) => c.id), { key: p.secKey, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.total;
    extra = { secKnown: r.known, secKey: p.secKey };
  } else if (p.topic === 'appliance') {
    // 이름 조각은 vCenter 이름에 들어 있으면 맞음. 상태를 받은 vCenter 수를 함께(엣지 0.15.0 미만이면 0).
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = applianceList(db, corps.map((c) => c.id), { kind: p.apKind, onlyIssues: p.apIssues, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.total;
    extra = { apKnown: r.known, apKind: p.apKind, apIssues: p.apIssues };
  } else if (p.topic === 'netdrift') {
    // 이름 조각은 클러스터·포트그룹·어긋난 호스트 이름에 들어 있으면 맞음
    const r = driftList(db, corps.map((c) => c.id), { type: p.driftType, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows; total = r.total;
    extra = { driftType: p.driftType, driftCounts: r.counts, driftClusters: r.clusters };
  } else if (p.topic === 'nics') {
    // 이름 조각은 호스트 이름에 들어 있으면 맞음. NIC 를 받은 호스트 수를 함께(엣지 0.16.0 미만이면 0).
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = nicList(db, corps.map((c) => c.id), { key: p.nicKey, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.total;
    extra = { nicKnown: r.known, nicKey: p.nicKey };
  } else if (p.topic === 'sensors') {
    // 이름 조각은 호스트 이름에 들어 있으면 맞음. 센서를 받은 호스트 수를 함께(엣지 0.21.0 미만이면 0).
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = sensorList(db, corps.map((c) => c.id), { level: p.sensorLevel, type: p.sensorType, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.total;
    extra = { sensorKnown: r.known, sensorLevel: p.sensorLevel, sensorType: p.sensorType };
  } else if (p.topic === 'storpaths') {
    // 이름 조각은 호스트 이름에 들어 있으면 맞음. 경로를 받은 호스트 수를 함께(엣지 0.20.0 미만이면 0).
    const code = new Map(corps.map((c) => [c.id, c.code]));
    const r = pathList(db, corps.map((c) => c.id), { key: p.pathKey, datacenterIds: p.dcIds, names: p.names || [], limit: SHOW }, at);
    rows = r.rows.map((x) => ({ ...x, corpCode: code.get(x.corpId) || '' })); total = r.total;
    extra = { pathKnown: r.known, pathKey: p.pathKey };
  } else if (p.topic === 'refresh') {
    const r = askRefresh(db, p, corps, at);
    rows = r.rows; total = r.rows.length;
    extra = r.extra;
  } else if (p.topic === 'reclaim') {
    const all = reclaimView(db, corps, at).clusters;
    rows = all.slice(0, SHOW); total = all.length;
  } else if (p.topic === 'clusters' && p.infraMode === 'runway') {
    const r = soonClusters(db, corps.map((c) => c.id), RUNWAY_ASK_DAYS, SHOW, { datacenterIds: p.dcIds, name: p.names?.[0] });
    rows = r; total = r.total;
  } else if (p.topic === 'clusters') {
    const status = p.infraMode === 'all' || p.infraMode === 'overcommit' || p.infraMode === 'imbalance' || p.haOff ? null : ['over', 'tight', 'single'];
    const r = listClusters(db, corps.map((c) => c.id), { status, haOff: p.haOff, overcommit: p.infraMode === 'overcommit', imbalance: p.infraMode === 'imbalance', datacenterIds: p.dcIds, name: p.names?.[0], limit: SHOW });
    rows = r.rows; total = r.matched;
  }
  else if (p.topic === 'maint') {
    const alerting = getAlerting(db);
    extra = { longDays: alerting.maintLongDays };
    rows = listMaintHosts(db, corps.map((c) => c.id), at, { longOnly: p.maintLong, datacenterIds: p.dcIds, limit: 500 }, alerting)
      .filter((r) => !p.names?.length || p.names.some((n) => r.name.toLowerCase().includes(n)));
  } else if (p.topic === 'vcalarms') {
    const r = listVcAlarms(db, corps.map((c) => c.id), { status: p.alarmStatus, unacked: p.alarmUnacked, datacenterIds: p.dcIds, name: p.names?.[0], limit: SHOW });
    rows = r.rows; total = r.total;
  }
  else if (p.topic === 'services') {
    // 이름 조각은 이름·키·담당 중 하나에 들어 있으면 맞음(조각 중 하나라도). 데이터센터를 말했으면 그 DC 에 구성원이 있는 서비스만.
    const dcCodes = new Set(p.dcIds.map((id) => dcCode.get(id)));
    rows = buildServices(db, corps, at).services
      .filter((s) => !p.svcStatus || p.svcStatus.includes(s.status))
      .filter((s) => !p.names?.length || p.names.some((n) => [s.name, s.key, s.owner || ''].some((v) => v.toLowerCase().includes(n))))
      .filter((s) => !dcCodes.size || s.where.some((w) => dcCodes.has(w)))
      .map(summarize).sort(byBadness);
  }
  else if (p.topic === 'devices' || p.topic === 'violations') rows = askDevices(db, p, corps, dcCode);
  else if (p.topic === 'events') rows = askEvents(db, p, corpIds);
  else if (p.topic === 'incidents') rows = askIncidents(db, p, corpIds);
  else if (p.topic === 'certs') rows = askCerts(db, p, corps, at);
  else if (p.topic === 'lifecycle') rows = askLifecycle(db, p, corps, at, q);
  else if (p.topic === 'changes') rows = askChanges(db, p, corps, at);
  else if (p.topic === 'baselines') rows = belowRows(db, corps, deviceFilter(p));
  else if (p.topic === 'slos') rows = askSlos(db, corps, at).filter((r) => !p.sloService || r.kind === 'service');
  else if (p.topic === 'storage') rows = askStorage(db, p, corps, at);
  else if (p.topic === 'ports') rows = askPorts(db, p, corps, at);
  else if (p.topic === 'checks') rows = askChecks(db, p, corps, at);
  else rows = askInsights(db, p, corpIds, p.topic);
  if (total === null) total = rows.length;
  const noun = NOUN[p.topic];
  const u = UNIT[p.topic];
  const text = p.count
    ? `조건에 맞는 ${noun}${josa(noun, '은', '는')} ${total}${u}입니다.`
    : total ? `${noun} ${total}${u}${josa(u, '을', '를')} 찾았습니다${total > SHOW ? `(앞 ${SHOW}${u}만 표시)` : ''}.` : `조건에 맞는 ${noun}${josa(noun, '이', '가')} 없습니다.`;
  return {
    topic: p.topic, count: p.count, total, text, interpretation: p.interpretation, unknown: p.unknown,
    rows: rows.slice(0, SHOW), metric: p.top?.metric || p.conds[0]?.metric || null,
    ...(p.topic === 'vms' ? { flags: VM_FLAGS } : {}),
    ...extra,
  };
}

export function askRouter(db) {
  const r = express.Router();
  r.post('/ask', requireAuth, wrap((req, res) => {
    const q = req.body?.q;
    if (typeof q !== 'string' || !q.trim()) throw bad('질문(q)을 입력하세요.');
    if (q.length > MAX_LEN) throw bad(`질문은 ${MAX_LEN}자까지입니다.`);
    res.json(answer(db, req.user, q));
  }));
  return r;
}
