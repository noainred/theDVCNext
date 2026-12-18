// 엣지 스위치 수집기 — 가짜 Arista eAPI · Cisco NX-API 로 포트 분류·오류 증가분·환경·인증 실패·중앙 반영을 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, seed } from './_helpers.js';
import { collectSwitch, portClass, errorDeltas, summarizeSwitch, isPhysical } from '../../edge/network.js';
import { runOnce, _resetNetCounters } from '../../edge/agent.js';
import { sanitizeNetwork } from '../src/network/network.js';
import { diffConditions, falseKinds } from '../src/edge/events.js';
import { normalizeRules } from '../src/policy/engine.js';

const BASIC = `Basic ${Buffer.from('mon:pw').toString('base64')}`;
const readBody = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => r(JSON.parse(s))); });

function fakeArista({ errs = 5, fail = [] } = {}) {
  const stats = { auth: 0, cmds: [] };
  const state = { errs };
  const R = {
    'show version': { modelName: 'DCS-7050SX3-48YC8', serialNumber: 'JPE123', version: '4.30.2F', memTotal: 8000000, memFree: 2000000 },
    'show interfaces status': { interfaceStatuses: {
      Ethernet1: { linkStatus: 'connected' }, Ethernet2: { linkStatus: 'notconnect' }, Ethernet3: { linkStatus: 'disabled' },
      Ethernet4: { linkStatus: 'errdisabled' }, 'Port-Channel1': { linkStatus: 'connected' }, Management1: { linkStatus: 'connected' },
    } },
    'show system environment cooling': { systemStatus: 'coolingOk' },
    'show system environment power': { powerSupplies: { 1: { state: 'ok' }, 2: { state: 'powerLoss' } } },
    'show system environment temperature': { systemStatus: 'temperatureOk' },
  };
  const srv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== BASIC) { stats.auth += 1; res.writeHead(401); return res.end(); }
    if (req.url !== '/command-api' || req.method !== 'POST') { res.writeHead(404); return res.end(); }
    const b = await readBody(req);
    const cmd = b.params.cmds[0]; stats.cmds.push(cmd);
    const send = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: b.id, ...o })); };
    if (fail.includes(cmd)) return send({ error: { code: 1002, message: 'invalid command' } });
    if (cmd === 'show interfaces counters errors') return send({ result: [{ interfaceErrorCounters: { Ethernet1: { inErrors: state.errs, outErrors: 1 }, Ethernet2: { inErrors: 0, outErrors: 0 } } }] });
    return R[cmd] ? send({ result: [R[cmd]] }) : send({ error: { code: 1002, message: 'x' } });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, stats, state, url: `http://127.0.0.1:${srv.address().port}` })));
}

function fakeNxos() {
  const srv = http.createServer(async (req, res) => {
    if (req.headers.authorization !== BASIC) { res.writeHead(401); return res.end(); }
    if (req.url !== '/ins' || req.headers['content-type'] !== 'application/json-rpc') { res.writeHead(404); return res.end(); }
    const [b] = await readBody(req);
    const R = {
      'show version': { chassis_id: 'Nexus9000 C93180YC-FX Chassis', proc_board_id: 'FDO123', nxos_ver_str: '10.3(4a)' },
      'show system resources': { cpu_state_idle: '87.5', memory_usage_total: 24000000, memory_usage_used: 6000000 },
      // 한 줄이면 ROW 가 배열이 아니라 객체로 온다 — 두 모양을 다 섞어 본다.
      'show interface brief': { TABLE_interface: { ROW_interface: [
        { interface: 'mgmt0', state: 'up' }, { interface: 'Ethernet1/1', state: 'up' }, { interface: 'Ethernet1/2', state: 'down', state_rsn_desc: 'Link not connected' },
        { interface: 'Ethernet1/3', state: 'down', state_rsn_desc: 'Administratively down' }, { interface: 'Ethernet1/4', state: 'down', state_rsn_desc: 'errDisabled' },
        { interface: 'Vlan10', state: 'up' },
      ] } },
      'show interface counters errors': { TABLE_interface: { ROW_interface: { interface: 'Ethernet1/1', eth_rcv_err: '3', eth_xmit_err: 0, eth_fcs_err: 2 } } },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(R[b.params.cmd] ? { jsonrpc: '2.0', id: 1, result: { body: R[b.params.cmd] } } : { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } }));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('포트 분류 — 연결·끊김·관리자 끔·err-disabled, 논리 인터페이스 제외', () => {
  assert.equal(portClass('arista', { linkStatus: 'errdisabled' }), 'errDisabled');
  assert.equal(portClass('arista', { linkStatus: 'notconnect' }), 'down');
  assert.equal(portClass('arista', {}), null);
  assert.equal(portClass('cisco', { state: 'down', state_rsn_desc: 'Administratively down' }), 'adminDown');
  assert.equal(portClass('cisco', { state: 'down', state_rsn_desc: 'err-disabled' }), 'errDisabled');
  assert.equal(isPhysical('Port-Channel1'), false);
  assert.equal(isPhysical('Ethernet1/1'), true);
});

test('오류 증가분 — 첫 회·카운터 감소(재부팅)·못 읽음은 null', () => {
  assert.deepEqual(errorDeltas(undefined, { a: 5 }), { a: null });
  assert.deepEqual(errorDeltas({ a: 5, b: 9 }, { a: 8, b: 2, c: 1 }), { a: 3, b: null, c: null });
  assert.deepEqual(errorDeltas({ a: 5 }, { a: null }), { a: null });
});

test('요약 — 못 읽은 값은 null(0 아님)', () => {
  const s = summarizeSwitch('cisco', { version: null, resources: { cpu_state_idle: '' }, status: null, errors: null });
  assert.equal(s.cpu, null); assert.equal(s.memory, null); assert.equal(s.ports, null); assert.equal(s.health, null);
});

test('Arista — 버전·메모리·포트·환경, 명령 하나 실패는 partial', async () => {
  const a = await fakeArista({ fail: ['show system environment temperature'] });
  try {
    const s = await collectSwitch({ kind: 'arista', url: a.url, username: 'mon', password: 'pw' });
    assert.equal(s.model, 'DCS-7050SX3-48YC8'); assert.equal(s.version, '4.30.2F'); assert.equal(s.memory, 75); assert.equal(s.cpu, null);
    assert.deepEqual(s.ports, { up: 2, down: 1, adminDown: 1, errDisabled: 1 }); // Management1 포함, Port-Channel 제외
    assert.deepEqual(s.errDisabled, ['Ethernet4']);
    assert.equal(s.counters.Ethernet1, 6);
    assert.equal(s.health, 'warning'); // PSU 2 powerLoss
    assert.deepEqual(s.partial, ['temperature']);
    await assert.rejects(collectSwitch({ kind: 'arista', url: a.url, username: 'mon', password: 'no' }), (e) => e.authFailed === true);
  } finally { a.srv.close(); }
});

test('NX-OS — json-rpc, CPU = 100 - idle, ROW 가 객체 하나여도 읽는다', async () => {
  const n = await fakeNxos();
  try {
    const s = await collectSwitch({ kind: 'nxos', url: n.url, username: 'mon', password: 'pw' });
    assert.equal(s.model, 'Nexus9000 C93180YC-FX Chassis'); assert.equal(s.serial, 'FDO123'); assert.equal(s.version, '10.3(4a)');
    assert.equal(s.cpu, 12.5); assert.equal(s.memory, 25);
    assert.deepEqual(s.ports, { up: 2, down: 1, adminDown: 1, errDisabled: 1 });
    assert.equal(s.counters['Ethernet1/1'], 5);
    assert.equal(s.health, null); // NX-OS 는 환경을 읽지 않는다 — 모름
  } finally { n.srv.close(); }
});

test('중앙 정제 — 아는 필드만, 음수 null, 목록 상한', () => {
  const s = sanitizeNetwork({ ports: { up: '3', down: -1 }, errDisabled: ['Et1', 5, ''], errorsDelta: -2, topErrors: [{ name: 'Et1', delta: 4 }, { name: '', delta: 1 }, { name: 'Et2', delta: -1 }], x: 1 });
  assert.deepEqual(s, { ports: { up: 3, down: null, adminDown: null, errDisabled: null }, errDisabled: ['Et1'], errorsDelta: null, topErrors: [{ name: 'Et1', delta: 4 }] });
  assert.equal(sanitizeNetwork('x'), null);
});

test('엣지 → 중앙: 포트·오류 증가분이 법인 현황·장비 상세에 보이고, 두 번째 주기부터 오류 증가분이 생긴다', async () => {
  _resetNetCounters();
  const t = await startServer(); const s = await seed(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'net-'));
  const a = await fakeArista();
  const n = await fakeNxos();
  try {
    for (const name of ['kr-leaf-01', 'kr-nx-01']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'network', name });
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const file = path.join(dir, 'net.json');
    fs.writeFileSync(file, JSON.stringify([
      { device: 'kr-leaf-01', kind: 'arista', url: a.url, username: 'mon', password: 'pw' },
      { device: 'kr-nx-01', kind: 'nxos', url: n.url, username: 'mon', password: 'pw' },
    ]));
    const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, NETWORK_FILE: file, PROBE_TIMEOUT_MS: '300', TLS_CHECK: '0' };
    await runOnce(env);
    let net = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/network`)).body;
    assert.equal(net.total.switches, 2); assert.equal(net.total.errDisabled, 2); assert.equal(net.total.up, 4);
    assert.equal(net.items.find((x) => x.name === 'kr-leaf-01').errorsDelta, null); // 첫 회는 모름
    a.state.errs = 12;
    await runOnce(env);
    net = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/network`)).body;
    const leaf = net.items.find((x) => x.name === 'kr-leaf-01');
    assert.equal(leaf.errorsDelta, 7); assert.deepEqual(leaf.topErrors, [{ name: 'Ethernet1', delta: 7 }]);
    assert.equal(net.items[0].name, 'kr-leaf-01'); // 오류 증가 많은 순(err-disabled 같을 때)
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const nx = list.find((d) => d.name === 'kr-nx-01');
    assert.equal(nx.live.cpu, 12.5);
    const det = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${nx.id}`)).body;
    assert.deepEqual(det.network.errDisabled, ['Ethernet1/4']);
    assert.equal(det.config.values.netVersion, '10.3(4a)');
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/network`)).status, 404);
  } finally {
    a.srv.close(); n.srv.close(); await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('포트 이벤트 판정 — err-disabled 는 0 이면 닫힘·모르면 그대로, 오류 증가는 임계치가 있을 때만', () => {
  const rep = (ports, errorsDelta) => ({ state: 'up', network: ports === undefined ? null : { ports, errDisabled: ['Et4'], errorsDelta, topErrors: [{ name: 'Et1', delta: errorsDelta }] } });
  let d = diffConditions(rep({ errDisabled: 2 }, 50), {}, new Set());
  assert.deepEqual(d.open.map((o) => o.kind), ['port']); // portErrors 없으면 오류 증가로는 열지 않는다
  assert.equal(d.open[0].value, 2); assert.match(d.open[0].detail, /Et4/);
  d = diffConditions(rep({ errDisabled: 2 }, 50), { portErrors: 10 }, new Set());
  assert.deepEqual(d.open.map((o) => o.kind).sort(), ['port', 'port_errors']);
  assert.match(d.open.find((o) => o.kind === 'port_errors').detail, /Et1 \+50/);
  d = diffConditions(rep({ errDisabled: 0 }, 3), { portErrors: 10 }, new Set(['port', 'port_errors']));
  assert.deepEqual(d.close.sort(), ['port', 'port_errors']);
  d = diffConditions(rep(undefined), { portErrors: 10 }, new Set(['port', 'port_errors'])); // 스위치 정보 없음 → 그대로
  assert.deepEqual(d.close, []);
  d = diffConditions(rep({ errDisabled: null }, null), { portErrors: 10 }, new Set(['port', 'port_errors']));
  assert.deepEqual(d.close, []);
  d = diffConditions(rep({ errDisabled: 1 }, null), {}, new Set(['port_errors'])); // 임계치를 지우면 닫힘
  assert.deepEqual(d.close, ['port_errors']);
  assert.ok(!falseKinds(rep({ errDisabled: null }, null), { portErrors: 10 }).includes('port'));
  assert.ok(!falseKinds(rep({ errDisabled: null }, null), { portErrors: 10 }).includes('port_errors'));
  assert.ok(falseKinds(rep({ errDisabled: 0 }, 1), { portErrors: 10 }).includes('port_errors'));
});

test('감시 정책 portErrors 검증 — 1 이상 정수', () => {
  assert.equal(normalizeRules('monitoring', { thresholds: { portErrors: 100 } }).rules.thresholds.portErrors, 100);
  assert.match(normalizeRules('monitoring', { thresholds: { portErrors: 0 } }).error, /portErrors/);
  assert.match(normalizeRules('monitoring', { thresholds: { portErrors: 1.5 } }).error, /portErrors/);
});

test('엣지 → 중앙: err-disabled 와 오류 증가가 이벤트로 열리고 고쳐지면 닫힌다', async () => {
  _resetNetCounters();
  const t = await startServer(); const s = await seed(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netev-'));
  const a = await fakeArista({ errs: 0 });
  try {
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'network', name: 'kr-leaf-01' });
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/policies', { name: '포트', type: 'monitoring', rules: { thresholds: { portErrors: 100 } } })).status, 201);
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const file = path.join(dir, 'net.json');
    fs.writeFileSync(file, JSON.stringify([{ device: 'kr-leaf-01', kind: 'arista', url: a.url, username: 'mon', password: 'pw' }]));
    const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, NETWORK_FILE: file, PROBE_TIMEOUT_MS: '300', TLS_CHECK: '0' };
    await runOnce(env);
    a.state.errs = 500;
    await runOnce(env);
    const kinds = async () => (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body;
    let ev = await kinds();
    const list = Array.isArray(ev) ? ev : ev.items;
    const pe = list.find((e) => e.kind === 'port_errors');
    assert.ok(list.some((e) => e.kind === 'port'));
    assert.equal(pe.value, 500); assert.equal(pe.threshold, 100); assert.match(pe.detail, /Ethernet1 \+500/);
    await runOnce(env); // 더 늘지 않음 → 증가분 0 → 닫힘
    ev = await kinds();
    assert.ok(!(Array.isArray(ev) ? ev : ev.items).some((e) => e.kind === 'port_errors'));
  } finally {
    a.srv.close(); await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
