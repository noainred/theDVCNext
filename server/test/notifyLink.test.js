import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, seed } from './_helpers.js';
import { deliverDue, buildDigestPayload } from '../src/notify/notify.js';
import { portalUrlProblem, normalizePortalUrl, portalLink, withLink } from '../src/notify/portalLink.js';

let t; let s; let token; let hook; const got = [];
before(async () => {
  hook = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { got.push({ path: req.url, body: JSON.parse(b) }); res.end('ok'); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  t = await startServer(); s = await seed(t);
  await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-a' });
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
  const url = (p) => `http://127.0.0.1:${hook.address().port}${p}`;
  for (const [name, format] of [['슬랙', 'slack'], ['팀즈', 'teams'], ['일반', 'generic']]) {
    const r = await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name, format, url: url(`/${format}`), kinds: ['down'], groupIncidents: false });
    assert.equal(r.status, 201);
  }
});
after(async () => { hook.close(); await t.close(); });

const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ devices }),
}).then((r) => r.json());

test('포탈 주소 검사·정리', () => {
  assert.equal(portalUrlProblem(''), null);
  assert.equal(portalUrlProblem(null), null);
  assert.equal(portalUrlProblem('https://dvc.example.com'), null);
  assert.equal(portalUrlProblem('http://10.0.0.5:8080/dvc/'), null);
  for (const bad of ['ftp://x', 'javascript:alert(1)', 'https://u:p@x.example.com', 'https://x.example.com/?a=1', 'https://x.example.com/#/', 'https://x.example.com/a|b',
    'https://x.example.com/<b>', 'https://x .example.com', 'dvc.example.com', `https://x.example.com/${'a'.repeat(200)}`, 42]) {
    assert.ok(portalUrlProblem(bad), `거부해야 함: ${bad}`);
  }
  assert.equal(normalizePortalUrl('  https://dvc.example.com///  '), 'https://dvc.example.com');
  assert.equal(portalLink('', 'corps/1'), null);
  assert.equal(portalLink('https://d.example.com', 'corps/1/events/9'), 'https://d.example.com/#/corps/1/events/9');
});

test('형식별 링크 붙이기', () => {
  const l = 'https://d.example.com/#/x';
  assert.equal(withLink('slack', { text: 'a' }, l).text, 'a\n<https://d.example.com/#/x|포탈에서 보기>');
  assert.equal(withLink('teams', { text: 'a' }, l).text, 'a\n\n[포탈에서 보기](https://d.example.com/#/x)');
  const g = withLink('generic', { text: 'a', phase: 'open' }, l);
  assert.equal(g.text, 'a');
  assert.equal(g.link, l);
  assert.deepEqual(withLink('slack', { text: 'a' }, null), { text: 'a' });
});

test('포탈 주소 설정은 중앙 관리자만 바꾸고, 중앙 조회자는 본다', async () => {
  assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/settings/portal')).status, 403);
  assert.equal((await t.call(s.tok.cview, 'PUT', '/api/settings/portal', { baseUrl: 'https://d.example.com' })).status, 403);
  assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/portal', { baseUrl: 'https://u:p@d.example.com' })).status, 400);
  const r = await t.call(s.tok.admin, 'PUT', '/api/settings/portal', { baseUrl: 'https://dvc.example.com/' });
  assert.equal(r.status, 200);
  assert.equal(r.body.baseUrl, 'https://dvc.example.com');
  assert.equal((await t.call(s.tok.cview, 'GET', '/api/settings/portal')).body.baseUrl, 'https://dvc.example.com');
  const audit = t.db.prepare("SELECT action FROM audit_log WHERE action = 'settings.portal'").all();
  assert.equal(audit.length, 1);
});

test('주소가 있으면 이벤트 알림에 그 이벤트의 대응 가이드 링크가 붙는다', async () => {
  got.length = 0;
  await report([{ name: 'kr-a', state: 'down' }]);
  await deliverDue(t.db);
  const ev = t.db.prepare("SELECT id FROM events WHERE kind = 'down' ORDER BY id DESC").get();
  const want = `https://dvc.example.com/#/corps/${s.kr.id}/events/${ev.id}`;
  const by = Object.fromEntries(got.map((g) => [g.path, g.body]));
  assert.match(by['/slack'].text, /^\[발생\] KR kr-a — 장애\n<https:\/\/dvc\.example\.com\/#\/corps\/\d+\/events\/\d+\|포탈에서 보기>$/);
  assert.ok(by['/slack'].text.includes(want));
  assert.ok(by['/teams'].text.endsWith(`\n\n[포탈에서 보기](${want})`));
  assert.equal(by['/generic'].link, want);
  assert.equal(by['/generic'].event.id, ev.id);
});

test('주소를 비우면 링크 없이 보낸다', async () => {
  assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/portal', { baseUrl: '' })).status, 200);
  got.length = 0;
  await report([{ name: 'kr-a', state: 'up' }]);
  await deliverDue(t.db);
  assert.equal(got.length, 3);
  for (const g of got) {
    assert.ok(!g.body.text.includes('포탈에서 보기'));
    assert.equal(g.body.link, undefined);
  }
});

test('묶음 알림은 링크 줄을 빼고 첫 줄만 모은다', () => {
  const rows = [
    { phase: 'open', payload: JSON.stringify({ text: '[발생] KR a — 장애\n<https://d.example.com/#/x|포탈에서 보기>' }) },
    { phase: 'close', payload: JSON.stringify({ text: '[복구] KR b — 장애\n\n[포탈에서 보기](https://d.example.com/#/y)' }) },
  ];
  const d = buildDigestPayload('slack', rows);
  assert.ok(!d.text.includes('포탈에서 보기'));
  assert.ok(d.text.includes('- [발생] KR a — 장애\n- [복구] KR b — 장애'));
});

test('사건 확대 알림은 사건 화면으로 연결한다', async () => {
  assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/portal', { baseUrl: 'https://dvc.example.com' })).status, 200);
  const r = await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '묶기', format: 'slack', url: `http://127.0.0.1:${hook.address().port}/grouped`, kinds: ['down'], groupIncidents: true });
  assert.equal(r.status, 201);
  const names = ['kr-b', 'kr-c', 'kr-d', 'kr-e', 'kr-f'];
  for (const name of names) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
  got.length = 0;
  await report(names.map((name) => ({ name, state: 'down' })));
  await deliverDue(t.db);
  const grouped = got.filter((g) => g.path === '/grouped').map((g) => g.body.text);
  const grow = grouped.find((x) => x.startsWith('[사건 확대]'));
  assert.ok(grow, grouped.join(' / '));
  const inc = Number(grow.match(/사건 #(\d+)/)[1]);
  assert.ok(grow.endsWith(`<https://dvc.example.com/#/corps/${s.kr.id}/incidents/${inc}|포탈에서 보기>`));
  const first = grouped.find((x) => x.startsWith('[발생]'));
  assert.match(first, /\/#\/corps\/\d+\/events\/\d+\|포탈에서 보기>$/);
});
