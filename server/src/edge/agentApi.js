// 엣지 → 중앙 API (/api/agent/v1). 인증: Authorization: Agent <token>.
// 에이전트는 자기 법인 것만 받고 올린다 — 법인은 토큰에 묶인 corp_id 로 정하고, 요청 본문의 법인 값은 보지 않는다.
//
// 엣지가 보낸 것은 정제한다: 아는 필드만 · 객체만 · 개수 상한 · 문자열 수치는 수로 · 못 읽은 값은 null(0 아님) ·
// 엣지 시각은 수신 시각을 넘지 못하게 자른다 · 법인에 없는 장비 이름은 버리고 개수만 센다.
import express from 'express';
import { claimTests, finishTest } from '../conntest/conntest.js';
import { hashToken, TOKEN_PREFIX } from './agents.js';
import { policiesForCorp } from '../policy/store.js';
import { effectiveMonitoring, monitoringFor } from '../policy/engine.js';
import { pctOrNull, numOrNull } from '../numOrNull.js';
import { tx, now } from '../db.js';
import { applyEvents } from './events.js';
import { bmcSeenWriter, bmcNewJudge } from '../hwlog/bmcNew.js';
import { rollupWriter } from '../metrics/rollup.js';
import { inletOf } from '../util/inlet.js';
import { colToTags } from '../tags.js';
import { sanitizeInventory, configWriter } from '../inventory/inventory.js';
import { wrap, bad, HttpError } from '../validate.js';
import { sanitizeStorage } from '../storage/storage.js';
import { sanitizeNetwork } from '../network/network.js';
import { sanitizeLogs, logWriter } from '../logs/logs.js';
import { checksForEdge, sanitizeCheckResults, applyCheckResults } from '../checks/checks.js';
import { sanitizeVms, applyVms, MAX_VMS } from '../vms/vms.js';
import { sanitizeDatastores, datastoreWriter } from '../datastore/datastores.js';
import { sanitizeClusters, clusterWriter } from '../cluster/clusters.js';
import { sanitizeAlarms, alarmWriter } from '../vcalarm/alarms.js';
import { sanitizeAppliance, applianceWriter } from '../appliance/appliance.js';
import { sanitizeDvPortgroups, dvpgWriter } from '../hostnet/dvpg.js';
import { sanitizeHostNics, hostNicsWriter } from '../hostnet/nics.js';
import { sanitizeHostPaths, hostPathsWriter } from '../hoststor/paths.js';
import { sanitizeHostSensors, hostSensorsWriter } from '../hosthw/sensors.js';
import { maintWriter } from '../hostmaint/hostmaint.js';

export const MAX_REPORT_DEVICES = 20000;
const HW_HEALTH = new Set(['ok', 'warning', 'critical']);
const HW_KINDS = new Set(['temp', 'fan', 'psu', 'drive', 'controller', 'cpu', 'memory']);
const MAX_HW_COMPONENTS = 200;
const hs = (v) => (HW_HEALTH.has(v) ? v : null);
const s64 = (v, n = 64) => (typeof v === 'string' ? v.slice(0, n) : null);
const inRange = (v, lo, hi) => { const n = numOrNull(v); return n === null || n < lo || n > hi ? null : n; };

const LOG_SEV = new Set(['warning', 'critical']);
export const MAX_HW_LOGS = 10;
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const MSGID_RE = /^[\w.:-]{1,64}$/;
const Y2000 = 946684800000;
/**
 * BMC 하드웨어 기록(엣지 0.12.0+) 정제 — 경고·위험만, MAX_HW_LOGS 개, 글은 200자·제어 문자 공백, 시각은 수신 시각을 넘지 못하게 자르고
 * 2000년 전(BMC 시계 미설정)은 null. 배열이 아니면 null(옛 엣지 · 알려진 로그 없음 = 모름) — [] 은 '읽었는데 경고 없음'.
 */
export function sanitizeHwLogs(list, receivedAt) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, MAX_HW_LOGS).filter((e) => e && typeof e === 'object' && !Array.isArray(e) && LOG_SEV.has(e.severity)).map((e) => {
    const at = numOrNull(e.at);
    return {
      at: at === null || at < Y2000 ? null : Math.min(Math.floor(at), receivedAt), severity: e.severity,
      message: (typeof e.message === 'string' ? e.message.slice(0, 200) : '').replace(CTRL_RE, ' '),
      msgId: typeof e.msgId === 'string' && MSGID_RE.test(e.msgId) ? e.msgId : null,
      source: typeof e.source === 'string' ? e.source.slice(0, 32).replace(CTRL_RE, '') || null : null,
    };
  });
}

/** 엣지가 보낸 하드웨어 요약 정제 — 아는 필드만, 상한, 문자열 수치는 수로, 범위 밖은 null. */
export function sanitizeHardware(h, receivedAt = Date.now()) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  const comps = Array.isArray(h.components) ? h.components.slice(0, MAX_HW_COMPONENTS) : [];
  const out = {
    health: hs(h.health), powerState: s64(h.powerState, 16), manufacturer: s64(h.manufacturer), model: s64(h.model), serial: s64(h.serial),
    bios: s64(h.bios), bmcFirmware: s64(h.bmcFirmware), cpuCount: inRange(h.cpuCount, 0, 4096), memoryGiB: inRange(h.memoryGiB, 0, 1e6),
    powerWatts: inRange(h.powerWatts, 0, 100000), maxTempC: inRange(h.maxTempC, -50, 200), inletC: inRange(h.inletC, -50, 200), partial: h.partial === true,
    components: comps.filter((c) => c && typeof c === 'object' && HW_KINDS.has(c.kind)).map((c) => ({
      kind: c.kind, name: s64(c.name) || c.kind, health: hs(c.health), reading: inRange(c.reading, -1e6, 1e7), unit: s64(c.unit, 12), threshold: inRange(c.threshold, -1e6, 1e7),
    })),
    logs: sanitizeHwLogs(h.logs, receivedAt),
  };
  // 옛 엣지(0.11.0 전)는 inletC 를 보내지 않는다 — 정제된 온도 센서 이름으로 채워 지표 롤업에도 쌓이게(화면 판정과 같은 함수).
  if (out.inletC === null) out.inletC = inRange(inletOf(out), -50, 200);
  return out;
}
/** vCenter 성능 카운터 정제 — 아는 필드만, 범위 밖은 null. 모두 null 이면 null. */
export function sanitizePerf(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {
    cpuReadyPct: inRange(p.cpuReadyPct, 0, 100), memSwapInKBps: inRange(p.memSwapInKBps, 0, 1e8), memBalloonMB: inRange(p.memBalloonMB, 0, 1e8),
    netMbps: inRange(p.netMbps, 0, 1e7), netDropped: inRange(p.netDropped, 0, 1e12), diskLatencyMs: inRange(p.diskLatencyMs, 0, 1e6), diskMBps: inRange(p.diskMBps, 0, 1e7),
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}
const DAY_MS = 86400000;
const FP_RE = /^[0-9A-Fa-f:]{0,100}$/;
/** TLS 인증서 점검 결과 정제 — 남은 날수는 엣지 값이 아니라 중앙 수신 시각으로 계산한다. */
export function sanitizeTls(t, receivedAt) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const ca = numOrNull(t.checkedAt);
  const checkedAt = ca === null || ca > receivedAt || ca < receivedAt - DAY_MS ? receivedAt : Math.floor(ca);
  if (typeof t.error === 'string' && t.error) return { error: t.error.slice(0, 200), checkedAt, notAfter: null, daysLeft: null };
  const notAfter = inRange(t.notAfter, 0, 8e12); // 서기 2200년대까지
  if (notAfter === null) return { error: '만료일을 읽지 못함', checkedAt, notAfter: null, daysLeft: null };
  return {
    notAfter, notBefore: inRange(t.notBefore, 0, 8e12),
    daysLeft: Math.floor(((notAfter - receivedAt) / DAY_MS) * 10) / 10,
    subject: s64(t.subject, 128) || '', issuer: s64(t.issuer, 128) || '', san: s64(t.san, 300) || '',
    fingerprint: typeof t.fingerprint === 'string' && FP_RE.test(t.fingerprint) ? t.fingerprint : '',
    selfSigned: t.selfSigned === true, trusted: t.trusted === true, authError: s64(t.authError) || '',
    protocol: s64(t.protocol, 16) || '', handshakeMs: inRange(t.handshakeMs, 0, 600000), checkedAt, error: null,
  };
}
const STATES = new Set(['up', 'down', 'unknown']);
const AGENT_RE = /^Agent\s+(\S+)$/;

function agentAuth(db) {
  return (req, res, next) => {
    const m = typeof req.headers.authorization === 'string' ? req.headers.authorization.match(AGENT_RE) : null;
    const token = m && m[1].startsWith(TOKEN_PREFIX) && m[1].length <= 200 ? m[1] : null;
    const a = token ? db.prepare('SELECT * FROM edge_agents WHERE token_hash = ?').get(hashToken(token)) : null;
    if (!a || a.revoked) return res.status(401).json({ error: 'agent_unauthorized' });
    const c = db.prepare('SELECT * FROM corporations WHERE id = ?').get(a.corp_id);
    if (!c) return res.status(401).json({ error: 'agent_unauthorized' });
    const ver = String(req.headers['x-agent-version'] || '').slice(0, 32).replace(/[^\w.\-+]/g, '');
    db.prepare('UPDATE edge_agents SET last_seen_at = ?, last_ip = ?, last_version = ? WHERE id = ?')
      .run(now(), String(req.ip || '').slice(0, 64), ver, a.id);
    req.agent = a;
    req.agentCorp = c;
    next();
  };
}

/** 보고 본문 정제 — 순수 함수(테스트가 직접 부른다). */
export function sanitizeReport(body, knownNames, receivedAt) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('본문은 객체여야 합니다.');
  if (!Array.isArray(body.devices)) throw bad('devices 는 배열이어야 합니다.');
  if (body.devices.length > MAX_REPORT_DEVICES) throw bad(`devices 는 ${MAX_REPORT_DEVICES}개까지입니다.`);
  const at = numOrNull(body.collectedAt);
  // 엣지 시각은 수신 시각을 넘지 못한다(미래 시각으로 '항상 최신' 이 되는 것 방지). 1일 넘게 과거면 버리고 수신 시각.
  const observedAt = at === null || at > receivedAt || at < receivedAt - 86400000 ? receivedAt : Math.floor(at);
  const out = new Map();
  let unknownNames = 0;
  let invalid = 0;
  for (const d of body.devices) {
    if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.name !== 'string' || d.name.length > 128) { invalid += 1; continue; }
    if (!knownNames.has(d.name)) { unknownNames += 1; continue; }
    out.set(d.name, {
      state: STATES.has(d.state) ? d.state : 'unknown',
      cpu: pctOrNull(d.cpu),
      memory: pctOrNull(d.memory),
      disk: pctOrNull(d.disk),
      detail: typeof d.detail === 'string' ? d.detail.slice(0, 200) : '',
      hardware: sanitizeHardware(d.hardware, receivedAt),
      perf: sanitizePerf(d.perf),
      tls: sanitizeTls(d.tls, receivedAt),
      inventory: sanitizeInventory(d.inventory, receivedAt),
      storage: sanitizeStorage(d.storage),
      network: sanitizeNetwork(d.network),
      logs: sanitizeLogs(d.logs),
      datastores: sanitizeDatastores(d.datastores),
      clusters: sanitizeClusters(d.clusters),
      alarms: sanitizeAlarms(d.alarms, receivedAt),
      appliance: sanitizeAppliance(d.appliance, receivedAt),
      dvPortgroups: sanitizeDvPortgroups(d.dvPortgroups, receivedAt),
      nics: sanitizeHostNics(d.nics, receivedAt),
      paths: sanitizeHostPaths(d.paths, receivedAt),
      sensors: sanitizeHostSensors(d.sensors, receivedAt),
      // vCenter 유지보수 모드(ESXi 호스트) — 참/거짓만, 그 밖은 '모름'(null, 기록을 건드리지 않는다).
      vcMaintenance: typeof d.vcMaintenance === 'boolean' ? d.vcMaintenance : null,
    });
  }
  return { observedAt, items: out, unknownNames, invalid };
}

export function agentApiRouter(db) {
  const r = express.Router();
  r.use(agentAuth(db));

  /** 엣지가 내려받는 설정 — 법인·데이터센터·장비 목록과 중앙 감시 설정. */
  r.get('/config', (req, res) => {
    const c = req.agentCorp;
    const policies = policiesForCorp(db, c.id);
    const dcs = db.prepare('SELECT id, code, name FROM datacenters WHERE corp_id = ? ORDER BY code').all(c.id);
    const dcCode = new Map(dcs.map((d) => [d.id, d.code]));
    const devices = db.prepare("SELECT name, type, mgmt_address, datacenter_id, tags FROM devices WHERE corp_id = ? AND status != 'retired' ORDER BY name").all(c.id)
      .map((d) => ({ name: d.name, type: d.type, mgmtAddress: d.mgmt_address, datacenter: dcCode.get(d.datacenter_id), tags: colToTags(d.tags) }));
    res.json({
      corp: { code: c.code, name: c.name, status: c.status },
      agent: { name: req.agent.name },
      datacenters: dcs.map((d) => ({ code: d.code, name: d.name })),
      devices,
      monitoring: effectiveMonitoring(policies),
      policies: policies.filter((p) => p.enabled).map((p) => ({ id: p.id, name: p.name, type: p.type, version: p.version })),
      checks: checksForEdge(db, c.id),
      serverTime: now(),
    });
  });

  /** 수집 연결 시험 — 이 법인의 열린 요청을 가져가고(최대 5건), 결과를 돌려준다. */
  r.get('/conn-tests', (req, res) => res.json(claimTests(db, req.agentCorp.id, req.agent.id)));
  r.post('/conn-tests/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'bad_request' });
    const r2 = finishTest(db, req.agentCorp.id, req.agent.id, id, req.body);
    return res.status(r2.status).json(r2.status === 200 ? { ok: true } : { error: r2.status === 404 ? 'not_found' : 'conflict' });
  });

  /** 상태 보고 — 장비별 최신 상태를 한 트랜잭션으로 갱신한다. */
  r.post('/report', wrap((req, res) => {
    const c = req.agentCorp;
    if (c.status !== 'active') throw new HttpError(409, 'conflict', '비활성 법인입니다.');
    const receivedAt = now();
    const devRows = db.prepare('SELECT id, name, type, tags, status, datacenter_id FROM devices WHERE corp_id = ?').all(c.id);
    const metaOf = new Map(devRows.map((d) => [d.id, { datacenterId: d.datacenter_id, type: d.type }]));
    const isVcenter = new Set(devRows.filter((d) => d.type === 'vcenter').map((d) => d.id));
    const isEsxi = new Set(devRows.filter((d) => d.type === 'esxi_host').map((d) => d.id));
    const ids = new Map(devRows.map((d) => [d.name, d.id]));
    const devices = new Map(devRows.map((d) => [d.name, { id: d.id, tags: colToTags(d.tags), status: d.status }]));
    const rep = sanitizeReport(req.body, ids, receivedAt);
    const up = db.prepare(
      `INSERT INTO device_status (device_id, corp_id, state, cpu, memory, disk, detail, observed_at, received_at, agent_id, perf)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET state = excluded.state, cpu = excluded.cpu, memory = excluded.memory, disk = excluded.disk,
         detail = excluded.detail, perf = excluded.perf, observed_at = excluded.observed_at, received_at = excluded.received_at, agent_id = excluded.agent_id
       WHERE excluded.observed_at >= device_status.observed_at`,
    );
    const counts = { up: 0, down: 0, unknown: 0 };
    const prevObs = new Map(db.prepare('SELECT device_id, observed_at FROM device_status WHERE corp_id = ?').all(c.id).map((r) => [r.device_id, r.observed_at]));
    const resolve = monitoringFor(policiesForCorp(db, c.id));
    let ev = { opened: 0, closed: 0, held: 0 };
    const hwUp = db.prepare(
      `INSERT INTO device_hardware (device_id, corp_id, health, data, observed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET health = excluded.health, data = excluded.data, observed_at = excluded.observed_at
       WHERE excluded.observed_at >= device_hardware.observed_at`,
    );
    const tlsUp = db.prepare(
      `INSERT INTO device_tls (device_id, corp_id, not_after, data, observed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET not_after = excluded.not_after, data = excluded.data, observed_at = excluded.observed_at
       WHERE excluded.observed_at >= device_tls.observed_at`,
    );
    const stUp = db.prepare(
      `INSERT INTO device_storage (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, observed_at = excluded.observed_at
       WHERE excluded.observed_at >= device_storage.observed_at`,
    );
    const netUp = db.prepare(
      `INSERT INTO device_network (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, observed_at = excluded.observed_at
       WHERE excluded.observed_at >= device_network.observed_at`,
    );
    const addRollup = rollupWriter(db);
    const writeConfig = configWriter(db, c.id);
    const writeLogs = logWriter(db);
    const writeDatastores = datastoreWriter(db, c.id);
    const writeClusters = clusterWriter(db, c.id);
    const writeAlarms = alarmWriter(db, c.id);
    const writeAppliance = applianceWriter(db, c.id);
    const writeDvpg = dvpgWriter(db, c.id);
    const writeNics = hostNicsWriter(db, c.id);
    const writePaths = hostPathsWriter(db, c.id);
    const writeSensors = hostSensorsWriter(db, c.id);
    const writeMaint = maintWriter(db, c.id);
    const writeBmc = bmcSeenWriter(db);
    let rolled = 0;
    // 서비스 점검 — 이 법인의 사용 중인 점검 id 만 받는다. 판정은 중앙(judge).
    const checkRows = db.prepare(`SELECT c.* FROM http_checks c JOIN devices d ON d.id = c.device_id WHERE d.corp_id = ? AND c.enabled = 1`).all(c.id);
    const checkResults = sanitizeCheckResults(req.body.checks, new Map(checkRows.map((x) => [x.id, x])));
    const hasChecks = new Set(checkRows.map((x) => x.device_id));
    const checkSummary = { reported: checkResults.length, failing: checkResults.filter((x) => !x.ok).length };
    tx(db, () => {
      const byDevice = applyCheckResults(db, checkResults, rep.observedAt);
      for (const [name, s] of rep.items) {
        const id = ids.get(name);
        // 결과가 온 장비는 그 결과로, 점검이 하나도 없는 장비는 '실패 없음' 으로(지운 점검의 이벤트를 닫는다). 결과가 안 온 장비는 판단하지 않는다.
        if (byDevice.has(id)) s.checks = byDevice.get(id);
        else if (!hasChecks.has(id)) s.checks = { total: 0, failing: [] };
      }
      for (const [name, s] of rep.items) {
        const id = ids.get(name);
        const changed = up.run(id, c.id, s.state, s.cpu, s.memory, s.disk, s.detail, rep.observedAt, receivedAt, req.agent.id, s.perf ? JSON.stringify(s.perf) : null).changes;
        // 더 새 관측일 때만 추이에 누적(같은 보고 재전송·늦게 온 옛 보고를 두 번 세지 않는다).
        // 같은 시각 재전송은 device_status 갱신은 되지만(>=) 추이에는 한 번만 — 이전 관측 시각과 비교한다.
        if (changed && (prevObs.get(id) ?? -1) < rep.observedAt) { addRollup(id, c.id, s, rep.observedAt, metaOf.get(id)); rolled += 1; }
        if (s.hardware) {
          // BMC 기록 서명은 하드웨어 최신값을 바꾸기 전에 — 직전 보고에 기록 목록이 있었는지(기준선)를 본다.
          writeBmc(id, s.hardware.logs, rep.observedAt, receivedAt);
          hwUp.run(id, c.id, s.hardware.health, JSON.stringify(s.hardware), rep.observedAt);
        }
        // 물리 NIC 링크는 ESXi 호스트 장비 것만 — 구성 변경 추적(nicLinks)보다 먼저 거른다.
        if (s.nics && !isEsxi.has(id)) s.nics = null;
        if (s.nics) writeNics(id, s.nics, rep.observedAt);
        // 스토리지 경로(멀티패스)도 ESXi 호스트 장비 것만 — 구성 변경 추적(storPaths)보다 먼저 거른다.
        if (s.paths && !isEsxi.has(id)) s.paths = null;
        if (s.paths) writePaths(id, s.paths, rep.observedAt);
        // vCenter 하드웨어 센서도 ESXi 호스트 장비 것만
        if (s.sensors && !isEsxi.has(id)) s.sensors = null;
        if (s.sensors) writeSensors(id, s.sensors, rep.observedAt);
        writeConfig(id, s, rep.observedAt);
        if (s.storage) stUp.run(id, c.id, JSON.stringify(s.storage), rep.observedAt);
        if (s.network) netUp.run(id, c.id, JSON.stringify(s.network), rep.observedAt);
        if (s.logs) writeLogs(id, c.id, s.logs, rep.observedAt);
        // 데이터스토어는 vCenter 장비 것만 받는다(다른 장비에 실려 오면 버리고 이벤트 판단도 하지 않는다).
        if (s.datastores && !isVcenter.has(id)) s.datastores = null;
        if (s.datastores) writeDatastores(id, s.datastores, rep.observedAt);
        if (s.clusters && !isVcenter.has(id)) s.clusters = null;
        if (s.clusters) writeClusters(id, s.clusters, rep.observedAt);
        if (s.alarms && !isVcenter.has(id)) s.alarms = null;
        if (s.alarms) writeAlarms(id, s.alarms, receivedAt);
        // 어플라이언스 상태도 vCenter 장비 것만(이벤트 판단 전에 걸러 둔다).
        if (s.appliance && !isVcenter.has(id)) s.appliance = null;
        if (s.appliance) writeAppliance(id, s.appliance, rep.observedAt);
        // 분산 포트그룹도 vCenter 장비 것만
        if (s.dvPortgroups && !isVcenter.has(id)) s.dvPortgroups = null;
        if (s.dvPortgroups) writeDvpg(id, s.dvPortgroups);
        // 유지보수 모드는 ESXi 호스트 장비 것만 — 이벤트 판단(무음) 전에 써 둔다(같은 보고의 꺼짐도 무음이 되게).
        if (isEsxi.has(id)) writeMaint(id, s.vcMaintenance, rep.observedAt);
        if (s.tls) tlsUp.run(id, c.id, s.tls.notAfter, JSON.stringify(s.tls), s.tls.checkedAt);
        counts[s.state] += 1;
      }
      addRollup.flush();
      // BMC 새 위험 기록 — 하드웨어가 온 장비와 이벤트가 열린 장비만(나머지는 판단하지 않는다).
      const bmcNew = bmcNewJudge(db, c.id, rep.observedAt);
      for (const [name, s] of rep.items) s.bmcNew = bmcNew(ids.get(name), s.hardware);
      ev = applyEvents(db, c.id, rep.items, devices, resolve, rep.observedAt);
    });
    const summary = { accepted: rep.items.size, ...counts, sampled: rolled, eventsOpened: ev.opened, eventsClosed: ev.closed, eventsPending: ev.held, checks: checkSummary, configChanges: writeConfig.count(), unknownNames: rep.unknownNames, invalid: rep.invalid, observedAt: rep.observedAt };
    db.prepare('UPDATE edge_agents SET last_report_at = ?, last_summary = ? WHERE id = ?').run(receivedAt, JSON.stringify(summary), req.agent.id);
    // 0건이어도 요약을 남긴다(무음 실패 금지 — 화면에서 '보고는 왔지만 맞는 장비가 없음' 을 볼 수 있게).
    if (!rep.items.size) console.warn(`[agent] ${c.code}/${req.agent.name}: 보고 0건 (모르는 이름 ${rep.unknownNames}, 형식 오류 ${rep.invalid})`);
    res.json(summary);
  }));

  /** VM 목록 — vCenter 장비 하나의 전체 목록(바뀌었을 때·1시간마다). 이 법인의 vCenter 장비 이름만 받는다. */
  r.post('/vms', wrap((req, res) => {
    const c = req.agentCorp;
    if (c.status !== 'active') throw new HttpError(409, 'conflict', '비활성 법인입니다.');
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('본문은 객체여야 합니다.');
    if (typeof b.vcenter !== 'string' || b.vcenter.length > 128) throw bad('vcenter 는 장비 이름입니다.');
    if (!Array.isArray(b.vms)) throw bad('vms 는 배열이어야 합니다.');
    if (b.vms.length > MAX_VMS) throw bad(`vms 는 ${MAX_VMS}개까지입니다.`);
    const vc = db.prepare("SELECT id FROM devices WHERE corp_id = ? AND name = ? AND type = 'vcenter' AND status != 'retired'").get(c.id, b.vcenter);
    if (!vc) throw bad('이 법인에 그 이름의 vCenter 장비가 없습니다.');
    const receivedAt = now();
    const { items, invalid } = sanitizeVms(b.vms, receivedAt);
    // 버린 줄이 있으면 '목록에서 빠짐' 을 변경 기록에 남기지 않는다(못 읽은 VM 이 지워진 것으로 보이지 않게).
    const r2 = applyVms(db, c.id, vc.id, items, receivedAt, { truncated: items.length >= MAX_VMS || invalid > 0 });
    res.json({ ...r2, invalid });
  }));

  return r;
}
