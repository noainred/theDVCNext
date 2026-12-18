import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seed } from './_helpers.js';
import { deliverDue, urlProblem, maskUrl, MAX_ATTEMPTS } from '../src/notify/notify.js';

let t; let s; let token; let hook; const got = []; let failNext = 0;
before(async () => {
  hook = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      if (failNext > 0) { failNext -= 1; res.statusCode = 500; return res.end('x'); }
      got.push({ path: req.url, body: JSON.parse(b) }); res.end('ok');
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  t = await startServer(); s = await seed(t);
  for (const name of ['kr-a']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
  await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-a' });
  token = {
    kr: (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token,
    us: (await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents`, { name: 'e' })).body.token,
  };
});
after(async () => { hook.close(); await t.close(); });

const hookUrl = (p) => `http://127.0.0.1:${hook.address().port}${p}`;
const report = (tk, devices) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${tk}`, 'content-type': 'application/json' }, body: JSON.stringify({ devices }),
}).then((r) => r.json());

test('URL 검증·가림', () => {
  assert.ok(urlProblem('http://hooks.example.com/x'));
  assert.ok(urlProblem('https://u:p@hooks.example.com/x'));
  assert.ok(urlProblem('ftp://x'));
  assert.equal(urlProblem('https://hooks.slack.com/services/T/B/secret'), null);
  assert.equal(maskUrl('https://hooks.slack.com/services/T/B/secret'), 'https://hooks.slack.com/…');
});

test('채널 관리는 중앙 관리자만 · URL 은 응답에서 가린다', async () => {
  const body = { name: 'KR 장애', format: 'slack', url: hookUrl('/kr-secret'), targetAll: false, targetCorpIds: [s.kr.id], kinds: ['down'] };
  assert.equal((await t.call(s.tok.kradmin, 'POST', '/api/notify/channels', body)).status, 403);
  assert.equal((await t.call(s.tok.cview, 'POST', '/api/notify/channels', body)).status, 403);
  const r = await t.call(s.tok.admin, 'POST', '/api/notify/channels', body);
  assert.equal(r.status, 201);
  assert.ok(!JSON.stringify(r.body).includes('kr-secret'));
  await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '전체', format: 'generic', url: hookUrl('/all'), onClose: false });
  const list = (await t.call(s.tok.cview, 'GET', '/api/notify/channels')).body;
  assert.equal(list.length, 2);
  assert.ok(!JSON.stringify(list).includes('secret'));
  assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/notify/channels')).status, 403);
});

test('이벤트 발생·복구가 대상·종류·단계에 맞는 채널로 간다', async () => {
  got.length = 0;
  await report(token.kr, [{ name: 'kr-a', state: 'down', detail: 'TCP 443 ETIMEDOUT' }]);
  await report(token.us, [{ name: 'us-a', state: 'down' }]);
  await deliverDue(t.db);
  const paths = got.map((g) => g.path).sort();
  assert.deepEqual(paths, ['/all', '/all', '/kr-secret']); // KR 채널은 KR 만, 전체 채널은 둘 다
  const kr = got.find((g) => g.path === '/kr-secret').body;
  assert.match(kr.text, /^\[발생\] KR kr-a — 장애 · TCP 443 ETIMEDOUT$/);
  const gen = got.find((g) => g.path === '/all' && g.body.event.corp === 'KR').body;
  assert.equal(gen.event.kind, 'down');
  got.length = 0;
  await report(token.kr, [{ name: 'kr-a', state: 'up' }]);
  await deliverDue(t.db);
  assert.deepEqual(got.map((g) => g.path), ['/kr-secret']); // 전체 채널은 복구(onClose)를 끔
  assert.match(got[0].body.text, /^\[복구\]/);
});

test('실패하면 다시 시도하고, 끝내 실패하면 failed 로 남는다', async () => {
  got.length = 0;
  failNext = 2;
  await report(token.kr, [{ name: 'kr-a', state: 'down' }]);
  let r = await deliverDue(t.db);
  assert.equal(r.failed + r.sent, 2);
  assert.ok(r.failed >= 1);
  // 재시도 시각 전에는 보내지 않는다
  r = await deliverDue(t.db);
  assert.equal(r.sent + r.failed, 0);
  r = await deliverDue(t.db, { at: Date.now() + 2 * 60000 });
  assert.ok(r.sent >= 1);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'pending'").get().n, 0);
  // 계속 실패하면 MAX_ATTEMPTS 뒤 failed
  failNext = 100;
  await report(token.kr, [{ name: 'kr-a', state: 'up' }]);
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) await deliverDue(t.db, { at: Date.now() + 10 * 3600000 });
  failNext = 0;
  const out = (await t.call(s.tok.cview, 'GET', '/api/notify/outbox')).body;
  assert.equal(out[0].status, 'failed');
  assert.equal(out[0].attempts, MAX_ATTEMPTS);
  assert.match(out[0].lastError, /HTTP 500/);
});

test('죽은 웹훅 — 한 회차에 한 번만 시도하고 원인 코드를 남긴다', async () => {
  const tmp = http.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const closedPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const dead = await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '죽은', format: 'generic', url: `http://127.0.0.1:${closedPort}/x` });
  for (let i = 0; i < 3; i += 1) await report(token.us, [{ name: 'us-a', state: i % 2 ? 'up' : 'down' }]);
  const before = t.db.prepare('SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND attempts > 0').get(dead.body.id).n;
  await deliverDue(t.db, { at: Date.now() + 24 * 3600000 });
  const after = t.db.prepare('SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND attempts > 0').get(dead.body.id).n;
  assert.equal(after - before, 1);
  const err = t.db.prepare("SELECT last_error FROM notify_outbox WHERE channel_id = ? AND last_error != ''").get(dead.body.id).last_error;
  assert.match(err, /연결 실패\(ECONNREFUSED\)/);
  await t.call(s.tok.admin, 'DELETE', `/api/notify/channels/${dead.body.id}`);
});

test('시험 발송', async () => {
  got.length = 0;
  const ch = (await t.call(s.tok.admin, 'GET', '/api/notify/channels')).body[0];
  const r = await t.call(s.tok.admin, 'POST', `/api/notify/channels/${ch.id}/test`);
  assert.equal(r.body.ok, true);
  assert.match(got[0].body.text, /시험/);
  assert.equal((await t.call(s.tok.cview, 'POST', `/api/notify/channels/${ch.id}/test`)).status, 403);
});
