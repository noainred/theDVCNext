// 엣지 Redfish 수집기 — 가짜 BMC(옛 Thermal/Power 방식 · 새 ThermalSubsystem/PowerSubsystem 방식)로 요약·인증 실패·시한·중앙 반영을 확인한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, seed } from './_helpers.js';
import { collectRedfish, healthOf } from '../../edge/redfish.js';
import { runOnce } from '../../edge/agent.js';
import { sanitizeHardware } from '../src/edge/agentApi.js';
import { hardwareDetail } from '../src/edge/events.js';
import { inletOf } from '../src/compute/compute.js';

const ok = { State: 'Enabled', Health: 'OK' };
function bmc(style, { failDisk = false, fanHealth = 'OK', hang = false, intake = false, logs = null } = {}) {
  const stats = { auth: 0, req: 0 };
  const R = {
    '/redfish/v1': { Systems: { '@odata.id': '/redfish/v1/Systems' }, Chassis: { '@odata.id': '/redfish/v1/Chassis' }, Managers: { '@odata.id': '/redfish/v1/Managers' } },
    '/redfish/v1/Systems': { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] },
    '/redfish/v1/Systems/1': {
      Status: { State: 'Enabled', HealthRollup: fanHealth === 'OK' ? 'OK' : fanHealth }, PowerState: 'On', Manufacturer: 'Dell Inc.', Model: 'PowerEdge R760',
      SerialNumber: 'ABC123', BiosVersion: '2.1.5', ProcessorSummary: { Count: 2, Status: ok }, MemorySummary: { TotalSystemMemoryGiB: 512, Status: ok },
      Storage: { '@odata.id': '/redfish/v1/Systems/1/Storage' },
    },
    '/redfish/v1/Managers': { Members: [{ '@odata.id': '/redfish/v1/Managers/1' }] },
    '/redfish/v1/Managers/1': { FirmwareVersion: '7.00.30.00' },
    '/redfish/v1/Chassis': { Members: [{ '@odata.id': '/redfish/v1/Chassis/1' }] },
    '/redfish/v1/Systems/1/Storage': { Members: [{ '@odata.id': '/redfish/v1/Systems/1/Storage/RAID' }] },
    '/redfish/v1/Systems/1/Storage/RAID': { StorageControllers: [{ Name: 'PERC H965i', Status: ok }], Drives: [{ '@odata.id': '/redfish/v1/Drives/0' }, { '@odata.id': '/redfish/v1/Drives/1' }] },
    '/redfish/v1/Drives/0': { Name: 'Disk 0', Status: ok, PredictedMediaLifeLeftPercent: 97 },
    '/redfish/v1/Drives/1': { Name: 'Disk 1', Status: { State: 'Absent' } },
  };
  if (style === 'legacy') {
    R['/redfish/v1/Chassis/1'] = { Thermal: { '@odata.id': '/redfish/v1/Chassis/1/Thermal' }, Power: { '@odata.id': '/redfish/v1/Chassis/1/Power' } };
    R['/redfish/v1/Chassis/1/Thermal'] = {
      Temperatures: [{ Name: 'Inlet', ReadingCelsius: 24, UpperThresholdCritical: 47, Status: ok }, { Name: 'CPU1', ReadingCelsius: 61, Status: ok },
        ...(intake ? [{ Name: 'Front Air', PhysicalContext: 'Intake', ReadingCelsius: 26, Status: ok }] : [])],
      Fans: [{ Name: 'Fan1', Reading: 7200, ReadingUnits: 'RPM', Status: { State: 'Enabled', Health: fanHealth } }],
    };
    R['/redfish/v1/Chassis/1/Power'] = { PowerControl: [{ PowerConsumedWatts: 412 }], PowerSupplies: [{ Name: 'PSU1', PowerCapacityWatts: 1400, Status: ok }] };
  } else {
    R['/redfish/v1/Chassis/1'] = { ThermalSubsystem: { '@odata.id': '/redfish/v1/Chassis/1/ThermalSubsystem' }, PowerSubsystem: { '@odata.id': '/redfish/v1/Chassis/1/PowerSubsystem' }, EnvironmentMetrics: { '@odata.id': '/redfish/v1/Chassis/1/EnvironmentMetrics' } };
    R['/redfish/v1/Chassis/1/ThermalSubsystem'] = { ThermalMetrics: { '@odata.id': '/redfish/v1/Chassis/1/ThermalSubsystem/ThermalMetrics' }, Fans: { '@odata.id': '/redfish/v1/Chassis/1/ThermalSubsystem/Fans' } };
    R['/redfish/v1/Chassis/1/ThermalSubsystem/ThermalMetrics'] = { TemperatureReadingsCelsius: [{ DataSourceUri: '/redfish/v1/Chassis/1/Sensors/Inlet', Reading: 23 }, { DeviceName: 'CPU 1', Reading: 66 }],
      ...(intake ? { TemperatureSummaryCelsius: { Intake: { DataSourceUri: '/redfish/v1/Chassis/1/Sensors/FrontAir', Reading: 25 } } } : {}) };
    R['/redfish/v1/Chassis/1/ThermalSubsystem/Fans'] = { Members: [{ '@odata.id': '/redfish/v1/Chassis/1/ThermalSubsystem/Fans/1' }] };
    R['/redfish/v1/Chassis/1/ThermalSubsystem/Fans/1'] = { Name: 'Fan 1', Status: { State: 'Enabled', Health: fanHealth }, SpeedPercent: { Reading: 40 } };
    R['/redfish/v1/Chassis/1/PowerSubsystem'] = { PowerSupplies: { '@odata.id': '/redfish/v1/Chassis/1/PowerSubsystem/PowerSupplies' } };
    R['/redfish/v1/Chassis/1/PowerSubsystem/PowerSupplies'] = { Members: [{ '@odata.id': '/redfish/v1/Chassis/1/PowerSubsystem/PowerSupplies/1' }] };
    R['/redfish/v1/Chassis/1/PowerSubsystem/PowerSupplies/1'] = { Name: 'PSU 1', Status: ok, PowerCapacityWatts: 1600 };
    R['/redfish/v1/Chassis/1/EnvironmentMetrics'] = { PowerWatts: { Reading: 388 } };
  }
  addLogs(R, logs);
  const srv = http.createServer((req, res) => {
    stats.req += 1;
    if (req.headers.authorization !== `Basic ${Buffer.from('mon:pw').toString('base64')}`) { stats.auth += 1; res.writeHead(401); return res.end(); }
    if (hang && req.url.startsWith('/redfish/v1/Systems/1')) return; // 응답하지 않음
    if (failDisk && req.url.startsWith('/redfish/v1/Drives')) { res.writeHead(500); return res.end(); }
    const body = R[req.url];
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

// BMC 이벤트 로그 — inline(iDRAC 식 Managers/1 'Sel', 항목이 펼쳐져 옴) · expand(iLO 식 Systems/1 'IML', 링크뿐 → $expand=. 지원) ·
// noexpand(링크뿐이고 펼치기 미지원 → 모름) · 모두 Lclog 같은 읽지 않는 로그와 함께 둔다.
const ENTRIES = [
  { Id: '1', Created: '2026-12-10T01:00:00Z', Severity: 'OK', Message: 'Log cleared' },
  { Id: '2', Created: '2026-12-15T03:00:00Z', Severity: 'Warning', Message: 'Correctable memory error rate exceeded for DIMM A1.', MessageId: 'MEM0702' },
  { Id: '3', Created: '2026-12-16T04:00:00Z', Severity: 'Critical', Message: 'Power supply 2 input lost.', MessageId: 'PSU0003' },
  { Id: '4', Created: 'not-a-date', MessageSeverity: 'Caution', Message: 'Fan 3 RPM below threshold' },
];
function addLogs(R, mode) {
  if (!mode) return;
  R['/redfish/v1/Managers/1'] = { ...R['/redfish/v1/Managers/1'], LogServices: { '@odata.id': '/redfish/v1/Managers/1/LogServices' } };
  R['/redfish/v1/Systems/1'] = { ...R['/redfish/v1/Systems/1'], LogServices: { '@odata.id': '/redfish/v1/Systems/1/LogServices' } };
  R['/redfish/v1/Systems/1/LogServices'] = { Members: [] };
  R['/redfish/v1/Managers/1/LogServices'] = { Members: [{ '@odata.id': '/redfish/v1/Managers/1/LogServices/Lclog' }] };
  R['/redfish/v1/Managers/1/LogServices/Lclog'] = { Id: 'Lclog', Entries: { '@odata.id': '/redfish/v1/Managers/1/LogServices/Lclog/Entries' } };
  R['/redfish/v1/Managers/1/LogServices/Lclog/Entries'] = { Members: [{ Id: 'x', Created: '2026-12-17T00:00:00Z', Severity: 'Critical', Message: 'USR0030 login failed' }] };
  if (mode === 'inline') {
    R['/redfish/v1/Managers/1/LogServices'].Members.push({ '@odata.id': '/redfish/v1/Managers/1/LogServices/Sel' });
    R['/redfish/v1/Managers/1/LogServices/Sel'] = { Id: 'Sel', Entries: { '@odata.id': '/redfish/v1/Managers/1/LogServices/Sel/Entries' } };
    R['/redfish/v1/Managers/1/LogServices/Sel/Entries'] = { Members: ENTRIES };
  } else {
    R['/redfish/v1'] = { ...R['/redfish/v1'], ProtocolFeaturesSupported: { ExpandQuery: { NoLinks: mode === 'expand' } } };
    R['/redfish/v1/Systems/1/LogServices'].Members.push({ '@odata.id': '/redfish/v1/Systems/1/LogServices/IML/' });
    R['/redfish/v1/Systems/1/LogServices/IML/'] = { Id: 'IML', Entries: { '@odata.id': '/redfish/v1/Systems/1/LogServices/IML/Entries/' } };
    R['/redfish/v1/Systems/1/LogServices/IML/Entries/'] = { Members: ENTRIES.map((e) => ({ '@odata.id': `/redfish/v1/Systems/1/LogServices/IML/Entries/${e.Id}` })) };
    R['/redfish/v1/Systems/1/LogServices/IML/Entries?$expand=.'] = { Members: ENTRIES };
  }
}

test('하드웨어 기록 — 알려진 로그의 경고·위험만 새것부터, 펼칠 수 없으면 모름(null), 중앙 정제', async () => {
  const want = [['critical', 'Power supply 2 input lost.', 'PSU0003'], ['warning', 'Correctable memory error rate exceeded for DIMM A1.', 'MEM0702'], ['warning', 'Fan 3 RPM below threshold', null]];
  for (const [mode, source] of [['inline', 'Sel'], ['expand', 'IML']]) {
    const b = await bmc('subsystem', { logs: mode });
    try {
      const r = await collectRedfish({ url: b.url, username: 'mon', password: 'pw' });
      assert.deepEqual(r.logs.map((l) => [l.severity, l.message, l.msgId]), want, mode); // OK·Lclog 는 빠지고, 시각 모름은 맨 뒤
      assert.deepEqual([r.logs[0].at, r.logs[2].at, r.logs[0].source], [Date.parse('2026-12-16T04:00:00Z'), null, source]);
      assert.deepEqual(r.partial, []);
    } finally { b.srv.close(); }
  }
  for (const mode of ['noexpand', null]) {
    const b = await bmc('subsystem', { logs: mode });
    try { assert.equal((await collectRedfish({ url: b.url, username: 'mon', password: 'pw' })).logs, null, String(mode)); } finally { b.srv.close(); }
  }
  // 중앙 정제 — 경고·위험만·상한·글 길이·제어 문자·미래 시각은 수신 시각으로·2000년 전은 null·msgId 모양
  const now = Date.parse('2026-12-18T00:00:00Z');
  const h = sanitizeHardware({ logs: [
    { at: now + 86400000, severity: 'critical', message: 'a\u0000b\nc', msgId: 'PSU0003', source: 'Sel' },
    { at: 1000, severity: 'warning', message: 'x'.repeat(500), msgId: 'bad id!' },
    { at: now, severity: 'ok', message: 'drop' }, 'junk',
    ...Array.from({ length: 20 }, () => ({ at: now, severity: 'warning', message: 'm' })),
  ] }, now);
  assert.equal(h.logs.length, 8); // 앞 10개 중 'ok'·문자열 둘을 뺀 수
  assert.deepEqual([h.logs[0].at, h.logs[0].message, h.logs[0].msgId, h.logs[0].source], [now, 'a b c', 'PSU0003', 'Sel']);
  assert.deepEqual([h.logs[1].at, h.logs[1].message.length, h.logs[1].msgId], [null, 200, null]);
  assert.equal(sanitizeHardware({}).logs, null); // 옛 엣지 = 모름
  assert.deepEqual(sanitizeHardware({ logs: [] }).logs, []);
});

test('하드웨어 이벤트 내용 — 지난 24시간 BMC 기록 한 줄(심각이면 위험 먼저), 오래됐거나 모르면 붙이지 않음', () => {
  const at = Date.parse('2026-12-18T00:00:00Z');
  const comps = [{ kind: 'psu', name: 'PS2', health: 'critical' }];
  const logs = [
    { at: at - 3600000, severity: 'warning', message: 'Fan 3 low' },
    { at: at - 7200000, severity: 'critical', message: 'PS2 input lost' },
    { at: at - 3 * 86400000, severity: 'critical', message: 'old' },
  ];
  assert.equal(hardwareDetail({ health: 'critical', components: comps, logs }, at), '심각: 전원공급장치 PS2 · BMC 기록: PS2 input lost');
  assert.equal(hardwareDetail({ health: 'warning', components: [], logs }, at), '경고: 시스템 상태 · BMC 기록: Fan 3 low');
  assert.equal(hardwareDetail({ health: 'critical', components: comps, logs: [logs[2]] }, at), '심각: 전원공급장치 PS2');
  assert.equal(hardwareDetail({ health: 'critical', components: comps, logs: null }, at), '심각: 전원공급장치 PS2');
});

test('상태 해석 — Absent·Disabled 는 판정에서 뺀다', () => {
  assert.equal(healthOf({ State: 'Absent', Health: 'Critical' }), null);
  assert.equal(healthOf({ State: 'Enabled', HealthRollup: 'Warning', Health: 'OK' }), 'warning');
  assert.equal(healthOf(null), null);
});

for (const style of ['legacy', 'subsystem']) {
  test(`요약 — ${style} 방식`, async () => {
    const b = await bmc(style);
    try {
      const r = await collectRedfish({ url: b.url, username: 'mon', password: 'pw' });
      assert.equal(r.health, 'ok');
      assert.equal(r.model, 'PowerEdge R760');
      assert.equal(r.bmcFirmware, '7.00.30.00');
      assert.equal(r.cpuCount, 2);
      assert.equal(r.powerWatts, style === 'legacy' ? 412 : 388);
      assert.equal(r.maxTempC, style === 'legacy' ? 61 : 66);
      assert.equal(r.inletC, style === 'legacy' ? 24 : 23); // Intake 표시가 없으면 이름(Inlet)으로
      assert.deepEqual(r.components.filter((c) => c.kind === 'drive').map((c) => c.name), ['Disk 0']); // Absent 디스크는 빠진다
      assert.equal(r.components.find((c) => c.kind === 'psu').reading, style === 'legacy' ? 1400 : 1600);
      assert.deepEqual(r.partial, []);
    } finally { b.srv.close(); }
  });
}

test('흡기 온도 — Redfish Intake(TemperatureSummaryCelsius·PhysicalContext)가 이름보다 먼저, 중앙은 옛 보고를 이름으로', async () => {
  for (const [style, want] of [['legacy', 26], ['subsystem', 25]]) {
    const b = await bmc(style, { intake: true });
    try { assert.equal((await collectRedfish({ url: b.url, username: 'mon', password: 'pw' })).inletC, want, style); } finally { b.srv.close(); }
  }
  assert.equal(sanitizeHardware({ inletC: '27' }).inletC, 27);
  assert.equal(sanitizeHardware({ inletC: 999 }).inletC, null);
  assert.equal(inletOf({ inletC: 22, components: [{ kind: 'temp', name: 'Inlet', reading: 30 }] }), 22);
  assert.equal(inletOf({ components: [{ kind: 'temp', name: '01-Inlet Ambient', reading: 21 }, { kind: 'temp', name: 'CPU 1', reading: 70 }] }), 21);
  assert.equal(inletOf({ components: [{ kind: 'temp', name: 'CPU 1', reading: 70 }] }), null); // 최고 온도로 대신하지 않는다
  assert.equal(inletOf(null), null);
});

test('부속 일부를 못 읽어도 나머지는 보고하고 partial 로 표시', async () => {
  const b = await bmc('legacy', { failDisk: true, fanHealth: 'Critical' });
  try {
    const r = await collectRedfish({ url: b.url, username: 'mon', password: 'pw' });
    assert.deepEqual(r.partial, ['디스크']);
    assert.equal(r.health, 'critical');
    assert.equal(r.components.find((c) => c.kind === 'fan').health, 'critical');
  } finally { b.srv.close(); }
});

test('시한이 지나면 요청을 끊는다 · https 가 아닌 원격 주소는 거부', async () => {
  const b = await bmc('legacy', { hang: true });
  try {
    const t0 = Date.now();
    await assert.rejects(collectRedfish({ url: b.url, username: 'mon', password: 'pw' }, { deadlineMs: 300 }), /시한/);
    assert.ok(Date.now() - t0 < 3000);
  } finally { b.srv.close(); }
  await assert.rejects(collectRedfish({ url: 'http://10.0.0.5', username: 'a', password: 'b' }), /https/);
});

test('하드웨어 정제 — 모르는 필드·종류 버림, 범위 밖 null, 상한', () => {
  const h = sanitizeHardware({
    health: 'boom', model: 'x'.repeat(500), maxTempC: 9999, powerWatts: '350', evil: 1,
    components: [{ kind: 'temp', name: 'a', health: 'ok', reading: '40' }, { kind: 'rootkit', name: 'b' }, ...Array.from({ length: 300 }, () => ({ kind: 'fan', health: 'ok' }))],
  });
  assert.equal(h.health, null);
  assert.equal(h.model.length, 64);
  assert.equal(h.maxTempC, null);
  assert.equal(h.powerWatts, 350);
  assert.equal(h.evil, undefined);
  assert.ok(h.components.length <= 200);
  assert.ok(!h.components.some((c) => c.kind === 'rootkit'));
  assert.equal(h.components[0].reading, 40);
  assert.equal(sanitizeHardware('x'), null);
});

test('엣지 → 중앙: 하드웨어 이상이 이벤트로 열리고, 장비 상세·추이에 보이고, 인증 실패면 다시 로그인하지 않는다', async () => {
  const t = await startServer(); const s = await seed(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-'));
  const good = await bmc('legacy', { fanHealth: 'Warning' });
  const bad = await bmc('legacy');
  try {
    for (const name of ['kr-srv-1', 'kr-srv-2']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const file = path.join(dir, 'rf.json');
    fs.writeFileSync(file, JSON.stringify([
      { device: 'kr-srv-1', url: good.url, username: 'mon', password: 'pw' },
      { device: 'kr-srv-2', url: bad.url, username: 'mon', password: 'wrong' },
    ]));
    const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, REDFISH_FILE: file, PROBE_TIMEOUT_MS: '300' };
    const { summary } = await runOnce(env);
    assert.equal(summary.eventsOpened, 1);
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const d1 = list.find((d) => d.name === 'kr-srv-1');
    const d2 = list.find((d) => d.name === 'kr-srv-2');
    assert.equal(d1.hardware.health, 'warning');
    assert.equal(d2.live.state, 'unknown');
    const det = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${d1.id}`)).body;
    assert.equal(det.hardware.model, 'PowerEdge R760');
    assert.equal(det.events[0].kind, 'hardware');
    assert.match(det.events[0].detail, /경고: 팬 Fan1/);
    const m = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${d1.id}/metrics?range=1h`)).body;
    assert.equal(m.summary.power.avg, 412);
    assert.equal(m.summary.temp.max, 61);
    const authTries = bad.stats.auth;
    await runOnce(env);
    assert.equal(bad.stats.auth, authTries); // 인증 실패한 BMC 에는 다시 로그인하지 않는다
  } finally {
    good.srv.close(); bad.srv.close(); await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
