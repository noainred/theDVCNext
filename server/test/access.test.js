// 권한 규칙(사용자 요구 2026-12-18):
//   1) 법인 장비는 그 법인 소속 사용자만 관리 — 중앙 관리자도 소속이 없으면 읽기만
//   2) 사용자 관리는 중앙에서만
//   3) 중앙은 전 법인 현황, 법인 사용자는 소속 법인만
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

let t; let s;
before(async () => { t = await startServer(); s = await seed(t); });
after(async () => { await t.close(); });

const dev = (dc, name, extra = {}) => ({ datacenterId: dc.id, type: 'server', name, ...extra });

test('한 법인에 데이터센터 여러 개 · vCenter 여러 대를 등록할 수 있다', async () => {
  const { kr, tok, krDc1, krDc2 } = s;
  for (const [dc, name] of [[krDc1, 'kr-vc-icn1'], [krDc2, 'kr-vc-pus1']]) {
    const r = await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: dc.id, type: 'vcenter', name });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const dcs = (await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}/datacenters`)).body;
  assert.equal(dcs.length, 2);
  assert.deepEqual(dcs.map((d) => d.vcenterCount), [1, 1]);
});

test('corp_operator 는 장비를 관리하지만 데이터센터는 못 만든다 · corp_viewer 는 읽기만', async () => {
  const { kr, tok, krDc1 } = s;
  assert.equal((await t.call(tok.krop, 'POST', `/api/corps/${kr.id}/devices`, dev(krDc1, 'kr-op-1'))).status, 201);
  assert.equal((await t.call(tok.krop, 'POST', `/api/corps/${kr.id}/datacenters`, { code: 'X', name: 'x' })).status, 403);
  assert.equal((await t.call(tok.krview, 'POST', `/api/corps/${kr.id}/devices`, dev(krDc1, 'kr-view-1'))).status, 403);
  assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices`)).status, 200);
});

test('다른 법인 사용자는 그 법인을 볼 수도(404) 고칠 수도 없다', async () => {
  const { kr, us, tok, krDc1, usDc1 } = s;
  assert.equal((await t.call(tok.usadmin, 'GET', `/api/corps/${kr.id}/devices`)).status, 404);
  assert.equal((await t.call(tok.usadmin, 'POST', `/api/corps/${kr.id}/devices`, dev(krDc1, 'x'))).status, 404);
  // 자기 법인 경로에 남의 데이터센터 id 를 넣어도 거부
  const r = await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/devices`, dev(krDc1, 'sneaky'));
  assert.equal(r.status, 400);
  const list = (await t.call(tok.usadmin, 'GET', '/api/corps')).body;
  assert.deepEqual(list.map((c) => c.code), ['US']);
  assert.equal((await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/devices`, dev(usDc1, 'us-srv-1'))).status, 201);
});

test('중앙 관리자도 법인 소속이 없으면 장비를 등록·수정·삭제할 수 없다(조회는 가능)', async () => {
  const { kr, tok, krDc1 } = s;
  assert.equal((await t.call(tok.admin, 'GET', `/api/corps/${kr.id}/devices`)).status, 200);
  assert.equal((await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/devices`, dev(krDc1, 'central-1'))).status, 403);
  assert.equal((await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/datacenters`, { code: 'C', name: 'c' })).status, 403);
  const d = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, dev(krDc1, 'kr-del-1'))).body;
  assert.equal((await t.call(tok.admin, 'PATCH', `/api/corps/${kr.id}/devices/${d.id}`, { owner: 'x' })).status, 403);
  assert.equal((await t.call(tok.admin, 'DELETE', `/api/corps/${kr.id}/devices/${d.id}`)).status, 403);
  assert.equal((await t.call(tok.cview, 'GET', `/api/corps/${kr.id}/devices`)).status, 200);
});

test('사용자 관리는 중앙 관리자만 — 법인 관리자·중앙 조회자는 403', async () => {
  const { kr, tok } = s;
  for (const who of ['kradmin', 'cview', 'krop']) {
    assert.equal((await t.call(tok[who], 'GET', '/api/users')).status, 403, who);
    assert.equal((await t.call(tok[who], 'POST', '/api/users', { username: 'evil1', password: 'EvilPass1234', globalRole: 'none', memberships: [{ corpId: kr.id, role: 'corp_admin' }] })).status, 403, who);
  }
  assert.equal((await t.call(tok.admin, 'GET', '/api/users')).status, 200);
});

test('법인 등록과 정책 발행은 중앙 관리자만', async () => {
  const { tok } = s;
  assert.equal((await t.call(tok.kradmin, 'POST', '/api/corps', { code: 'JP', name: 'jp' })).status, 403);
  assert.equal((await t.call(tok.cview, 'POST', '/api/corps', { code: 'JP', name: 'jp' })).status, 403);
  const pol = { name: 'n', type: 'required_fields', rules: { fields: ['serial'] } };
  assert.equal((await t.call(tok.kradmin, 'POST', '/api/policies', pol)).status, 403);
  assert.equal((await t.call(tok.cview, 'POST', '/api/policies', pol)).status, 403);
  assert.equal((await t.call(tok.cview, 'GET', '/api/policies')).status, 200);
  assert.equal((await t.call(tok.kradmin, 'GET', '/api/policies')).status, 403);
});

test('소속을 빼면 다음 요청부터 바로 접근이 막힌다(요청마다 DB 에서 다시 읽음)', async () => {
  const { kr, tok } = s;
  const users = (await t.call(tok.admin, 'GET', '/api/users')).body;
  const krview = users.find((u) => u.username === 'krview');
  assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}`)).status, 200);
  assert.equal((await t.call(tok.admin, 'PUT', `/api/users/${krview.id}/memberships`, { memberships: [] })).status, 200);
  assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}`)).status, 404);
});

test('비활성화하면 세션이 끊긴다 · 마지막 중앙 관리자는 강등·삭제 불가', async () => {
  const { tok } = s;
  const users = (await t.call(tok.admin, 'GET', '/api/users')).body;
  const krop = users.find((u) => u.username === 'krop');
  assert.equal((await t.call(tok.admin, 'PATCH', `/api/users/${krop.id}`, { disabled: true })).status, 200);
  assert.equal((await t.call(tok.krop, 'GET', '/api/auth/me')).status, 401);
  const admin = users.find((u) => u.username === 'admin');
  assert.equal((await t.call(tok.admin, 'PATCH', `/api/users/${admin.id}`, { globalRole: 'none' })).status, 409);
  assert.equal((await t.call(tok.admin, 'DELETE', `/api/users/${admin.id}`)).status, 400);
});

test('글로벌 현황: 중앙은 전 법인, 법인 사용자는 소속 법인만', async () => {
  const { tok } = s;
  const all = (await t.call(tok.cview, 'GET', '/api/overview')).body;
  assert.deepEqual(all.corporations.map((c) => c.code), ['KR', 'US']);
  assert.ok(all.totals.vcenters >= 2);
  const mine = (await t.call(tok.usadmin, 'GET', '/api/overview')).body;
  assert.deepEqual(mine.corporations.map((c) => c.code), ['US']);
});

test('인증 없이는 401 · 폼(text/plain) 요청은 415', async () => {
  assert.equal((await t.call(null, 'GET', '/api/overview')).status, 401);
  const r = await fetch(`${t.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
  assert.equal(r.status, 415);
});
