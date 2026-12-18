// ESXi 하드웨어 센서(vCenter 경유, 엣지 0.21.0) — 엣지 파싱(센서 healthState·하드웨어 상태 요소, 대소문자·값 단위) · 중앙 정제 ·
// 판정(빨강 문제 · 노랑 주의 · 모름은 판정 안 함 · 오래됨) · 볼 것 · 화면 응답 · 요약 수 · 아침 요약 · 주간 리포트.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseHostSensors, MAX_SENSOR_PROBLEMS } from '../../edge/vcenter.js';
import { sanitizeHostSensors, sensorOf, sensorChecks, SENSOR_STALE_MIN } from '../src/hosthw/sensors.js';

const MIN = 60000;
const sensorXml = (name, key, type, reading, mod, unit) => `<HostNumericSensorInfo>${name ? `<name>${name}</name>` : ''}`
  + `${key ? `<healthState><label>${key}</label><summary>x</summary><key>${key}</key></healthState>` : ''}`
  + `<currentReading>${reading}</currentReading><unitModifier>${mod}</unitModifier><baseUnits>${unit}</baseUnits><rateUnits>none</rateUnits><sensorType>${type}</sensorType></HostNumericSensorInfo>`;
const partXml = (tag, type, name, key) => `<${tag} xsi:type="${type}"><name>${name}</name><status><label>${key}</label><summary>s</summary><key>${key}</key></status></${tag}>`;

test('엣지 파싱 — 상태별 수, 노랑·빨강 센서만(빨강 먼저), 값 = 읽음 × 10^단위, 하드웨어 상태 요소(대소문자 무시), 속성이 없는 호스트는 빠짐', () => {
  const xml = '<objects><obj type="HostSystem">host-10</obj>'
    + '<propSet><name>runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo</name><val xsi:type="ArrayOfHostNumericSensorInfo">'
    + sensorXml('Fan 1 --- Normal', 'green', 'fan', 840000, -2, 'RPM')
    + sensorXml('System Board 1 Inlet Temp', 'yellow', 'temperature', 4100, -2, 'Degrees C')
    + sensorXml('Power Supply 2 PS2 Status --- Power Supply AC lost', 'red', 'power', 0, 0, 'unspecified')
    + sensorXml('Weird', null, 'mystery', 1, 0, 'x') // healthState 없음 → 모름
    + sensorXml('Odd key', 'purple', 'voltage', 1, 0, 'Volts') // 모르는 키 → 모름
    + '</val></propSet>'
    + '<propSet><name>runtime.healthSystemRuntime.hardwareStatusInfo</name><val xsi:type="HostHardwareStatusInfo">'
    + partXml('memoryStatusInfo', 'HostHardwareElementInfo', 'Memory Device 2 DIMM_A2 --- Correctable ECC', 'Yellow')
    + partXml('cpuStatusInfo', 'HostHardwareElementInfo', 'CPU1 Level-2 Cache is 1048576 B', 'Green')
    + partXml('storageStatusInfo', 'HostStorageElementInfo', 'Disk 3 on RAID', 'Red')
    + '</val></propSet></objects>'
    + '<objects><obj type="HostSystem">host-11</obj></objects>';
  const r = parseHostSensors(`<x>${xml}</x>`);
  assert.deepEqual(Object.keys(r), ['host-10']);
  const h = r['host-10'];
  assert.deepEqual([h.total, h.green, h.yellow, h.red, h.unknown], [5, 1, 1, 1, 2]);
  assert.deepEqual(h.problems, [
    { name: 'Power Supply 2 PS2 Status --- Power Supply AC lost', type: 'power', state: 'red', reading: 0, unit: null },
    { name: 'System Board 1 Inlet Temp', type: 'temperature', state: 'yellow', reading: 41, unit: 'Degrees C' },
  ]);
  assert.deepEqual(h.parts, [{ part: 'storage', name: 'Disk 3 on RAID', state: 'red' }, { part: 'memory', name: 'Memory Device 2 DIMM_A2 --- Correctable ECC', state: 'yellow' }]);
  // 상한 — 문제 센서는 MAX_SENSOR_PROBLEMS 까지, 수는 전체
  const many = '<objects><obj type="HostSystem">host-12</obj><propSet><name>runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo</name><val>'
    + Array.from({ length: 40 }, (_, k) => sensorXml(`Fan ${k}`, 'yellow', 'fan', 100, 0, 'RPM')).join('') + '</val></propSet></objects>';
  const m = parseHostSensors(many)['host-12'];
  assert.deepEqual([m.total, m.yellow, m.problems.length], [40, 40, MAX_SENSOR_PROBLEMS]);
});

test('중앙 정제 — 상태별 수는 합이 전체를 넘지 않게, 모르는 종류는 기타, 노랑·빨강만, 제어 문자 이름은 버림, 시각은 수신 시각까지', () => {
  const now = Date.now();
  assert.equal(sanitizeHostSensors(null, now), null);
  assert.equal(sanitizeHostSensors({ total: -1 }, now), null);
  const r = sanitizeHostSensors({
    total: 10, red: 3, yellow: 4, unknown: 9, green: 9, readAt: now + 3600000, extra: 1,
    problems: [{ name: 'PS2', type: 'power', state: 'red', reading: '0', unit: 'Watts' }, { name: 'x\u0001', type: 'constructor', state: 'yellow', reading: 'abc' }, { name: 'ok', state: 'green' }, 'x'],
    parts: [{ part: 'memory', name: 'DIMM', state: 'yellow' }, { part: 'gpu', name: 'g', state: 'red' }, { part: 'cpu', name: 'c', state: 'green' }],
  }, now);
  assert.deepEqual([r.total, r.red, r.yellow, r.unknown, r.green, r.readAt], [10, 3, 4, 3, 0, now]);
  assert.equal(Object.hasOwn(r, 'extra'), false);
  assert.deepEqual(r.problems, [{ name: 'PS2', type: 'power', state: 'red', reading: 0, unit: 'Watts' }, { name: null, type: 'other', state: 'yellow', reading: null, unit: null }]);
  assert.deepEqual(r.parts, [{ part: 'memory', name: 'DIMM', state: 'yellow' }]);
});

test('판정 — 빨강 문제, 노랑 주의(센서 수 + 하드웨어 요소 수), 모름만 있으면 정상, 오래되면 판정 안 함 · 볼 것', () => {
  const at = Date.now();
  const row = (data, ago = 0) => ({ data: { total: 100, green: 80, yellow: 0, red: 0, unknown: 20, problems: [], parts: [], readAt: at - ago, ...data }, observedAt: at - ago });
  let s = sensorOf(row({}), at);
  assert.deepEqual([s.tone, s.issues, s.stale], ['ok', [], false]);
  s = sensorOf(row({ red: 1, yellow: 1, problems: [{ name: 'Inlet Temp', type: 'temperature', state: 'yellow', reading: 41, unit: 'Degrees C' }, { name: 'PS2 AC lost', type: 'power', state: 'red', reading: 0, unit: null }],
    parts: [{ part: 'memory', name: 'DIMM_A2 Correctable ECC', state: 'yellow' }] }), at);
  assert.equal(s.tone, 'bad');
  assert.deepEqual(s.issues.map((i) => [i.level, i.label, i.count]), [['bad', '센서 위험', 1], ['warn', '센서 경고', 2]]);
  assert.equal(s.issues[0].text, '하드웨어 센서 위험 1개(전원 PS2 AC lost)'); // 단위 없는 이산 센서는 값을 적지 않음
  assert.equal(s.issues[1].text, '하드웨어 센서 경고 2개(온도 Inlet Temp 41 Degrees C, 메모리 DIMM_A2 Correctable ECC)');
  assert.deepEqual(s.problems.map((x) => x.state), ['red', 'yellow']);
  // 하드웨어 요소만 노랑 — 주의
  assert.equal(sensorOf(row({ parts: [{ part: 'cpu', name: 'CPU1', state: 'yellow' }] }), at).tone, 'warn');
  // 오래됨
  s = sensorOf(row({ red: 1 }, (SENSOR_STALE_MIN + 1) * MIN), at);
  assert.deepEqual([s.tone, s.issues], ['stale', []]);
  // 볼 것 — 위험은 호스트마다(유지보수면 주의), 경고 여러 대는 클러스터 한 줄
  const bad = sensorOf(row({ red: 1, problems: [{ name: 'PS2', type: 'power', state: 'red', reading: null, unit: null }] }), at);
  const warn = sensorOf(row({ yellow: 1, problems: [{ name: 'Fan 3', type: 'fan', state: 'yellow', reading: 1200, unit: 'RPM' }] }), at);
  const cl = { key: 'c1', name: 'prod' };
  let xs = sensorChecks(cl, [{ name: 'esx-a', deviceId: 1, vmsOn: 7, sensor: bad }, { name: 'esx-b', deviceId: 2, sensor: warn }, { name: 'esx-c', deviceId: 3, sensor: warn }]);
  assert.deepEqual(xs.map((k) => [k.level, k.kind, k.host ?? null]), [['bad', 'sensor', 'esx-a'], ['warn', 'sensor', null]]);
  assert.equal(xs[0].text, 'esx-a: 하드웨어 센서 위험 1개(전원 PS2) — 켜진 VM 7대.');
  assert.equal(xs[1].text, 'prod: 하드웨어 센서 경고가 있는 호스트 2대(esx-b, esx-c).');
  xs = sensorChecks(cl, [{ name: 'esx-a', deviceId: 1, maintenance: true, sensor: bad }, { name: 'esx-b', deviceId: 2, sensor: warn }]);
  assert.deepEqual(xs.map((k) => [k.level, k.host]), [['warn', 'esx-a'], ['warn', 'esx-b']]);
  assert.equal(xs[1].text, 'esx-b: 하드웨어 센서 경고 1개(팬 Fan 3 1,200 RPM).');
});

test('가상화 화면·물리 서버·볼 것·요약 수·아침 요약·주간 리포트 — ESXi 가 아닌 장비의 센서는 버림, 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const ids = {};
    for (const n of ['esx-a', 'esx-b']) ids[n] = await mk('esxi_host', n);
    const srv = await mk('server', 'bm-01');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const sensors = (red) => ({ total: 120, green: red ? 99 : 100, red: red ? 1 : 0, yellow: 0, unknown: 20, readAt: Date.now(),
      problems: red ? [{ name: 'Power Supply 2 PS2 Status --- Power Supply AC lost', type: 'power', state: 'red', reading: 0, unit: null }] : [], parts: [] });
    const report = (red, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b'].map(host) }] },
        { name: 'esx-a', state: 'up', sensors: sensors(false) },
        { name: 'esx-b', state: 'up', sensors: sensors(red) },
        { name: 'bm-01', state: 'up', sensors: sensors(true) },
      ] }) }).then((r) => r.status);
    assert.equal(await report(false, Date.now() - 2 * MIN), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(v.clusters[0].hosts.map((h) => [h.name, h.sensor.tone]), [['esx-a', 'ok'], ['esx-b', 'ok']]);
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.sensorIssues, 0);
    // esx-b 전원 공급 장치 빨강 → 문제(켜진 VM 은 VM 목록이 없어 0)
    assert.equal(await report(true, Date.now() - MIN), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(v.clusters[0].hosts.map((h) => [h.name, h.sensor.tone]), [['esx-a', 'ok'], ['esx-b', 'bad']]);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'sensor').map((k) => [k.level, k.host, k.deviceId]), [['bad', 'esx-b', ids['esx-b']]]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'sensor' && k.host === 'esx-b'));
    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-b']}`)).body;
    assert.deepEqual([d.host.sensors.tone, d.host.sensors.total, d.host.sensors.red, d.host.sensors.problems.length, d.host.sensorStaleMin], ['bad', 120, 1, 1, SENSOR_STALE_MIN]);
    assert.ok(d.checks.some((k) => k.level === 'bad' && k.text === 'vCenter 하드웨어 센서 위험 1개(전원 Power Supply 2 PS2 Status --- Power Supply AC lost).'));
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM host_sensors WHERE device_id = ?').get(srv).n, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers/${ids['esx-b']}`)).status, 404);
    // 요약 수 · 아침 요약 · 주간 리포트
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.sensorIssues, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/summary')).body.sensorIssues, 0);
    const krCorp = t.db.prepare('SELECT * FROM corporations WHERE id = ?').get(kr.id);
    const { dailyBriefing, buildDailyPayload } = await import('../src/notify/daily.js');
    const b = dailyBriefing(t.db, [krCorp]);
    assert.equal(b.compute.sensorIssues, 1);
    assert.match(buildDailyPayload('text', b, '2026-12-19').text, /vCenter 하드웨어 센서 경고 호스트 1/);
    const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
    const w = buildWeekly(t.db, [krCorp], weekStart(Date.now()));
    const lc = w.corporations[0].compute.lifecycle;
    assert.deepEqual([lc.sensorKnown, lc.sensorBad, lc.sensorIssues, w.totals.hostsSensorIssues], [2, 1, 1, 1]);
    assert.ok(w.corporations[0].highlights.some((h) => h.tone === 'bad' && /vCenter 하드웨어 센서가 노랑·빨강인 ESXi 호스트 1대\(빨강 1대\)/.test(h.text)));
    // 질문(#178) — '센서 위험 호스트'·종류(전원·팬)·수준·이름 조각·범위. '전원·메모리' 를 지표·장비 상태로 읽지 않는다
    const ask = async (tk, qq) => (await t.call(tk, 'POST', '/api/ask', { q: qq })).body;
    let a = await ask(tok.krview, '센서 위험 호스트');
    assert.deepEqual([a.topic, a.total, a.sensorLevel, a.sensorType, a.sensorKnown, a.unknown, a.text], ['sensors', 1, 'red', null, 2, [], '하드웨어 센서가 걸린 ESXi 호스트 1대를 찾았습니다.']);
    assert.deepEqual(a.rows.map((r) => [r.name, r.tone, r.red, r.yellow, r.items.map((x) => [x.state, x.kind]), r.corpCode]), [['esx-b', 'bad', 1, 0, [['red', '전원']], 'KR']]);
    a = await ask(tok.krview, '전원 센서 이상 ESXi 몇 대?');
    assert.deepEqual([a.topic, a.count, a.total, a.sensorType, a.unknown], ['sensors', true, 1, 'power', []]);
    assert.deepEqual([(await ask(tok.krview, '팬 센서 경고')).total, (await ask(tok.krview, '센서 경고 호스트')).total, (await ask(tok.krview, '메모리 센서')).total], [0, 0, 0]);
    assert.equal((await ask(tok.krview, '센서 이상 호스트 esx-a')).total, 0);
    assert.equal((await ask(tok.usadmin, '센서 위험 호스트')).total, 0);
  } finally { await t.close(); }
});
