// 장비 상태 지도 — 범위(법인 사용자는 자기 법인만, 남의 법인 corpId 404) · 값은 최신 보고 · 장애/미보고는 값 null · 임계·초과 수 · 태그 필터.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('장비 상태 지도', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (tok, corp, dc, name, tags = []) => t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'esxi_host', name, tags });
    await dev(s.tok.kradmin, s.kr, s.krDc1, 'kr-a', ['env:prod']);
    await dev(s.tok.kradmin, s.kr, s.krDc2, 'kr-b', ['env:dev']);
    await dev(s.tok.kradmin, s.kr, s.krDc2, 'kr-c');
    await dev(s.tok.usadmin, s.us, s.usDc1, 'us-a');
    await t.call(s.tok.admin, 'POST', '/api/policies', { name: '감시', type: 'monitoring', rules: { pollIntervalSec: 300, thresholds: { cpu: 80 } } });
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    await fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now(), devices: [{ name: 'kr-a', state: 'up', cpu: 91.26 }, { name: 'kr-b', state: 'down', cpu: 10 }] }),
    });

    const all = (await t.call(s.tok.cview, 'GET', '/api/hostmap')).body;
    assert.equal(all.metric, 'cpu');
    assert.deepEqual(all.corps.map((c) => c.code), ['KR', 'US']);
    const by = Object.fromEntries(all.devices.map((d) => [d.n, d]));
    assert.deepEqual([by['kr-a'].v, by['kr-a'].th, by['kr-a'].b, by['kr-a'].s, by['kr-a'].dc], [91.3, 80, 1, 'up', 'ICN1']);
    assert.deepEqual([by['kr-b'].v, by['kr-b'].s], [null, 'down']); // 장애 장비의 값은 칠하지 않는다
    assert.deepEqual([by['kr-c'].v, by['kr-c'].s], [null, 'unreported']);

    const kr = (await t.call(s.tok.krview, 'GET', '/api/hostmap')).body;
    assert.deepEqual(kr.corps.map((c) => c.code), ['KR']);
    assert.ok(!kr.devices.some((d) => d.n === 'us-a'));
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/hostmap?corpId=${s.us.id}`)).status, 404);

    assert.deepEqual((await t.call(s.tok.cview, 'GET', '/api/hostmap?tags=env:prod')).body.devices.map((d) => d.n), ['kr-a']);
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/hostmap?metric=memory')).body.devices.find((d) => d.n === 'kr-a').v, null);
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/hostmap?metric=bogus')).status, 400);
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/hostmap?type=bogus')).status, 400);
    assert.equal((await t.call(s.tok.cview, 'GET', `/api/hostmap?corpId=${s.us.id}&type=esxi_host`)).body.devices.length, 1);
    assert.equal((await t.call(null, 'GET', '/api/hostmap')).status, 401);
  } finally { await t.close(); }
});
