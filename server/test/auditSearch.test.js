// 감사 로그 검색·내보내기 — 조건(q·user·action 접두·기간)·커서 페이지·CSV(수식 주입 방지)·권한(전 법인=중앙 관리자, 법인=법인 관리자·중앙 관리자).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('감사 로그 검색과 CSV', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    for (let i = 0; i < 5; i++) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: `kr-a${i}` });
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: '=cmd' });
    await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-a1' });

    // 전 법인 — 중앙 관리자만
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/audit')).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/audit')).status, 403);
    let r = (await t.call(s.tok.admin, 'GET', '/api/audit?action=device.&limit=3')).body;
    assert.equal(r.rows.length, 3); assert.ok(r.nextBefore);
    assert.ok(r.rows.every((x) => x.action.startsWith('device.')));
    assert.equal(r.rows[0].target, 'us-a1'); assert.equal(r.rows[0].corp_code, 'US');
    const p2 = (await t.call(s.tok.admin, 'GET', `/api/audit?action=device.&limit=3&before=${r.nextBefore}`)).body;
    assert.deepEqual(p2.rows.map((x) => x.target), ['kr-a3', 'kr-a2', 'kr-a1']);
    r = (await t.call(s.tok.admin, 'GET', '/api/audit?q=a3')).body;
    assert.deepEqual(r.rows.map((x) => x.target), ['kr-a3']); assert.equal(r.nextBefore, null);
    assert.equal((await t.call(s.tok.admin, 'GET', '/api/audit?q=%25')).body.rows.length, 0); // % 는 글자 그대로
    assert.ok((await t.call(s.tok.admin, 'GET', '/api/audit?user=kr.admin')).body.rows.every((x) => x.username === 'kr.admin'));
    assert.equal((await t.call(s.tok.admin, 'GET', `/api/audit?from=${Date.now() + 60000}`)).body.rows.length, 0);
    for (const bad of ['action=DROP', 'from=abc', 'before=-1']) assert.equal((await t.call(s.tok.admin, 'GET', `/api/audit?${bad}`)).status, 400, bad);

    // 법인 — 법인 관리자·중앙 관리자, 다른 법인은 404, 운영자 403
    assert.equal((await t.call(s.tok.krop, 'GET', `/api/corps/${s.kr.id}/audit`)).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/audit`)).status, 404);
    r = (await t.call(s.tok.kradmin, 'GET', `/api/corps/${s.kr.id}/audit?action=device.create`)).body;
    assert.equal(r.rows.length, 6); assert.ok(r.rows.every((x) => x.corp_code === 'KR'));

    // CSV
    const csv = async (path, tok) => { const res = await fetch(`${t.base}${path}`, { headers: { authorization: `Bearer ${tok}` } }); return { status: res.status, text: await res.text(), cd: res.headers.get('content-disposition') }; };
    let c = await csv(`/api/corps/${s.kr.id}/audit/export.csv?action=device.`, s.tok.kradmin);
    assert.equal(c.status, 200); assert.match(c.cd, /audit-KR\.csv/);
    const lines = c.text.replace(/^\uFEFF/, '').trim().split(/\r\n/);
    assert.equal(lines[0], 'ts_utc,user,corp,action,target,detail');
    assert.equal(lines.length, 7);
    assert.ok(lines.some((l) => l.includes(",'=cmd,")), '수식 주입 방지');
    assert.ok(!c.text.includes('us-a1'));
    assert.equal((await csv(`/api/corps/${s.kr.id}/audit/export.csv`, s.tok.krview)).status, 403);
    assert.equal((await csv('/api/audit/export.csv', s.tok.kradmin)).status, 403);
    c = await csv('/api/audit/export.csv?q=us-a1', s.tok.admin);
    assert.equal(c.text.trim().split(/\r\n/).length, 2);
  } finally { await t.close(); }
});
