import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { namePrefix, modeOf, literalPrefix, nameCandidates, suggestFixes } from '../src/policy/suggest.js';

test('이름 앞부분·최빈값·정규식 앞머리', () => {
  assert.equal(namePrefix('kr-esx-r12-3'), 'kr-esx-r12');
  assert.equal(namePrefix('web01'), 'web');
  assert.equal(namePrefix('db01'), null); // 너무 짧은 앞부분은 쓰지 않는다
  assert.equal(namePrefix('core'), null);
  assert.deepEqual(modeOf(['a', 'a', 'b']).value, 'a');
  assert.equal(modeOf(['a']), null); // 지지 1대는 부족
  assert.equal(modeOf(['a', 'a', 'b', 'b']), null); // 동률
  assert.equal(modeOf(['a', 'a', 'b', 'c']), null); // 50% < 60%
  assert.equal(literalPrefix('^KR-[A-Z0-9-]+$'), 'KR-');
  assert.equal(literalPrefix('^KR\\-X+'), 'KR-');
  assert.equal(literalPrefix('[a-z]+'), '');
  assert.equal(nameCandidates('esx_01', '^KR-[A-Z0-9-]+$')[0], 'KR-ESX-01'); // 앞머리 바꿔 끼우기(KR-01)는 마지막 후보
  assert.equal(nameCandidates('us-esx-01', '^KR-[A-Z0-9-]+$').at(-1), 'KR-ESX-01');
  assert.deepEqual(nameCandidates('kr-esx-01', '^KR-[A-Z0-9-]+$'), ['KR-ESX-01']);
});

test('제안 — 관측값 우선, 고유 값은 이웃에서 빌리지 않고, 가까운 이웃의 최빈 태그', () => {
  const d = (id, name, extra = {}) => ({ id, name, type: 'server', datacenterId: 1, owner: '', serial: '', vendor: '', model: '', mgmtAddress: '', tags: [], hardware: null, ...extra });
  const devices = [
    d(1, 'web-1', { owner: '김', tags: ['env:prod'] }),
    d(2, 'web-2', { owner: '김', tags: ['env:prod'] }),
    d(3, 'web-3', { hardware: { manufacturer: 'Dell Inc.', serial: 'SN3' } }),
    d(4, 'db-1', { owner: '이', tags: ['env:dev'] }),
  ];
  const p = { id: 9, name: '필수', type: 'required_fields', enforcement: 'audit', enabled: true, rules: { fields: ['owner', 'serial', 'vendor'], tagKeys: ['env'] } };
  const s = suggestFixes(devices, [p]).filter((x) => x.deviceId === 3);
  const by = Object.fromEntries(s.map((x) => [x.field, x]));
  assert.equal(by.serial.value, 'SN3');
  assert.equal(by.serial.confidence, 'high');
  assert.equal(by.vendor.value, 'Dell Inc.');
  assert.equal(by.owner.value, '김');
  assert.equal(by.owner.confidence, 'high');
  assert.equal(by.tag.value, 'env:prod');
  // db-1 은 serial 이 없고 관측값도 없다 → serial 제안 없음(이웃의 시리얼을 빌리지 않는다)
  assert.ok(!suggestFixes(devices, [p]).some((x) => x.deviceId === 4 && x.field === 'serial'));
});

let t; let s;
const base = () => `/api/corps/${s.kr.id}`;
before(async () => {
  t = await startServer(); s = await seed(t);
  for (const [name, extra] of [['esx-a-1', { owner: '박', tags: 'rack:r1' }], ['esx-a-2', { owner: '박', tags: 'rack:r1' }], ['esx-a-3', {}], ['KR-OK-1', { owner: '최', tags: 'rack:r9' }]]) {
    const r = await t.call(s.tok.kradmin, 'POST', `${base()}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, ...extra });
    assert.equal(r.status, 201);
  }
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '담당자·랙 필수', type: 'required_fields', enforcement: 'audit', rules: { fields: ['owner'], tagKeys: ['rack'] } });
  await t.call(s.tok.admin, 'POST', '/api/policies', { name: '이름 규칙', type: 'naming', enforcement: 'audit', rules: { pattern: '^KR-[A-Z0-9-]+$' } });
});
after(async () => { await t.close(); });

test('API — 조회는 중앙도 되지만 적용은 법인 관리자·운영자만, 적용 후 위반이 줄어든다', async () => {
  const g = await t.call(s.tok.admin, 'GET', `${base()}/fix-suggestions`);
  assert.equal(g.status, 200);
  assert.equal(g.body.canApply, false);
  const own = g.body.suggestions.filter((x) => x.deviceName === 'esx-a-3');
  assert.deepEqual(own.map((x) => [x.field, x.value]).sort(), [['name', 'KR-ESX-A-3'], ['owner', '박'], ['tag', 'rack:r1']]);
  assert.equal((await t.call(s.tok.admin, 'POST', `${base()}/fix-suggestions/apply`, { keys: [own[0].key] })).status, 403);
  assert.equal((await t.call(s.tok.krview, 'POST', `${base()}/fix-suggestions/apply`, { keys: [own[0].key] })).status, 403);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `${base()}/fix-suggestions`)).status, 404);

  const r = await t.call(s.tok.krop, 'POST', `${base()}/fix-suggestions/apply`, { keys: [...own.map((x) => x.key), 'bogus|owner|x'] });
  assert.equal(r.status, 200);
  assert.equal(r.body.applied.length, 1);
  assert.equal(r.body.stale, 1);
  const dev = t.db.prepare("SELECT name, owner, tags FROM devices WHERE name = 'KR-ESX-A-3'").get();
  assert.deepEqual({ ...dev }, { name: 'KR-ESX-A-3', owner: '박', tags: 'rack:r1' });
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'device.fix_applied'").get());
  // 같은 키를 다시 보내면 이미 고쳐져 제안이 없으므로 아무것도 바뀌지 않는다
  const again = await t.call(s.tok.krop, 'POST', `${base()}/fix-suggestions/apply`, { keys: own.map((x) => x.key) });
  assert.equal(again.body.applied.length, 0);
  assert.equal(again.body.stale, 3);
  assert.equal((await t.call(s.tok.krop, 'POST', `${base()}/fix-suggestions/apply`, { keys: [] })).status, 400);
});
