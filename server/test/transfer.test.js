// 법인 간 장비 이관 — 보내는 법인 요청 · 받는 법인 수락/거절 · 보내는 법인 취소. 중앙 역할은 쓰기 불가, 범위 밖 404.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

let t; let s; let dev; let dup;
before(async () => {
  t = await startServer(); s = await seed(t);
  dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-srv-01', serial: 'SN1' })).body;
  dup = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'same-name' })).body;
  await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'same-name' });
});
after(async () => { await t.close(); });

const req = (tok, id, body) => t.call(tok, 'POST', `/api/corps/${s.kr.id}/devices/${id}/transfer`, body);

test('요청 권한 — 법인 조회자·중앙 역할은 403, 다른 법인은 404, 같은 법인·이름 충돌은 거부', async () => {
  assert.equal((await req(s.tok.krview, dev.id, { toCorpId: s.us.id })).status, 403);
  assert.equal((await req(s.tok.admin, dev.id, { toCorpId: s.us.id })).status, 403); // 중앙 관리자도 장비 쓰기는 없다
  assert.equal((await req(s.tok.usadmin, dev.id, { toCorpId: s.us.id })).status, 404);
  assert.equal((await req(s.tok.kradmin, dev.id, { toCorpId: s.kr.id })).status, 400);
  assert.equal((await req(s.tok.kradmin, dup.id, { toCorpId: s.us.id })).status, 409);
  assert.equal((await t.call(s.tok.krview, 'GET', '/api/transfer-targets')).status, 403);
  const targets = (await t.call(s.tok.krop, 'GET', '/api/transfer-targets')).body;
  assert.deepEqual(targets.map((x) => x.code), ['KR', 'US']);
});

test('요청 → 받는 법인에 보이고, 대기 중 중복 요청은 409, 거절·취소는 각 쪽만', async () => {
  const r = await req(s.tok.krop, dev.id, { toCorpId: s.us.id, note: '미국 이전' });
  assert.equal(r.status, 201); assert.equal(r.body.status, 'pending');
  assert.equal((await req(s.tok.kradmin, dev.id, { toCorpId: s.us.id })).status, 409);
  const us = (await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.us.id}/transfers`)).body;
  assert.equal(us.incoming.length, 1); assert.equal(us.incoming[0].deviceSerial, 'SN1'); assert.equal(us.incoming[0].note, '미국 이전');
  assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/transfers`)).body.outgoing.length, 1);
  assert.equal((await t.call(s.tok.kradmin, 'POST', `/api/transfers/${r.body.id}/reject`)).status, 404); // 받는 법인을 못 본다
  assert.equal((await t.call(s.tok.usadmin, 'POST', `/api/transfers/${r.body.id}/cancel`)).status, 404); // 보내는 법인을 못 본다
  assert.equal((await t.call(s.tok.admin, 'POST', `/api/transfers/${r.body.id}/accept`, { datacenterId: s.usDc1.id })).status, 403);
  assert.equal((await t.call(s.tok.kradmin, 'POST', `/api/transfers/${r.body.id}/cancel`)).body.status, 'cancelled');
  assert.equal((await t.call(s.tok.kradmin, 'POST', `/api/transfers/${r.body.id}/cancel`)).status, 409);
  const r2 = await req(s.tok.kradmin, dev.id, { toCorpId: s.us.id });
  assert.equal((await t.call(s.tok.usadmin, 'POST', `/api/transfers/${r2.body.id}/reject`)).body.status, 'rejected');
});

test('수락 — 받는 데이터센터는 받는 법인 것만, 장비가 옮겨지고 실시간 상태·열린 이벤트는 정리된다', async () => {
  const now = Date.now();
  t.db.prepare("INSERT INTO device_status (device_id, corp_id, state, detail, observed_at, received_at) VALUES (?, ?, 'down', '', ?, ?)").run(dev.id, s.kr.id, now, now);
  t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail) VALUES (?, ?, 'down', ?, 'x')").run(s.kr.id, dev.id, now);
  const r = await req(s.tok.kradmin, dev.id, { toCorpId: s.us.id });
  assert.equal((await t.call(s.tok.usadmin, 'POST', `/api/transfers/${r.body.id}/accept`, { datacenterId: s.krDc1.id })).status, 400);
  const ok = await t.call(s.tok.usadmin, 'POST', `/api/transfers/${r.body.id}/accept`, { datacenterId: s.usDc1.id });
  assert.equal(ok.status, 200); assert.equal(ok.body.status, 'accepted');
  assert.equal((await t.call(s.tok.usadmin, 'POST', `/api/transfers/${r.body.id}/accept`, { datacenterId: s.usDc1.id })).status, 409);
  // 이제 KR 에서는 안 보이고 US 에서 보인다
  assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}`)).status, 404);
  const det = (await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.us.id}/devices/${dev.id}`)).body;
  assert.equal(det.datacenterId, s.usDc1.id); assert.equal(det.corpId, s.us.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM device_status WHERE device_id = ?').get(dev.id).n, 0);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND ended_at IS NULL').get(dev.id).n, 0);
  // US 법인이 장비를 관리할 수 있다(쓰기)
  assert.equal((await t.call(s.tok.usadmin, 'PATCH', `/api/corps/${s.us.id}/devices/${dev.id}`, { owner: 'us-team' })).status, 200);
  const recent = (await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/transfers`)).body.recent;
  assert.ok(recent.some((x) => x.status === 'accepted' && x.toCorp.code === 'US'));
  const audit = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'transfer.%'").get().n;
  assert.ok(audit >= 5);
});
