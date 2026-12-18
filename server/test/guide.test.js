import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { builtinGuides } from '../src/guide/templates.js';

test('기본 가이드 — 종류별, 하드웨어는 부품별, 모르는 종류는 일반 가이드', () => {
  assert.match(builtinGuides('down', 'vcenter')[0].title, /vCenter/);
  assert.match(builtinGuides('down', 'other')[0].title, /장비 응답 없음/);
  assert.deepEqual(builtinGuides('hardware', 'server', '심각: 전원공급장치 PSU 1, 팬 Fan 3').map((g) => g.title), ['팬 이상', '전원공급장치(PSU) 이상']);
  assert.match(builtinGuides('hardware', 'server', '경고: 시스템 상태')[0].title, /하드웨어 이상/);
  assert.deepEqual(builtinGuides('nope', 'server'), []);
});

let t; let s; let ev; let usEv;
before(async () => {
  t = await startServer(); s = await seed(t);
  await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name: 'esx-1', tags: 'env:prod' });
  await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name: 'esx-2' });
  await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'esxi_host', name: 'us-esx-1' });
  const tk = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
  const utk = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents`, { name: 'e' })).body.token;
  const rep = (k, devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${k}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) });
  await rep(tk, [{ name: 'esx-1', state: 'down', detail: 'TCP 443 ETIMEDOUT' }, { name: 'esx-2', state: 'down' }]);
  await rep(utk, [{ name: 'us-esx-1', state: 'down' }]);
  ev = (await t.call(s.tok.admin, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body.find((e) => e.deviceName === 'esx-1');
  usEv = (await t.call(s.tok.admin, 'GET', `/api/corps/${s.us.id}/events?open=1`)).body[0];
});
after(async () => { await t.close(); });

test('가이드 — 사실·운영 가이드(태그 범위)·조치 기록, 다른 법인 기록은 보이지 않는다', async () => {
  const url = `/api/corps/${s.kr.id}/events/${ev.id}/guide`;
  let g = await t.call(s.tok.krview, 'GET', url);
  assert.equal(g.status, 200);
  assert.match(g.body.builtin[0].title, /ESXi/);
  assert.equal(g.body.canNote, false);
  assert.ok(g.body.facts.some((f) => /처음/.test(f.text)));
  assert.ok(g.body.facts.some((f) => /1대 더/.test(f.text)));
  assert.equal((await t.call(s.tok.usadmin, 'GET', url)).status, 404);

  // 운영 가이드: 전 법인용은 중앙 관리자만, 법인용은 그 법인 관리자만
  assert.equal((await t.call(s.tok.kradmin, 'POST', '/api/runbooks', { kind: 'down', title: 'x', steps: 'a' })).status, 403);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/runbooks', { corpId: s.kr.id, kind: 'down', title: 'x', steps: 'a' })).status, 403);
  assert.equal((await t.call(s.tok.krop, 'POST', '/api/runbooks', { corpId: s.kr.id, kind: 'down', title: 'x', steps: 'a' })).status, 403);
  assert.equal((await t.call(s.tok.usadmin, 'POST', '/api/runbooks', { corpId: s.kr.id, kind: 'down', title: 'x', steps: 'a' })).status, 404);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/runbooks', { kind: 'down', deviceType: 'esxi_host', title: '전사 ESXi 장애', steps: '1. 콘솔 확인\n2. 담당 연락' })).status, 201);
  assert.equal((await t.call(s.tok.kradmin, 'POST', '/api/runbooks', { corpId: s.kr.id, kind: 'down', tagFilter: 'env:dev', title: '개발 장비', steps: ['무시'] })).status, 201);
  assert.equal((await t.call(s.tok.kradmin, 'POST', '/api/runbooks', { corpId: s.kr.id, kind: 'bogus', title: 'x', steps: 'a' })).status, 400);
  g = await t.call(s.tok.krview, 'GET', url);
  assert.deepEqual(g.body.runbooks.map((r) => r.title), ['전사 ESXi 장애']); // env:dev 가이드는 이 장비(env:prod)에 맞지 않는다
  assert.deepEqual(g.body.runbooks[0].steps, ['콘솔 확인', '담당 연락']); // 입력한 번호는 뗀다(화면이 번호를 붙인다)
  const list = (await t.call(s.tok.usadmin, 'GET', '/api/runbooks')).body;
  assert.deepEqual(list.map((r) => r.title), ['전사 ESXi 장애']); // 다른 법인 가이드는 보이지 않는다

  // 조치 기록
  assert.equal((await t.call(s.tok.krview, 'POST', `/api/corps/${s.kr.id}/events/${ev.id}/notes`, { text: 'x' })).status, 403);
  assert.equal((await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/events/${ev.id}/notes`, { text: 'x' })).status, 403);
  assert.equal((await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/events/${ev.id}/notes`, { text: 'hostd 재시작으로 복구' })).status, 201);
  assert.equal((await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/events/${usEv.id}/notes`, { text: '미국 조치' })).status, 201);
  g = await t.call(s.tok.krview, 'GET', url);
  assert.deepEqual(g.body.notes.map((n) => n.text), ['hostd 재시작으로 복구']);
  // 같은 법인 다른 장비(esx-2)의 같은 이벤트 가이드에는 비슷한 과거 조치로 보이고, 미국 기록은 안 보인다
  const ev2 = (await t.call(s.tok.admin, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body.find((e) => e.deviceName === 'esx-2');
  const g2 = await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events/${ev2.id}/guide`);
  assert.deepEqual(g2.body.similar.map((n) => n.text), ['hostd 재시작으로 복구']);
  const gc = await t.call(s.tok.admin, 'GET', `/api/corps/${s.kr.id}/events/${ev2.id}/guide`);
  assert.deepEqual(gc.body.similar.map((n) => n.text).sort(), ['hostd 재시작으로 복구', '미국 조치']); // 중앙은 전 법인
});
