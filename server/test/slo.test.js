import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { sloMath } from '../src/slo/slo.js';

test('sloMath — 가용성·남은 예산·소진 속도·상태', () => {
  assert.equal(sloMath({ up: 0, down: 0 }, 99.9).status, 'no_data');
  let m = sloMath({ up: 9995, down: 5 }, 99.9, { up: 12, down: 0 }, { up: 72, down: 0 });
  assert.equal(m.availability, 99.95); assert.equal(m.budgetRemaining, 0.5); assert.equal(m.burn1h, 0); assert.equal(m.status, 'ok');
  m = sloMath({ up: 9992, down: 8 }, 99.9);
  assert.equal(m.status, 'at_risk'); assert.equal(m.budgetRemaining, 0.2);
  m = sloMath({ up: 9998, down: 2 }, 99.9, { up: 11, down: 1 }, { up: 70, down: 2 });
  assert.equal(m.status, 'at_risk'); // 예산은 남았지만 6시간 소진 속도 ≥ 6
  assert.ok(m.burn6h > 27 && m.burn6h < 28);
  m = sloMath({ up: 980, down: 20 }, 99);
  assert.equal(m.status, 'breached'); assert.equal(m.budgetRemaining, -1);
});

test('SLO — 권한(전 법인=중앙 관리자, 법인=법인 관리자), 범위, 법인별 계산·상세', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const mk = (tok, body) => t.call(tok, 'POST', '/api/slos', body);
    assert.equal((await mk(s.tok.kradmin, { name: '전사', target: 99.9, windowDays: 30 })).status, 403);
    assert.equal((await mk(s.tok.cview, { name: '전사', target: 99.9, windowDays: 30 })).status, 403);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 100, windowDays: 30 })).status, 400);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 99.9, windowDays: 31 })).status, 400);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 99.9, windowDays: 30, tagFilter: 'env:(' })).status, 400);
    const g = await mk(s.tok.admin, { name: '전사 ESXi', target: 99.9, windowDays: 30, deviceTypes: ['esxi_host'] });
    assert.equal(g.status, 201);
    assert.equal((await mk(s.tok.krop, { name: 'KR', corpId: s.kr.id, target: 99, windowDays: 7 })).status, 403);
    assert.equal((await mk(s.tok.usadmin, { name: 'KR', corpId: s.kr.id, target: 99, windowDays: 7 })).status, 404);
    const k = await mk(s.tok.kradmin, { name: 'KR prod', corpId: s.kr.id, target: 99, windowDays: 7, tagFilter: 'env:prod' });
    assert.equal(k.status, 201);

    // 장비·보고: KR esxi 2대(1대는 장애), env:prod 서버 1대
    const dev = async (name, type, tags) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type, name, tags })).body;
    await dev('kr-esx-1', 'esxi_host', []); await dev('kr-esx-2', 'esxi_host', []); await dev('kr-web-1', 'server', ['env:prod']);
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const base = Date.now() - 50 * 60000;
    for (let i = 0; i < 10; i++) {
      await fetch(`${t.base}/api/agent/v1/report`, {
        method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ collectedAt: base + i * 300000, devices: [{ name: 'kr-esx-1', state: 'up' }, { name: 'kr-esx-2', state: i < 2 ? 'down' : 'up' }, { name: 'kr-web-1', state: 'up' }] }),
      });
    }
    const list = (await t.call(s.tok.kradmin, 'GET', '/api/slos')).body;
    const gl = list.find((x) => x.id === g.body.id);
    assert.equal(gl.canEdit, false);
    assert.deepEqual(gl.results.map((r) => r.corpCode), ['KR']); // 법인 사용자는 자기 법인만
    const kr = gl.results[0];
    assert.equal(kr.devices, 2); assert.equal(kr.samples, 20); assert.equal(kr.availability, 90); assert.equal(kr.status, 'breached');
    const kp = list.find((x) => x.id === k.body.id);
    assert.equal(kp.canEdit, true); assert.equal(kp.results[0].devices, 1); assert.equal(kp.results[0].availability, 100); assert.equal(kp.results[0].status, 'ok');
    // 중앙 조회자: 전 법인 SLO 를 모든 법인에 대해
    const cv = (await t.call(s.tok.cview, 'GET', '/api/slos')).body.find((x) => x.id === g.body.id);
    assert.deepEqual(cv.results.map((r) => r.corpCode), ['KR']); // 대상 장비 없는 US 는 빠진다
    await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'esxi_host', name: 'us-esx-1' });
    const cv2 = (await t.call(s.tok.cview, 'GET', '/api/slos')).body.find((x) => x.id === g.body.id);
    assert.deepEqual(cv2.results.map((r) => [r.corpCode, r.status]), [['KR', 'breached'], ['US', 'no_data']]);
    // US 관리자는 KR 법인 SLO 를 못 본다
    assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/slos')).body.some((x) => x.id === k.body.id), false);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/slos/${k.body.id}`)).status, 404);
    // 상세
    const d = (await t.call(s.tok.krview, 'GET', `/api/slos/${g.body.id}?corpId=${s.kr.id}`)).body;
    assert.equal(d.result.contributors[0].name, 'kr-esx-2'); assert.equal(d.result.contributors[0].shareOfErrors, 1);
    assert.ok(d.result.daily.length >= 30 && d.result.daily.some((x) => x.availability === 90));
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/slos/${g.body.id}`)).status, 400);
    // 수정·삭제 권한
    assert.equal((await t.call(s.tok.kradmin, 'PATCH', `/api/slos/${g.body.id}`, { target: 99 })).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'PATCH', `/api/slos/${k.body.id}`, { target: 95 })).body.target, 95);
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/slos/${k.body.id}`)).status, 200);
  } finally { await t.close(); }
});
