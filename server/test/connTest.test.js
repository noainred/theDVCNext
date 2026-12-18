// 수집 연결 시험 — 요청 권한(관리자·운영자만, 범위 밖 404) · 중복 요청 409 · 엣지가 가져가 실행 → 결과 정제 저장 ·
// 다른 법인 엣지는 못 가져감 · 10분 지나면 expired · 엣지 쪽 단계별 시험과 원인 분류.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { serveConnTests } from '../../edge/agent.js';
import { runConnTest, classify } from '../../edge/conntest.js';
import { sanitizeResult } from '../src/conntest/conntest.js';

test('연결 시험 요청·실행·결과', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-ct', mgmtAddress: '10.0.0.5' })).body;
    const url = `/api/corps/${s.kr.id}/devices/${dev.id}/conn-tests`;
    assert.equal((await t.call(s.tok.krview, 'POST', url)).status, 403);
    assert.equal((await t.call(s.tok.cview, 'POST', url)).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'POST', url)).status, 404);
    const req1 = await t.call(s.tok.krop, 'POST', url);
    assert.equal(req1.status, 201);
    assert.equal(req1.body.state, 'pending');
    assert.equal((await t.call(s.tok.kradmin, 'POST', url)).status, 409);

    const kr = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'kr-e' })).body;
    const us = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents`, { name: 'us-e' })).body;
    // 다른 법인 엣지는 가져가지 못한다
    let seen = null;
    assert.equal(await serveConnTests({ CENTRAL_URL: t.base, AGENT_TOKEN: us.token }, { run: async (d) => { seen = d; return { steps: [] }; } }), 0);
    assert.equal(seen, null);
    // 그 법인 엣지가 실행 — 엣지가 보낸 결과는 정제된다
    const n = await serveConnTests({ CENTRAL_URL: t.base, AGENT_TOKEN: kr.token }, {
      run: async (d) => {
        seen = d;
        return { steps: [{ step: 'tcp', status: 'fail', detail: 'TCP 443 ECONNREFUSED', ms: 3, cause: 'refused', password: 'x' }, { step: 'evil', status: 'ok' }], cause: 'refused' };
      },
    });
    assert.equal(n, 1);
    assert.deepEqual(seen, { name: 'kr-ct', type: 'server', mgmtAddress: '10.0.0.5' });
    const list = (await t.call(s.tok.krview, 'GET', url)).body;
    assert.equal(list[0].state, 'done');
    assert.equal(list[0].cause, 'refused');
    assert.equal(list[0].agent, 'kr-e');
    assert.deepEqual(list[0].steps, [{ step: 'tcp', status: 'fail', detail: 'TCP 443 ECONNREFUSED', ms: 3, cause: 'refused' }]);
    assert.equal((await t.call(s.tok.usadmin, 'GET', url)).status, 404);
    // 끝난 요청에 다시 보내면 409, 다른 법인 요청이면 404
    const post = (tok, id) => fetch(`${t.base}/api/agent/v1/conn-tests/${id}`, { method: 'POST', headers: { authorization: `Agent ${tok}`, 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
    assert.equal(await post(kr.token, list[0].id), 409);
    assert.equal((await t.call(s.tok.kradmin, 'POST', url)).status, 201);
    const openId = (await t.call(s.tok.krview, 'GET', url)).body[0].id;
    assert.equal(await post(us.token, openId), 404);
    // 10분 넘게 결과가 없으면 expired — 새로 요청할 수 있다
    t.db.prepare('UPDATE conn_tests SET requested_at = requested_at - 11 * 60000 WHERE id = ?').run(openId);
    assert.equal((await t.call(s.tok.krview, 'GET', url)).body[0].state, 'expired');
    assert.equal((await t.call(s.tok.kradmin, 'POST', url)).status, 201);
    assert.ok(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'device.conn_test'").get().n >= 3);
  } finally { await t.close(); }
});

test('엣지 단계별 시험과 원인 분류', async () => {
  const env = {};
  const base = { lookup: async () => ({ address: '10.1.1.1' }), probeTcp: async () => ({ state: 'up', detail: 'TCP 443 연결 2ms' }),
    probeTls: async () => ({ protocol: 'TLSv1.3', trusted: false, authError: 'SELF_SIGNED', notAfter: Date.now() + 30 * 86400000, handshakeMs: 5 }), findCred: () => null };
  let r = await runConnTest({ name: 'x', mgmtAddress: '' }, { env, deps: base });
  assert.equal(r.cause, 'config');
  r = await runConnTest({ name: 'x', mgmtAddress: 'vc.example.local' }, { env, deps: { ...base, lookup: async () => { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; } } });
  assert.deepEqual([r.steps.at(-1).step, r.cause], ['dns', 'dns']);
  r = await runConnTest({ name: 'x', mgmtAddress: '10.0.0.1' }, { env, deps: { ...base, probeTcp: async () => ({ state: 'down', detail: 'TCP 443 응답 없음(5000ms)' }) } });
  assert.deepEqual([r.steps.map((x) => x.step), r.cause], [['address', 'dns', 'tcp'], 'timeout']);
  r = await runConnTest({ name: 'x', mgmtAddress: '10.0.0.1' }, { env, deps: base });
  assert.equal(r.cause, '');
  assert.equal(r.steps.find((x) => x.step === 'tls').status, 'warn');
  assert.equal(r.steps.at(-1).status, 'skip');
  const authErr = Object.assign(new Error('인증 실패(HTTP 401)'), { authFailed: true });
  r = await runConnTest({ name: 'x', mgmtAddress: '10.0.0.1' }, { env, deps: { ...base, findCred: () => ({ label: 'BMC(Redfish)', conf: { url: 'https://10.0.0.9' }, run: async () => { throw authErr; }, ok: () => '' }) } });
  assert.deepEqual([r.steps.at(-1).step, r.cause], ['login', 'auth']);
  assert.match(r.steps[0].detail, /10\.0\.0\.9/); // 자격증명 파일의 주소로 시험
  r = await runConnTest({ name: 'x', mgmtAddress: '10.0.0.1' }, { env, deps: { ...base, findCred: () => ({ label: 'vCenter', conf: {}, run: async () => ({ hostCount: 3, vms: 40 }), ok: (x) => `호스트 ${x.hostCount}대` }) } });
  assert.equal(r.steps.at(-1).status, 'ok');

  assert.equal(classify({ status: 403, message: 'HTTP 403' }), 'permission');
  assert.equal(classify({ code: 'ECONNREFUSED' }), 'refused');
  assert.equal(classify({ code: 'EHOSTUNREACH' }), 'network');
  assert.equal(classify({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: 'unable to verify the first certificate' }), 'tls');
  assert.equal(classify({ name: 'TimeoutError' }), 'timeout');
  assert.deepEqual(sanitizeResult({ steps: 'x', cause: 'evil' }), { steps: [], cause: '' });
});
