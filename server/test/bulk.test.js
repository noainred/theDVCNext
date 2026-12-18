// 장비 일괄 수정 — 권한·범위(다른 법인 id 섞이면 404)·검증·태그 더하기/빼기(key:*)·강제 정책 위반이면 하나도 안 바꿈·바뀌지 않는 장비는 쓰지 않음.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('일괄 수정', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, tags) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, tags })).body;
    const a = await mk('kr-a', 'env:dev team:x');
    const b = await mk('kr-b', 'env:prod');
    const c = await mk('kr-c', '');
    const us = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-a' })).body;
    const url = `/api/corps/${s.kr.id}/devices/bulk`;
    const call = (tok, body) => t.call(tok, 'POST', url, body);

    assert.equal((await call(s.tok.krview, { ids: [a.id], status: 'maintenance' })).status, 403);
    assert.equal((await call(s.tok.admin, { ids: [a.id], status: 'maintenance' })).status, 403); // 중앙 관리자도 소속이 없으면 쓰기 불가
    assert.equal((await call(s.tok.usadmin, { ids: [a.id], status: 'maintenance' })).status, 404);
    assert.equal((await call(s.tok.krop, { ids: [a.id, us.id], status: 'maintenance' })).status, 404); // 다른 법인 장비가 섞임
    assert.equal((await call(s.tok.krop, { ids: [], status: 'maintenance' })).status, 400);
    assert.equal((await call(s.tok.krop, { ids: [a.id] })).status, 400); // 바꿀 내용 없음
    assert.equal((await call(s.tok.krop, { ids: [a.id], status: 'gone' })).status, 400);
    assert.equal((await call(s.tok.krop, { ids: [a.id], datacenterId: s.usDc1.id })).status, 400); // 다른 법인 데이터센터
    assert.equal((await call(s.tok.krop, { ids: [a.id], addTags: ['env:qa'], removeTags: ['env:*'] })).status, 400); // 더하면서 빼기
    assert.equal((await call(s.tok.krop, { ids: [a.id], addTags: ['Bad Tag!'] })).status, 400);
    assert.equal((await call(s.tok.krop, { ids: Array.from({ length: 1001 }, (_, i) => i + 1), status: 'active' })).status, 400);

    // 태그: env:* 전부 빼고 role:web 더하기, 담당자·데이터센터·상태 함께
    let r = await call(s.tok.krop, { ids: [a.id, b.id, c.id, a.id], removeTags: ['env:*'], addTags: ['role:web'], owner: '인프라팀', datacenterId: s.krDc2.id, status: 'maintenance' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { updated: 3, unchanged: 0, policyWarnings: 0 });
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const by = Object.fromEntries(list.map((d) => [d.name, d]));
    assert.deepEqual(by['kr-a'].tags, ['role:web', 'team:x']);
    assert.deepEqual(by['kr-b'].tags, ['role:web']);
    assert.equal(by['kr-c'].owner, '인프라팀'); assert.equal(by['kr-c'].datacenterId, s.krDc2.id); assert.equal(by['kr-c'].status, 'maintenance');
    // 같은 내용 다시 → 하나도 안 씀
    r = await call(s.tok.krop, { ids: [a.id, b.id], status: 'maintenance' });
    assert.deepEqual(r.body, { updated: 0, unchanged: 2, policyWarnings: 0 });

    // 강제 정책: env 태그 필수 → env 를 빼면 셋 다 위반 → 422, 하나도 안 바뀜
    await call(s.tok.krop, { ids: [a.id, b.id, c.id], addTags: ['env:prod'] });
    const p = await t.call(s.tok.admin, 'POST', '/api/policies', { name: 'env 필수', type: 'required_fields', enforcement: 'enforce', rules: { tagKeys: ['env'] }, targetAll: true });
    assert.equal(p.status, 201, JSON.stringify(p.body));
    r = await call(s.tok.krop, { ids: [a.id, b.id], removeTags: ['env:prod'], owner: '' });
    assert.equal(r.status, 422); assert.match(r.body.message, /kr-a, kr-b/);
    const after = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    assert.ok(after.filter((d) => d.name !== 'kr-c').every((d) => d.tags.includes('env:prod') && d.owner === '인프라팀'));
    const audit = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'device.bulk_update'").get().n;
    assert.equal(audit, 2); // 실제로 바꾼 2번만 — 0건 갱신·거부는 남기지 않음
  } finally { await t.close(); }
});
