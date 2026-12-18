import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer, seed } from './_helpers.js';
import { sanitizeReport } from '../src/edge/agentApi.js';
import { deviceHealth } from '../src/edge/health.js';
import { numOrNull } from '../src/numOrNull.js';
import { runOnce, parseAddress } from '../../edge/agent.js';

let t; let s; let krAgent; let usAgent;
before(async () => {
  t = await startServer(); s = await seed(t);
  for (const [dc, name, type, addr] of [[s.krDc1, 'kr-vc-01', 'vcenter', ''], [s.krDc1, 'kr-srv-01', 'server', ''], [s.krDc2, 'kr-srv-02', 'server', '']]) {
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: dc.id, type, name, mgmtAddress: addr });
  }
  await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-srv-01' });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '감시', type: 'monitoring', rules: { pollIntervalSec: 60, thresholds: { cpu: 80 } } });
});
after(async () => { await t.close(); });

const agentCall = async (token, method, url, body) => {
  const res = await fetch(t.base + url, {
    method, headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};

test('numOrNull — 빈 값은 0 이 아니라 null', () => {
  assert.equal(numOrNull(''), null);
  assert.equal(numOrNull(null), null);
  assert.equal(numOrNull('  '), null);
  assert.equal(numOrNull(true), null);
  assert.equal(numOrNull('42.5'), 42.5);
  assert.equal(numOrNull(0), 0);
});

test('엣지 토큰 발급은 중앙 관리자만 · 토큰은 발급 때 한 번만 보인다', async () => {
  assert.equal((await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'kr-edge' })).status, 403);
  const r = await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'kr-edge' });
  assert.equal(r.status, 201);
  assert.match(r.body.token, /^dvce_/);
  krAgent = r.body.token;
  usAgent = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents`, { name: 'us-edge' })).body.token;
  const list = (await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/agents`)).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].token, undefined);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/agents`)).status, 404);
});

test('엣지 설정은 자기 법인 장비만 · 사용자 세션 토큰으로는 엣지 API 불가', async () => {
  const cfg = await agentCall(krAgent, 'GET', '/api/agent/v1/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.corp.code, 'KR');
  assert.deepEqual(cfg.body.devices.map((d) => d.name).sort(), ['kr-srv-01', 'kr-srv-02', 'kr-vc-01']);
  assert.equal(cfg.body.monitoring.pollIntervalSec, 60);
  assert.equal((await agentCall(s.tok.kradmin, 'GET', '/api/agent/v1/config')).status, 401);
  assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/agent/v1/config')).status, 401);
  // 엣지 토큰으로 사용자 API 불가
  assert.equal((await fetch(`${t.base}/api/overview`, { headers: { authorization: `Bearer ${krAgent}` } })).status, 401);
});

test('보고 정제 — 모르는 이름·형식 오류는 버리고, 빈 지표는 null, 범위 밖도 null, 미래 시각은 수신 시각으로', () => {
  const now = 1_800_000_000_000;
  const r = sanitizeReport({
    collectedAt: now + 3600_000,
    devices: [
      { name: 'a', state: 'up', cpu: '', memory: '55', disk: 140 },
      { name: 'b', state: 'weird' },
      { name: 'zzz', state: 'up' },
      'junk', null, { name: 5 },
    ],
  }, new Set(['a', 'b']), now);
  assert.equal(r.observedAt, now);
  assert.deepEqual(r.items.get('a'), { state: 'up', cpu: null, memory: 55, disk: null, detail: '', hardware: null, perf: null, tls: null, inventory: null, storage: null, network: null, logs: null, datastores: null, clusters: null, alarms: null, appliance: null, dvPortgroups: null, nics: null, paths: null, sensors: null, vcMaintenance: null });
  assert.equal(r.items.get('b').state, 'unknown');
  assert.equal(r.unknownNames, 1);
  assert.equal(r.invalid, 3);
  assert.throws(() => sanitizeReport({ devices: 'x' }, new Set(), now));
});

test('다른 법인 엣지는 이 법인 장비 상태를 올릴 수 없다', async () => {
  const r = await agentCall(usAgent, 'POST', '/api/agent/v1/report', { devices: [{ name: 'kr-srv-01', state: 'down' }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, 0);
  assert.equal(r.body.unknownNames, 1);
});

test('보고가 장비 목록·글로벌 현황에 반영되고 임계치 초과를 센다', async () => {
  const r = await agentCall(krAgent, 'POST', '/api/agent/v1/report', {
    collectedAt: Date.now(),
    devices: [{ name: 'kr-vc-01', state: 'up', cpu: 92 }, { name: 'kr-srv-01', state: 'down', detail: 'TCP 443 ECONNREFUSED' }],
  });
  assert.equal(r.body.accepted, 2);
  const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
  const by = Object.fromEntries(list.map((d) => [d.name, d]));
  assert.equal(by['kr-vc-01'].health.state, 'up');
  assert.deepEqual(by['kr-vc-01'].health.breaches, [{ metric: 'cpu', value: 92, threshold: 80 }]);
  assert.equal(by['kr-srv-01'].health.state, 'down');
  assert.equal(by['kr-srv-02'].health.state, 'unreported');
  const ov = (await t.call(s.tok.cview, 'GET', '/api/overview')).body;
  const kr = ov.corporations.find((c) => c.code === 'KR');
  assert.deepEqual(kr.health, { up: 1, down: 1, unknown: 0, stale: 0, unreported: 1, breaching: 1 });
  assert.deepEqual([kr.agents.total, kr.agents.online], [1, 1]);
  assert.equal(ov.totals.down, 1);
  // 장비 상세
  const detail = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${by['kr-srv-01'].id}`)).body;
  assert.equal(detail.live.detail, 'TCP 443 ECONNREFUSED');
  assert.equal(detail.status, 'active'); // 운영 상태(status)를 엣지 상태가 덮어쓰지 않는다
  assert.equal(detail.datacenter.code, 'ICN1');
  assert.ok(detail.history.length >= 1);
});

test('오래된 보고는 stale — 정상에도 장애에도 넣지 않는다', () => {
  const now = Date.now();
  const mon = { pollIntervalSec: 60, thresholds: { cpu: 80 } };
  assert.equal(deviceHealth({ state: 'down', cpu: 99, observedAt: now - 181_000 }, mon, now).state, 'stale');
  assert.deepEqual(deviceHealth({ state: 'up', cpu: 99, observedAt: now - 181_000 }, mon, now).breaches, []);
  assert.equal(deviceHealth({ state: 'up', cpu: null, observedAt: now }, mon, now).breaches.length, 0);
});

test('폐기한 토큰은 바로 401', async () => {
  const list = (await t.call(s.tok.admin, 'GET', `/api/corps/${s.us.id}/agents`)).body;
  assert.equal((await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents/${list[0].id}/revoke`)).status, 200);
  assert.equal((await agentCall(usAgent, 'GET', '/api/agent/v1/config')).status, 401);
});

test('엣지 에이전트 1회 실행 — 열린 포트는 up, 닫힌 포트는 down, 주소 없음은 unknown', async () => {
  const srv = net.createServer((sock) => sock.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const open = srv.address().port;
  const closedSrv = net.createServer();
  await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
  const closed = closedSrv.address().port;
  await new Promise((r) => closedSrv.close(r));
  const list = (await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
  const id = (n) => list.find((d) => d.name === n).id;
  await t.call(s.tok.kradmin, 'PATCH', `/api/corps/${s.kr.id}/devices/${id('kr-vc-01')}`, { mgmtAddress: `127.0.0.1:${open}` });
  await t.call(s.tok.kradmin, 'PATCH', `/api/corps/${s.kr.id}/devices/${id('kr-srv-01')}`, { mgmtAddress: `127.0.0.1:${closed}` });
  const log = console.log; console.log = () => {};
  try {
    const { summary } = await runOnce({ CENTRAL_URL: t.base, AGENT_TOKEN: krAgent, PROBE_TIMEOUT_MS: '1500' });
    assert.deepEqual([summary.up, summary.down, summary.unknown], [1, 1, 1]);
  } finally { console.log = log; srv.close(); }
  assert.deepEqual(parseAddress('[fe80::1]:8443'), { host: 'fe80::1', port: 8443 });
  assert.deepEqual(parseAddress('https://vc.example.com/ui'), { host: 'vc.example.com', port: 443 });
  assert.equal(parseAddress(''), null);
});
