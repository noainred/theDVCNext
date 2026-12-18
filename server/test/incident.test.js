import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seed } from './_helpers.js';
import { deliverDue } from '../src/notify/notify.js';

let t; let s; let token; let hook; const got = [];
const base = () => `/api/corps/${s.kr.id}`;
before(async () => {
  t = await startServer(); s = await seed(t);
  hook = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const dev = (name, type, tags, addr) => t.call(s.tok.kradmin, 'POST', `${base()}/devices`, { datacenterId: s.krDc1.id, type, name, tags, mgmtAddress: addr });
  await dev('kr-sw-r12', 'network', 'rack:r12', '10.1.12.1');
  for (let i = 1; i <= 6; i += 1) await dev(`kr-esx-${i}`, 'esxi_host', i <= 5 ? 'rack:r12 env:prod' : 'rack:r13 env:prod', `10.1.12.${10 + i}`);
  for (let i = 1; i <= 6; i += 1) await dev(`kr-oth-${i}`, 'server', 'rack:r20', `10.1.20.${i}`);
  await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'slack', format: 'slack', url: `http://127.0.0.1:${hook.address().port}/s` });
  await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'raw', format: 'slack', url: `http://127.0.0.1:${hook.address().port}/r`, groupIncidents: false });
  token = (await t.call(s.tok.admin, 'POST', `${base()}/agents`, { name: 'e' })).body.token;
});
after(async () => { hook.close(); await t.close(); });

const report = (devices, at) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: at, devices }),
}).then((r) => r.json());
const T0 = Math.floor(Date.now() / 60000) * 60000 - 60 * 60000;

test('연쇄 장애가 한 사건으로 묶이고, 묶기 채널은 첫 알림·확대·복구만 받는다', async () => {
  await report([{ name: 'kr-sw-r12', state: 'down' }], T0);
  await report([1, 2, 3, 4].map((i) => ({ name: `kr-esx-${i}`, state: 'down' })), T0 + 2 * 60000);
  await report([{ name: 'kr-esx-5', state: 'down' }], T0 + 4 * 60000);
  await deliverDue(t.db, { at: Date.now() + 1000 });
  const grouped = got.filter((g) => g.text && !g.raw);
  const incs = (await t.call(s.tok.krview, 'GET', `${base()}/incidents?open=1`)).body;
  assert.equal(incs.length, 1);
  assert.equal(incs[0].eventCount, 6);
  assert.equal(incs[0].deviceCount, 6);
  // 원시 채널은 6건, 묶기 채널은 첫 알림 + 확대(5건째) = 2건
  const outbox = t.db.prepare('SELECT c.name, COUNT(*) n FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id GROUP BY c.name').all();
  assert.deepEqual(Object.fromEntries(outbox.map((r) => [r.name, r.n])), { raw: 6, slack: 2 });
  assert.ok(grouped.some((g) => /^\[사건 확대\] KR ICN1 사건 #\d+ — 이벤트 5건/.test(g.text)));

  const d = (await t.call(s.tok.krview, 'GET', `${base()}/incidents/${incs[0].id}`)).body;
  assert.match(d.summary, /장비 6대에 이벤트 6건/);
  assert.match(d.summary, /처음: kr-sw-r12 장애/);
  const titles = d.hypotheses.map((h) => h.title);
  assert.equal(titles[0], '선행 장애: kr-sw-r12(네트워크)');
  assert.equal(d.hypotheses[0].confidence, 'high');
  assert.ok(titles.includes('공통 요소 장애: 태그 rack:r12'));
  assert.ok(titles.some((x) => x.startsWith('관리망 10.1.12.0/24')));
  assert.equal(d.events.length, 6);
  assert.equal(incs[0].headline.title, titles[0]);

  // 전부 복구 → 묶기 채널은 '사건 복구' 1건, 원시 채널은 6건
  const before = t.db.prepare("SELECT c.name, COUNT(*) n FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id WHERE o.phase = 'close' GROUP BY c.name").all();
  assert.equal(before.length, 0);
  await report([{ name: 'kr-sw-r12', state: 'up' }, ...[1, 2, 3, 4, 5].map((i) => ({ name: `kr-esx-${i}`, state: 'up' }))], T0 + 20 * 60000);
  const closes = Object.fromEntries(t.db.prepare("SELECT c.name, COUNT(*) n FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id WHERE o.phase = 'close' GROUP BY c.name").all().map((r) => [r.name, r.n]));
  assert.deepEqual(closes, { raw: 6, slack: 1 });
  const last = JSON.parse(t.db.prepare("SELECT payload FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id WHERE c.name = 'slack' AND o.phase = 'close'").get().payload);
  assert.match(last.text, /^\[사건 복구\] KR ICN1 사건 #\d+ — 이벤트 6건 · 장비 6대 모두 복구$/);
  assert.equal((await t.call(s.tok.krview, 'GET', `${base()}/incidents?open=1`)).body.length, 0);
});

test('시간이 벌어지면 새 사건 · 범위 밖 법인은 404', async () => {
  await report([{ name: 'kr-oth-1', state: 'down' }], T0 + 40 * 60000);
  const all = (await t.call(s.tok.krview, 'GET', `${base()}/incidents`)).body;
  assert.equal(all.length, 2);
  assert.equal(all[0].open, true);
  const d = (await t.call(s.tok.krview, 'GET', `${base()}/incidents/${all[0].id}`)).body;
  assert.equal(d.hypotheses[0].title, '단일 장비 문제: kr-oth-1');
  assert.equal((await t.call(s.tok.usadmin, 'GET', `${base()}/incidents/${all[0].id}`)).status, 404);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.us.id}/incidents/${all[0].id}`)).status, 404);
  assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/incidents')).body.length, 0);
  assert.equal((await t.call(s.tok.cview, 'GET', '/api/incidents?open=1')).body.length, 1);
});

test('공통점이 없는 동시 발생은 낮은 확신으로 표시', async () => {
  await report([{ name: 'kr-oth-2', state: 'down' }, { name: 'kr-esx-6', state: 'down' }], T0 + 70 * 60000);
  const inc = (await t.call(s.tok.krview, 'GET', `${base()}/incidents?open=1`)).body.find((i) => i.eventCount === 2);
  assert.equal(inc.headline.confidence, 'low');
  assert.match(inc.headline.title, /뚜렷한 공통 원인 없음/);
});
