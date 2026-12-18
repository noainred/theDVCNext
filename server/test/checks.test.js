// 서비스 점검(HTTP) — 판정·입력 검증·엣지 실행기(가짜 HTTP 서버)·권한·보고 반영·이벤트 열고 닫기·가용성.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seed } from './_helpers.js';
import { runCheck, runChecks, MAX_BODY } from '../../edge/httpcheck.js';
import { runOnce } from '../../edge/agent.js';
import { matchExpect, judge, validateCheck, sanitizeCheckResults } from '../src/checks/checks.js';
import { diffConditions, falseKinds } from '../src/edge/events.js';

function fakeSite() {
  const state = { code: 200, body: 'status: OK', delayMs: 0 };
  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/elsewhere' }); return res.end(); }
    if (req.url === '/big') { res.writeHead(200); res.write('x'.repeat(MAX_BODY + 10)); return res.end('NEEDLE'); }
    setTimeout(() => { res.writeHead(state.code, { 'content-type': 'text/plain' }); res.end(state.body); }, state.delayMs);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, state, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('판정 — 기대 코드 범위·키워드·오류', () => {
  assert.equal(matchExpect('200-399', 302), true);
  assert.equal(matchExpect('200', 204), false);
  assert.equal(matchExpect('200,404', 404), true);
  assert.equal(matchExpect('200-299', null), false);
  const c = { expect_status: '200-299', keyword: 'OK' };
  assert.deepEqual(judge(c, { status: 200, error: '', keywordFound: true }), { ok: true, reason: '' });
  assert.equal(judge(c, { status: 200, error: '', keywordFound: false }).reason, "키워드 'OK' 없음");
  assert.equal(judge(c, { status: 200, error: '', keywordFound: null }).ok, false); // 확인 못 한 키워드는 성공이 아니다
  assert.equal(judge(c, { status: 503, error: '', keywordFound: true }).reason, '응답 코드 503(기대 200-299)');
  assert.equal(judge(c, { status: null, error: '연결 거부 (ECONNREFUSED)', keywordFound: null }).reason, '연결 거부 (ECONNREFUSED)');
});

test('입력 검증 — 계정 포함 주소·형식·범위', () => {
  assert.throws(() => validateCheck({ name: 'a', url: 'https://u:p@x.local/' }), /계정·비밀번호/);
  assert.throws(() => validateCheck({ name: 'a', url: 'ftp://x.local/' }), /http/);
  assert.throws(() => validateCheck({ name: 'a', url: 'x' }), /형식/);
  assert.throws(() => validateCheck({ name: 'a', url: 'http://x/', expectStatus: '2xx' }), /expectStatus/);
  assert.throws(() => validateCheck({ name: 'a', url: 'http://x/', expectStatus: '700' }), /expectStatus/);
  assert.throws(() => validateCheck({ name: 'a', url: 'http://x/', timeoutMs: '5000' }), /timeoutMs/);
  assert.throws(() => validateCheck({ name: 'a', url: 'http://x/', tlsVerify: 'no' }), /tlsVerify/);
  const v = validateCheck({ name: ' 웹 ', url: 'http://x.local/health', expectStatus: '200, 301', junk: 1 });
  assert.deepEqual(v, { name: '웹', url: 'http://x.local/health', expect: '200,301', keyword: '', timeoutMs: 10000, tlsVerify: 1, enabled: 1 });
});

test('엣지 실행기 — 코드·키워드·리디렉션 안 따라감·256KB 상한·시간 초과·연결 거부', async () => {
  const s = await fakeSite();
  try {
    let r = await runCheck({ id: 1, url: `${s.url}/`, keyword: 'OK', timeoutMs: 2000 });
    assert.equal(r.status, 200); assert.equal(r.keywordFound, true); assert.equal(r.error, ''); assert.ok(r.ms >= 0);
    r = await runCheck({ id: 1, url: `${s.url}/`, keyword: 'NOPE', timeoutMs: 2000 });
    assert.equal(r.keywordFound, false);
    r = await runCheck({ id: 2, url: `${s.url}/redirect`, keyword: '', timeoutMs: 2000 });
    assert.equal(r.status, 302); assert.equal(r.keywordFound, null);
    r = await runCheck({ id: 3, url: `${s.url}/big`, keyword: 'NEEDLE', timeoutMs: 2000 });
    assert.equal(r.keywordFound, false); // 앞 256KB 만 본다
    s.state.delayMs = 1500;
    r = await runCheck({ id: 4, url: `${s.url}/`, keyword: '', timeoutMs: 1000 });
    assert.equal(r.status, null); assert.match(r.error, /시간 초과/);
    s.state.delayMs = 0;
    const port = s.srv.address().port;
    await new Promise((ok) => s.srv.close(ok));
    r = await runCheck({ id: 5, url: `http://127.0.0.1:${port}/`, keyword: '', timeoutMs: 2000 });
    assert.match(r.error, /연결 거부/);
    const all = await runChecks([{ id: 6, url: 'gopher://x', timeoutMs: 1000 }, { id: 7, url: '::', timeoutMs: 1000 }]);
    assert.deepEqual(all.map((x) => x.id), [6, 7]); assert.ok(all.every((x) => x.error));
  } finally { s.srv.close(); }
});

test('이벤트 판정 — 실패면 열고, 모두 성공·점검 없음이면 닫고, 결과가 없으면 그대로', () => {
  const fail = { checks: { total: 2, failing: [{ name: '웹', reason: '응답 코드 503(기대 200-399)' }] } };
  assert.deepEqual(diffConditions(fail, {}, new Set()).open, [{ kind: 'check', value: 1, threshold: null, detail: '웹: 응답 코드 503(기대 200-399)' }]);
  assert.deepEqual(diffConditions(fail, {}, new Set(['check'])).update, [{ kind: 'check', value: 1 }]);
  assert.deepEqual(diffConditions({ checks: { total: 2, failing: [] } }, {}, new Set(['check'])).close, ['check']);
  assert.deepEqual(diffConditions({ checks: { total: 0, failing: [] } }, {}, new Set(['check'])).close, ['check']);
  assert.deepEqual(diffConditions({ state: 'unknown' }, {}, new Set(['check'])).close, []);
  assert.ok(falseKinds({ checks: { total: 1, failing: [] } }, {}).includes('check'));
  assert.ok(!falseKinds({ state: 'up' }, {}).includes('check'));
});

test('결과 정제 — 이 법인 점검 id 만, 중복은 첫 것만, 범위 밖 값은 null', () => {
  const checks = new Map([[1, { id: 1, device_id: 9, name: 'a', expect_status: '200', keyword: '' }]]);
  const out = sanitizeCheckResults([{ id: '1', status: '200', ms: '12' }, { id: 1, status: 500 }, { id: 99, status: 200 }, null, [1], { id: 1 }], checks);
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 200); assert.equal(out[0].ms, 12); assert.equal(out[0].ok, true);
  assert.equal(sanitizeCheckResults([{ id: 1, status: 999, ms: -1 }], checks)[0].status, null);
  assert.deepEqual(sanitizeCheckResults('x', checks), []);
});

test('권한·보고 반영·이벤트·가용성 — 엣지 runOnce 로 끝까지', async () => {
  const t = await startServer(); const s = await seed(t);
  const site = await fakeSite();
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-app-01' })).body;
    const base = `/api/corps/${s.kr.id}/devices/${dev.id}/checks`;
    const body = { name: '웹 헬스', url: `${site.url}/health`, keyword: 'OK', timeoutMs: 2000 };
    assert.equal((await t.call(s.tok.krview, 'POST', base, body)).status, 403);
    assert.equal((await t.call(s.tok.admin, 'POST', base, body)).status, 403); // 중앙 관리자라도 법인 소속이 없으면 쓰기 불가
    assert.equal((await t.call(s.tok.usadmin, 'POST', base, body)).status, 404);
    assert.equal((await t.call(s.tok.usadmin, 'GET', base)).status, 404);
    const ck = (await t.call(s.tok.krop, 'POST', base, body));
    assert.equal(ck.status, 201); assert.equal(ck.body.result, null);
    assert.equal((await t.call(s.tok.krop, 'POST', base, body)).status, 409); // 같은 이름

    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const cfg = (await fetch(`${t.base}/api/agent/v1/config`, { headers: { authorization: `Agent ${token}` } }).then((r) => r.json()));
    assert.deepEqual(cfg.checks, [{ id: ck.body.id, url: `${site.url}/health`, keyword: 'OK', timeoutMs: 2000, tlsVerify: true }]);

    const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, PROBE_TIMEOUT_MS: '300', TLS_CHECK: '0' };
    let rep = await runOnce(env);
    assert.deepEqual(rep.summary.checks, { reported: 1, failing: 0 });
    let list = (await t.call(s.tok.krview, 'GET', base)).body;
    assert.equal(list.items[0].result.ok, true); assert.equal(list.items[0].result.status, 200);
    assert.equal(list.canManage, false);

    site.state.code = 503;
    await runOnce(env);
    list = (await t.call(s.tok.krview, 'GET', base)).body;
    assert.equal(list.items[0].result.ok, false); assert.equal(list.items[0].result.reason, '응답 코드 503(기대 200-399)');
    assert.equal(list.items[0].day.runs, 2); assert.equal(list.items[0].day.availability, 50);
    let ev = (await t.call(s.tok.krview, 'GET', `/api/events?corpId=${s.kr.id}&open=1`)).body;
    const open = (ev.items || ev).filter((e) => e.kind === 'check');
    assert.equal(open.length, 1); assert.match(open[0].detail, /웹 헬스: 응답 코드 503/);

    const corp = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/checks`)).body;
    assert.equal(corp.failing, 1); assert.equal(corp.items[0].deviceName, 'kr-app-01');

    // 키워드·코드 정상화 → 닫힘
    site.state.code = 200;
    await runOnce(env);
    ev = (await t.call(s.tok.krview, 'GET', `/api/events?corpId=${s.kr.id}&open=1`)).body;
    assert.equal((ev.items || ev).filter((e) => e.kind === 'check').length, 0);

    // 다시 실패 → 열림, 점검을 지우면 다음 보고에서 닫힘
    site.state.body = 'status: DOWN';
    await runOnce(env);
    ev = (await t.call(s.tok.krview, 'GET', `/api/events?corpId=${s.kr.id}&open=1`)).body;
    assert.equal((ev.items || ev).filter((e) => e.kind === 'check').length, 1);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `/api/corps/${s.kr.id}/checks/${ck.body.id}`)).status, 204);
    await runOnce(env);
    ev = (await t.call(s.tok.krview, 'GET', `/api/events?corpId=${s.kr.id}&open=1`)).body;
    assert.equal((ev.items || ev).filter((e) => e.kind === 'check').length, 0);
  } finally { site.srv.close(); await t.close(); }
});

test('수정 — 주소가 바뀌면 이전 결과·가용성을 지운다, 다른 법인 점검 id 는 보고에서 버린다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-app-02' })).body;
    const usDev = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-app-01' })).body;
    const ck = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices/${dev.id}/checks`, { name: 'a', url: 'http://a.local/' })).body;
    const usCk = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices/${usDev.id}/checks`, { name: 'b', url: 'http://b.local/' })).body;
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const post = (b) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json());
    const sum = await post({ collectedAt: Date.now() - 5000, devices: [{ name: 'kr-app-02', state: 'up' }], checks: [{ id: ck.id, status: 200, ms: 5 }, { id: usCk.id, status: 500 }] });
    assert.deepEqual(sum.checks, { reported: 1, failing: 0 });
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM check_status WHERE check_id = ?').get(usCk.id).n, 0);
    // 같은 시각 재전송은 가용성에 두 번 세지 않는다
    const at = Date.now() - 1000;
    await post({ collectedAt: at, devices: [{ name: 'kr-app-02', state: 'up' }], checks: [{ id: ck.id, status: 200, ms: 5 }] });
    await post({ collectedAt: at, devices: [{ name: 'kr-app-02', state: 'up' }], checks: [{ id: ck.id, status: 200, ms: 5 }] });
    let one = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}/checks`)).body.items[0];
    assert.equal(one.day.runs, 2);
    const put = await t.call(s.tok.kradmin, 'PUT', `/api/corps/${s.kr.id}/checks/${ck.id}`, { url: 'http://a2.local/' });
    assert.equal(put.status, 200); assert.equal(put.body.result, null); assert.equal(put.body.day, null);
    assert.equal((await t.call(s.tok.usadmin, 'PUT', `/api/corps/${s.kr.id}/checks/${ck.id}`, { enabled: false })).status, 404);
    assert.equal((await t.call(s.tok.krview, 'PUT', `/api/corps/${s.kr.id}/checks/${ck.id}`, { enabled: false })).status, 403);
    // 끈 점검은 엣지 설정에서 빠진다
    await t.call(s.tok.kradmin, 'PUT', `/api/corps/${s.kr.id}/checks/${ck.id}`, { enabled: false });
    const cfg = await fetch(`${t.base}/api/agent/v1/config`, { headers: { authorization: `Agent ${token}` } }).then((r) => r.json());
    assert.deepEqual(cfg.checks, []);
    one = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}/checks`)).body.items[0];
    assert.equal(one.enabled, false);

    // 질문·전 법인 요약 — 같은 판정(countChecks)
    await t.call(s.tok.kradmin, 'PUT', `/api/corps/${s.kr.id}/checks/${ck.id}`, { enabled: true });
    await post({ devices: [{ name: 'kr-app-02', state: 'up' }], checks: [{ id: ck.id, status: 502, ms: 9 }] });
    const ask = async (tok, q) => (await t.call(tok, 'POST', '/api/ask', { q })).body;
    let a = await ask(s.tok.krview, '서비스 점검 실패');
    assert.equal(a.topic, 'checks'); assert.equal(a.total, 1); assert.equal(a.rows[0].result.reason, '응답 코드 502(기대 200-399)');
    assert.equal((await ask(s.tok.usadmin, '서비스 점검')).total, 0); // US 점검은 결과가 없어 실패 아님, KR 은 범위 밖
    assert.equal((await ask(s.tok.usadmin, '정상 서비스 점검')).total, 1);
    a = await ask(s.tok.cview, 'health check 몇 개?');
    assert.equal(a.topic, 'checks'); assert.equal(a.count, true); assert.equal(a.total, 1);
    const infra = (await t.call(s.tok.cview, 'GET', '/api/infra/summary')).body;
    assert.deepEqual(infra.find((x) => x.code === 'KR').checks, { total: 1, failing: 1, ok: 0, unknown: 0 });
    assert.deepEqual(infra.find((x) => x.code === 'US').checks, { total: 1, failing: 0, ok: 0, unknown: 1 });
  } finally { await t.close(); }
});
