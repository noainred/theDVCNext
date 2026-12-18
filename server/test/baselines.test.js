// 버전 기준선 — 버전 비교(숫자 묶음·앞 v·다른 계열은 비교 불가) · 범위 · 미달/값 없음/비교 불가 따로 세기 · 권한·범위(404) · 요약.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { compareVersion, versionTokens, evaluateBaseline } from '../src/baseline/baselines.js';

test('버전 비교', () => {
  assert.equal(compareVersion('7.0.3', '7.0.10'), -1);
  assert.equal(compareVersion('8.0.3', '8.0.3'), 0);
  assert.equal(compareVersion('24022510', '23825572'), 1);
  assert.equal(compareVersion('v2.90', '2.92'), -1); // 앞의 단독 v 는 뗀다
  assert.equal(compareVersion('U46 v2.90 (2023)', 'U46 v2.92'), -1);
  assert.equal(compareVersion('U46 v2.90', 'P89 v1.00'), null); // 다른 계열
  assert.equal(compareVersion('01.02', '1.2'), 0);
  assert.equal(compareVersion('7.0.3a', '7.0.3'), 1);
  assert.equal(compareVersion('7.0', '7.0.1'), -1);
  assert.equal(compareVersion('abc', '1.0'), null); // 숫자가 없으면 비교 불가
  assert.equal(compareVersion(null, '1.0'), null);
  assert.equal(compareVersion('99999999999999999999.1', '99999999999999999998.9'), 1); // 큰 수도 문자열 길이·사전순으로
  assert.ok(versionTokens('1.'.repeat(100)).length <= 16);
});

test('범위와 세기', () => {
  const b = { field: 'bios', minimum: '2.19.1', deviceType: 'server', vendor: 'dell', model: 'r750', terms: null };
  const rows = [
    { deviceId: 1, name: 'a', type: 'server', tags: [], data: { vendor: 'Dell Inc.', model: 'PowerEdge R750', bios: '2.18.0' } },
    { deviceId: 2, name: 'b', type: 'server', tags: [], data: { vendor: 'Dell Inc.', model: 'PowerEdge R750', bios: '2.19.1' } },
    { deviceId: 3, name: 'c', type: 'server', tags: [], data: { vendor: 'Dell Inc.', model: 'PowerEdge R750' } },
    { deviceId: 4, name: 'd', type: 'server', tags: [], data: { vendor: 'Dell Inc.', model: 'PowerEdge R750', bios: 'A12' } },
    { deviceId: 5, name: 'e', type: 'server', tags: [], data: { vendor: 'Lenovo', model: 'SR650', bios: '1.0' } }, // 제조사 다름
    { deviceId: 6, name: 'f', type: 'storage', tags: [], data: { vendor: 'Dell Inc.', model: 'R750', bios: '1.0' } }, // 종류 다름
    { deviceId: 7, name: 'g', type: 'server', tags: [], data: { bios: '1.0' } }, // 모델을 모르면 범위 밖
  ];
  const e = evaluateBaseline(b, rows);
  assert.equal(e.inScope, 4);
  assert.equal(e.ok, 1);
  assert.deepEqual(e.below.map((x) => [x.name, x.value]), [['a', '2.18.0']]);
  assert.deepEqual(e.unknown.map((x) => [x.name, x.reason]), [['c', '값 없음'], ['d', '비교 불가']]);
});

let t; let s;
before(async () => {
  t = await startServer(); s = await seed(t);
  const mk = async (tok, corp, dc, name, type, tags = []) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name, tags })).body;
  const cfg = (d, corpId, data) => t.db.prepare('INSERT INTO device_config (device_id, corp_id, data, updated_at) VALUES (?, ?, ?, ?)').run(d.id, corpId, JSON.stringify(data), Date.now());
  cfg(await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-esx-1', 'esxi_host', ['env:prod']), s.kr.id, { esxiVersion: '8.0.2', esxiBuild: '22380479' });
  cfg(await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-esx-2', 'esxi_host', ['env:prod']), s.kr.id, { esxiVersion: '8.0.3', esxiBuild: '24022510' });
  await mk(s.tok.kradmin, s.kr, s.krDc1, 'kr-esx-3', 'esxi_host', ['env:dev']); // 구성 없음
  cfg(await mk(s.tok.usadmin, s.us, s.usDc1, 'us-esx-1', 'esxi_host'), s.us.id, { esxiBuild: '21495797' });
});
after(async () => { await t.close(); });

test('기준선 관리는 중앙 관리자만, 법인 준수 현황은 조회 범위 법인만', async () => {
  const body = { name: 'ESXi 8.0 U3', field: 'esxiBuild', minimum: '24022510', deviceType: 'esxi_host', note: 'VMSA-2024-0011', junk: 1 };
  assert.equal((await t.call(s.tok.kradmin, 'POST', '/api/baselines', body)).status, 403);
  assert.equal((await t.call(s.tok.cview, 'POST', '/api/baselines', body)).status, 403);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/baselines', { ...body, field: 'serial' })).status, 400);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/baselines', { ...body, minimum: 'latest' })).status, 400);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/baselines', { ...body, tagFilter: 'env:' })).status, 400);
  const b = await t.call(s.tok.admin, 'POST', '/api/baselines', body);
  assert.equal(b.status, 201);
  assert.equal(b.body.fieldLabel, 'ESXi 빌드');
  assert.equal(b.body.junk, undefined);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/baselines', body)).status, 409);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'baseline.create'").get());

  assert.equal((await t.call(s.tok.krview, 'GET', '/api/baselines')).body.items.length, 1); // 기준은 누구나 읽는다
  assert.ok((await t.call(s.tok.krview, 'GET', '/api/baselines')).body.fields.some((f) => f.field === 'vcBuild'));
  const kr = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/baselines`)).body;
  assert.equal(kr[0].inScope, 3);
  assert.equal(kr[0].ok, 1);
  assert.deepEqual(kr[0].below.map((x) => x.name), ['kr-esx-1']);
  assert.deepEqual(kr[0].unknown.map((x) => [x.name, x.reason]), [['kr-esx-3', '값 없음']]);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/baselines`)).status, 404);

  const sum = await t.call(s.tok.cview, 'GET', '/api/baselines/summary');
  assert.equal(sum.status, 200);
  const byCorp = Object.fromEntries(sum.body.corps.map((c) => [c.corpCode, c.items[0]]));
  assert.deepEqual([byCorp.KR.below, byCorp.US.below], [1, 1]);
  const mine = (await t.call(s.tok.kradmin, 'GET', '/api/baselines/summary')).body; // 법인 사용자는 소속 법인만
  assert.deepEqual(mine.corps.map((c) => c.corpCode), ['KR']);

  // 태그 범위로 좁히기 · 끄면 준수 현황에서 빠진다 · 지우기
  const id = b.body.id;
  assert.equal((await t.call(s.tok.admin, 'PUT', `/api/baselines/${id}`, { tagFilter: 'env:prod' })).status, 200);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/baselines`)).body[0].inScope, 2);
  assert.equal((await t.call(s.tok.admin, 'PUT', `/api/baselines/${id}`, { enabled: false })).body.enabled, false);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/baselines`)).body.length, 0);
  assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/baselines/${id}`)).status, 403);
  assert.equal((await t.call(s.tok.admin, 'DELETE', `/api/baselines/${id}`)).status, 200);
  assert.equal((await t.call(s.tok.admin, 'DELETE', `/api/baselines/${id}`)).status, 404);
});

test('질문 칸 — 버전 기준 미달', async () => {
  const b = await t.call(s.tok.admin, 'POST', '/api/baselines', { name: 'ESXi 빌드 기준', field: 'esxiBuild', minimum: '24022510', deviceType: 'esxi_host' });
  assert.equal(b.status, 201);
  const kr = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: '버전 기준 미달 ESXi' })).body;
  assert.equal(kr.topic, 'baselines');
  assert.deepEqual(kr.unknown, []); // '미달' 까지 주제로 알아듣는다
  assert.deepEqual(kr.rows.map((r) => [r.corpCode, r.deviceName, r.value]), [['KR', 'kr-esx-1', '22380479']]); // 법인 사용자는 자기 법인만
  const all = (await t.call(s.tok.cview, 'POST', '/api/ask', { q: '패치 안 된 장비 몇 대' })).body;
  assert.equal(all.topic, 'baselines');
  assert.equal(all.total, 2);
  assert.match(all.text, /버전 기준 미달은 2건입니다/);
  const tagged = (await t.call(s.tok.cview, 'POST', '/api/ask', { q: '구버전 env:prod' })).body;
  assert.deepEqual(tagged.rows.map((r) => r.deviceName), ['kr-esx-1']);
});

test('장비 상세 — 범위에 드는 기준선과 결과', async () => {
  const dev = (name) => t.db.prepare('SELECT id FROM devices WHERE name = ?').get(name).id;
  const d1 = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev('kr-esx-1')}`)).body;
  assert.deepEqual(d1.baselines.map((b) => [b.name, b.status, b.value]), [['ESXi 빌드 기준', 'below', '22380479']]);
  const d3 = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev('kr-esx-3')}`)).body;
  assert.deepEqual(d3.baselines.map((b) => [b.status, b.reason]), [['unknown', '값 없음']]);
});
