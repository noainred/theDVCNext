// ESXi 호스트 점검표(#179) — 호스트 한 줄 × 신호 칸. 칸 판정은 각 모듈 판정 그대로(compute.js hostCells),
// 가장 나쁜 항목 이름이 칸 글자, 못 받은 칸은 null(정상으로 세지 않음), 나쁜 호스트 먼저, 범위 밖 법인은 보이지 않음.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { hostCells, HOST_CELLS } from '../src/compute/compute.js';

const MIN = 60000;
const base = { name: 'h', state: 'up', connection: 'connected', maintenance: false, hw: null, sec: null, boot: null, esxi: null, buildBehind: false, netOdd: null, nic: null, path: null, sensor: null };

test('칸 판정 — 장비 상태·연결·유지보수, 못 받은 칸은 null', () => {
  const c = hostCells(base, {});
  assert.deepEqual(Object.keys(c), HOST_CELLS.map(([k]) => k));
  assert.deepEqual([c.state.tone, c.state.text], ['ok', '정상']);
  for (const k of ['hw', 'sensor', 'nic', 'path', 'sec', 'boot', 'build', 'net']) assert.equal(c[k], null, k);
  assert.deepEqual([hostCells({ ...base, state: 'down' }).state.tone, hostCells({ ...base, state: 'down' }).state.text], ['bad', '장애']);
  assert.equal(hostCells({ ...base, state: 'stale' }).state.text, '보고 끊김');
  assert.deepEqual([hostCells({ ...base, connection: 'notResponding' }).state.tone, hostCells({ ...base, connection: 'notResponding' }).state.text], ['bad', '응답 없음']);
  assert.deepEqual([hostCells({ ...base, maintenance: true }).state.tone, hostCells({ ...base, maintenance: true }).state.text], ['info', '유지보수']);
  assert.equal(hostCells({ ...base, state: null }).state, null);
  assert.equal(hostCells({ ...base, state: 'unreported' }).state, null);
  assert.deepEqual([hostCells({ ...base, state: 'unknown' }).state.tone, hostCells({ ...base, state: 'unknown' }).state.text], ['info', '상태 모름']);
});

test('칸 글자는 가장 나쁜 항목 — 같은 칸에 참고가 먼저 와도 문제를 앞에, 나머지는 +N', () => {
  const nic = { tone: 'bad', stale: false, issues: [{ level: 'info', label: '업링크 하나뿐', text: 'vSwitch1: 하나뿐' }, { level: 'bad', label: '업링크 모두 끊김', text: 'vSwitch0: 모두 끊김' }] };
  const c = hostCells({ ...base, nic }, {}).nic;
  assert.deepEqual([c.tone, c.text, c.title], ['bad', '업링크 모두 끊김 +1', 'vSwitch0: 모두 끊김\nvSwitch1: 하나뿐']);
  const sensor = { tone: 'bad', stale: false, issues: [{ level: 'bad', label: '센서 위험', count: 2, text: 'a' }, { level: 'warn', label: '센서 경고', count: 1, text: 'b' }] };
  assert.equal(hostCells({ ...base, sensor }, {}).sensor.text, '센서 위험 2 +1');
  assert.deepEqual(hostCells({ ...base, path: { tone: 'ok', stale: false, issues: [] } }, {}).path, { tone: 'ok', text: '정상', title: null });
  assert.equal(hostCells({ ...base, path: { tone: 'stale', stale: true, issues: [] } }, {}).path.tone, 'stale');
  // 참고만 있는 칸은 참고(문제·주의로 세지 않음)
  assert.equal(hostCells({ ...base, path: { tone: 'info', stale: false, issues: [{ level: 'info', label: '경로 하나뿐', text: 'x' }] } }, {}).path.tone, 'info');
  // 보안 구성 — 막 켠 SSH(참고) 뒤에 NTP 없음(주의)이 와도 주의가 칸 글자
  const sec = { issues: [{ level: 'info', label: 'SSH 켜짐', text: 'SSH 켜짐 — 1시간 전 켬' }, { level: 'warn', label: 'NTP 서버 없음', text: 'NTP 서버 없음' }] };
  assert.deepEqual([hostCells({ ...base, sec }, {}).sec.tone, hostCells({ ...base, sec }, {}).sec.text], ['warn', 'NTP 서버 없음 +1']);
  assert.deepEqual(hostCells({ ...base, sec: { issues: [] } }, {}).sec.tone, 'ok');
});

test('재부팅·빌드·네트워크 구성·BMC 하드웨어 칸', () => {
  assert.deepEqual([hostCells({ ...base, boot: { rebootRequired: true } }, {}).boot.tone, hostCells({ ...base, boot: { rebootRequired: true } }, {}).boot.text], ['warn', '필요']);
  assert.equal(hostCells({ ...base, boot: { rebootRequired: false, recent: true, uptimeDays: 0 } }, {}).boot.tone, 'info');
  assert.equal(hostCells({ ...base, boot: { rebootRequired: false, recent: false, uptimeDays: 31 } }, {}).boot.text, '가동 31일');
  assert.equal(hostCells({ ...base, boot: { rebootRequired: false, recent: false, uptimeDays: null } }, {}).boot.text, '정상');
  assert.deepEqual([hostCells({ ...base, esxi: { version: '8.0.2', build: '1' }, buildBehind: true }, {}).build.tone, hostCells({ ...base, esxi: { version: '8.0.3', build: '2' } }, {}).build.text], ['warn', '8.0.3']);
  assert.equal(hostCells({ ...base, esxi: { version: null, build: null } }, {}).build, null);
  assert.deepEqual([hostCells({ ...base, netOdd: ['VLAN 다름', 'vMotion 없음'] }, { netDrift: {} }).net.tone, hostCells({ ...base, netOdd: ['VLAN 다름', 'vMotion 없음'] }, { netDrift: {} }).net.text], ['warn', 'VLAN 다름 +1']);
  assert.deepEqual(hostCells(base, { netDrift: { compared: 2 } }).net, { tone: 'ok', text: '같음', title: null });
  assert.equal(hostCells(base, { netDrift: null }).net, null);
  assert.deepEqual(hostCells({ ...base, hw: { tone: 'bad', issues: [{ label: '전원' }, { label: '팬' }] } }, {}).hw.text, '위험 · 전원·팬');
  assert.equal(hostCells({ ...base, hw: { tone: 'ok', issues: [] } }, {}).hw.text, '정상');
});

test('GET /api/compute/hosts — 나쁜 호스트 먼저, 칸 수, 범위 밖 법인은 안 보이고 corpId 로 남의 법인은 404', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const ids = {};
    for (const n of ['esx-a', 'esx-b']) ids[n] = await mk('esxi_host', n);
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const paths = (broken) => ({ luns: 4, shared: 4, single: 0, downLuns: 0, degradedLuns: broken ? 4 : 0, readAt: Date.now() - MIN,
      problems: broken ? Array.from({ length: 4 }, (_, k) => ({ id: `id${k}`, lunNo: k, transport: 'fc', total: 2, active: 1, standby: 0, dead: 1, disabled: 0, unknown: 0, downPaths: [`vmhba3:C0:T0:L${k}`] })) : [] });
    const st = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now() - MIN, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b'].map(host) }] },
        { name: 'esx-a', state: 'up', paths: paths(false) },
        { name: 'esx-b', state: 'up', paths: paths(true) },
      ] }) }).then((r) => r.status);
    assert.equal(st, 200);
    const d = (await t.call(tok.krview, 'GET', '/api/compute/hosts')).body;
    assert.deepEqual(d.columns.map((c) => c.key), HOST_CELLS.map(([k]) => k));
    assert.deepEqual(d.rows.map((r) => [r.name, r.vcenterId, r.cluster, r.deviceId, r.worst, r.issues, r.corpCode]),
      [['esx-b', vc, 'prod', ids['esx-b'], 'warn', 1, 'KR'], ['esx-a', vc, 'prod', ids['esx-a'], 'ok', 0, 'KR']]);
    const b = d.rows[0].cells;
    assert.deepEqual([b.path.tone, b.path.text, b.state.tone, b.hw, b.sensor], ['warn', '경로 이중화 끊김', 'ok', null, null]);
    assert.match(b.path.title, /^스토리지 경로/);
    assert.deepEqual(d.counts, { hosts: 2, bad: 0, warn: 1, byCell: { ...Object.fromEntries(HOST_CELLS.map(([k]) => [k, { bad: 0, warn: 0, known: 0 }])),
      state: { bad: 0, warn: 0, known: 2 }, path: { bad: 0, warn: 1, known: 2 } } });
    // 범위 — 다른 법인 관리자는 0대, corpId 로 남의 법인을 짚으면 404, 자기 법인은 그대로
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/hosts')).body.rows.length, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/hosts?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/hosts?corpId=${kr.id}`)).body.rows.length, 2);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/hosts?corpId=${us.id}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', '/api/compute/hosts')).body.rows.length, 2);
  } finally { await t.close(); }
});

// ── 하드웨어 점검표(#181) — serversView 값 그대로, 흡기 경계는 hwFacts(27·32), 보증·EOL 지남 = 주의·soonDays 안 = 참고
test('하드웨어 칸 — 부분 다섯·흡기 경계·BMC 기록·보증/EOL, 못 받은 칸 null', async () => {
  const { serverCells, HW_CELLS } = await import('../src/compute/hwMatrix.js');
  assert.deepEqual(HW_CELLS.map(([k]) => k), ['state', 'psu', 'temp', 'fan', 'disk', 'memory', 'inlet', 'logs', 'warranty', 'eol']);
  const s0 = { state: 'up', maint: null, hw: null, warrantyUntil: null, warrantyDays: null, eolDate: null, eolDays: null };
  const c0 = serverCells(s0, 90);
  assert.deepEqual(c0.state, { tone: 'ok', text: '정상', title: null });
  for (const k of ['psu', 'temp', 'fan', 'disk', 'memory', 'inlet', 'logs', 'warranty', 'eol']) assert.equal(c0[k], null, k);
  const hw = { parts: { psu: 'bad', temp: 'ok', fan: 'warn', disk: null, memory: 'ok' }, inletC: 27, logs7d: { critical: 0, warning: 2 } };
  const c = serverCells({ ...s0, hw, warrantyUntil: '2026-01-31', warrantyDays: -10, eolDate: '2027-02-01', eolDays: 45 }, 90);
  assert.deepEqual([c.psu.tone, c.psu.text, c.fan.tone, c.temp.tone, c.disk, c.memory.tone], ['bad', '위험', 'warn', 'ok', null, 'ok']);
  assert.deepEqual([c.inlet.tone, c.inlet.text], ['ok', '27°C']); // 27 은 권장 범위 안(넘어야 주의)
  assert.equal(serverCells({ ...s0, hw: { ...hw, inletC: 27.5 } }, 90).inlet.tone, 'warn');
  assert.equal(serverCells({ ...s0, hw: { ...hw, inletC: 32 } }, 90).inlet.tone, 'warn');
  assert.equal(serverCells({ ...s0, hw: { ...hw, inletC: 33 } }, 90).inlet.tone, 'bad');
  assert.equal(serverCells({ ...s0, hw: { ...hw, inletC: null } }, 90).inlet, null);
  assert.deepEqual([c.logs.tone, c.logs.text], ['warn', '경고 2']);
  assert.deepEqual(serverCells({ ...s0, hw: { ...hw, logs7d: { critical: 1, warning: 3 } } }, 90).logs.text, '위험 1');
  assert.deepEqual(serverCells({ ...s0, hw: { ...hw, logs7d: { critical: 0, warning: 0 } } }, 90).logs, { tone: 'ok', text: '없음', title: null });
  assert.deepEqual([c.warranty.tone, c.warranty.text, c.eol.tone, c.eol.text], ['warn', '10일 지남', 'info', '45일 남음']);
  assert.deepEqual(serverCells({ ...s0, eolDate: '2030-05-01', eolDays: 1200 }, 90).eol, { tone: 'ok', text: '2030-05', title: 'EOL 2030-05-01' });
  assert.deepEqual([serverCells({ ...s0, state: 'down' }, 90).state.tone, serverCells({ ...s0, maint: { days: 2 } }, 90).state.tone, serverCells({ ...s0, state: 'unreported' }, 90).state], ['bad', 'info', null]);
});

test('GET /api/compute/hardware — ESXi·서버 함께, 나쁜 것 먼저, 기준값 응답, 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, krDc1, tok } = s;
    const mk = async (type, name, extra = {}) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name, ...extra })).body.id;
    await mk('vcenter', 'kr-vc-01');
    const esx = await mk('esxi_host', 'esx-a');
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const db1 = await mk('server', 'db-01', { warrantyUntil: day(-20), eolDate: day(400) });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const st = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now() - MIN, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: [host('esx-a')] }] },
        { name: 'esx-a', state: 'up', hardware: { health: 'critical', components: [{ kind: 'psu', name: 'PSU1', health: 'critical' }, { kind: 'temp', name: 'Inlet Temp', health: 'ok', reading: 35 }] } },
        { name: 'db-01', state: 'up', hardware: { health: 'ok', model: 'R760', components: [{ kind: 'fan', name: 'Fan1', health: 'ok' }] } },
      ] }) }).then((r) => r.status);
    assert.equal(st, 200);
    const d = (await t.call(tok.krview, 'GET', '/api/compute/hardware')).body;
    assert.deepEqual([d.soonDays, d.inlet], [90, { recommendedMax: 27, allowedMax: 32 }]);
    assert.deepEqual(d.rows.map((r) => [r.name, r.deviceId, r.type, r.worst, r.issues, r.cluster]), [['esx-a', esx, 'esxi_host', 'bad', 2, 'prod'], ['db-01', db1, 'server', 'warn', 1, null]]);
    const a = d.rows[0].cells;
    assert.deepEqual([a.psu.text, a.inlet.tone, a.inlet.text, a.fan, a.warranty], ['위험', 'bad', '35°C', null, null]);
    const b = d.rows[1].cells;
    assert.deepEqual([b.fan.tone, b.warranty.tone, b.eol.tone, d.rows[1].model], ['ok', 'warn', 'ok', 'R760']);
    assert.match(b.warranty.text, /^2[01]일 지남$/); // 날짜(UTC 하루) 경계에 따라 20·21
    assert.deepEqual([d.counts.servers, d.counts.bad, d.counts.warn, d.counts.byCell.psu, d.counts.byCell.warranty], [2, 1, 1, { bad: 1, warn: 0, known: 1 }, { bad: 0, warn: 1, known: 1 }]);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/hardware')).body.rows.length, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/hardware?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/hardware?corpId=${us.id}`)).status, 404);
  } finally { await t.close(); }
});
