// 알림 경로 미리보기 — 채널별 받음/이유(대상·종류·태그·꺼짐·단계) · 무음 · 상위 장애 억제 · 권한 · 실제 발송과 같은 판정.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

let t; let s; let token; const dev = {};
before(async () => {
  t = await startServer(); s = await seed(t);
  const mk = async (tok, corp, dc, name, extra = {}) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name, ...extra })).body;
  dev.sw = await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-sw');
  dev.a = await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-a', { tags: ['env:prod'] });
  dev.b = await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-b', { tags: ['env:dev'], upstreamId: dev.sw.id });
  dev.c = await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-c', { tags: ['env:prod'] });
  dev.u = await mk(s.tok.usadmin, s.us, s.usDc1, 'us-a');
  const ch = (body) => t.call(s.tok.admin, 'POST', '/api/notify/channels', { format: 'generic', url: 'https://hooks.example.com/x', ...body });
  assert.equal((await ch({ name: 'A-KR장애', targetAll: false, targetCorpIds: [s.kr.id], kinds: ['down'], onClose: false })).status, 201);
  assert.equal((await ch({ name: 'B-CPU', kinds: ['breach:cpu'] })).status, 201);
  assert.equal((await ch({ name: 'C-prod', tagFilter: 'env:prod' })).status, 201);
  assert.equal((await ch({ name: 'D-꺼짐', enabled: false })).status, 201);
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
});
after(async () => { await t.close(); });

const preview = (tok, q) => t.call(tok, 'GET', `/api/notify/route-preview?${new URLSearchParams(q)}`);
const by = (r) => Object.fromEntries(r.channels.map((c) => [c.name, c.receives ? '받음' : c.reason]));
const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, {
  method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ devices }),
}).then((r) => r.json());

test('채널별 받음과 받지 않는 이유', async () => {
  const r = (await preview(s.tok.cview, { deviceId: dev.a.id, kind: 'down' })).body;
  assert.deepEqual(by(r), { 'A-KR장애': '받음', 'B-CPU': '이 이벤트 종류를 받지 않음', 'C-prod': '받음', 'D-꺼짐': '채널이 꺼져 있음' });
  assert.equal(r.sendCount, 2);
  assert.equal(r.blocked, null);
  assert.equal(r.kindLabel, '장애');
  const dv = (await preview(s.tok.cview, { deviceId: dev.b.id, kind: 'down' })).body;
  assert.equal(by(dv)['C-prod'], '태그 범위(env:prod) 밖');
  const us = (await preview(s.tok.cview, { deviceId: dev.u.id, kind: 'down' })).body;
  assert.equal(by(us)['A-KR장애'], '대상 법인이 아님');
  const close = (await preview(s.tok.cview, { deviceId: dev.a.id, kind: 'down', phase: 'close' })).body;
  assert.equal(by(close)['A-KR장애'], '복구 알림을 끔');
});

test('권한·검증', async () => {
  assert.equal((await preview(s.tok.kradmin, { deviceId: dev.a.id, kind: 'down' })).status, 403);
  assert.equal((await preview(s.tok.cview, { deviceId: dev.a.id, kind: 'slo' })).status, 400); // 장비 이벤트 종류만
  assert.equal((await preview(s.tok.cview, { deviceId: dev.a.id, kind: 'down', phase: 'x' })).status, 400);
  assert.equal((await preview(s.tok.cview, { deviceId: 999999, kind: 'down' })).status, 404);
  assert.equal((await preview(s.tok.cview, { deviceId: 'x', kind: 'down' })).status, 400);
});

test('미리보기와 실제 발송이 같은 채널로 간다', async () => {
  const r = (await preview(s.tok.cview, { deviceId: dev.c.id, kind: 'down' })).body;
  const want = r.channels.filter((c) => c.receives).map((c) => c.id).sort();
  await report([{ name: 'kr-c', state: 'down' }]);
  const ev = t.db.prepare("SELECT id FROM events WHERE device_id = ? AND kind = 'down'").get(dev.c.id);
  const got = t.db.prepare('SELECT channel_id FROM notify_outbox WHERE event_id = ?').all(ev.id).map((x) => x.channel_id).sort();
  assert.deepEqual(got, want);
});

test('상위 장비 장애 중이면 억제, 점검 시간이면 무음', async () => {
  await report([{ name: 'kr-sw', state: 'down' }]);
  const sup = (await preview(s.tok.cview, { deviceId: dev.b.id, kind: 'down' })).body;
  assert.equal(sup.blocked, 'suppressed');
  assert.equal(sup.suppressedBy.deviceName, 'kr-sw');
  assert.equal(sup.sendCount, 0);
  // 하위 종류가 아니면(임계 초과) 억제하지 않는다
  assert.equal((await preview(s.tok.cview, { deviceId: dev.b.id, kind: 'breach:cpu' })).body.blocked, null);
  const dt = await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/downtimes`, { durationMinutes: 60, deviceName: 'kr-a', reason: '패치' });
  assert.equal(dt.status, 201, JSON.stringify(dt.body));
  const m = (await preview(s.tok.cview, { deviceId: dev.a.id, kind: 'down' })).body;
  assert.equal(m.blocked, 'muted');
  assert.equal(m.mute.reason, '패치');
  assert.equal(m.sendCount, 0);
});
