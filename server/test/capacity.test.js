// 용량 한눈에 — 법인별 수(클러스터·데이터스토어·곧 가득 참·스토리지), 은퇴 장비 제외, 범위(법인 사용자는 소속만, 범위 밖 404), days 검사.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('용량 요약·곧 가득 찰 것 — 범위 안에서만', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    const srv = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'kr-srv-01' })).body.id;
    const old = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'kr-srv-old' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const hosts = (mem) => ['a', 'b'].map((n) => ({ name: `esx-${n}`, connection: 'connected', cpuTotal: 50000, cpuUsed: 10000, memTotalMb: 100000, memUsedMb: mem }));
    await fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now(), devices: [{ name: 'kr-vc-01', state: 'up',
        datastores: [{ key: 'ds-1', name: 'ds-full', capacityGb: 100, freeGb: 5, accessible: true }, { key: 'ds-2', name: 'ds-gone', capacityGb: 100, freeGb: 50, accessible: false }, { key: 'ds-3', name: 'ds-ok', capacityGb: 100, freeGb: 60, accessible: true }],
        clusters: [{ key: 'c1', name: 'prod', ha: false, hosts: hosts(60000) }, { key: 'c2', name: 'mgmt', ha: true, hosts: hosts(10000) }] }] }),
    });
    t.db.prepare('INSERT INTO datastore_forecasts (vcenter_id, ds_key, corp_id, current, slope_per_day, r2, days, days_to_full, last_day, updated_at) VALUES (?, ?, ?, 90, 0.5, 0.9, 30, ?, 0, 0)').run(vc, 'ds-3', kr.id, 12);
    const fc = t.db.prepare('INSERT INTO device_forecasts (device_id, corp_id, metric, current, slope_per_day, r2, days, threshold, days_to_threshold, days_to_full, updated_at) VALUES (?, ?, ?, 80, 1, 0.9, 30, NULL, NULL, ?, 0)');
    fc.run(srv, kr.id, 'disk', 10); fc.run(srv, kr.id, 'memory', 50); fc.run(old, kr.id, 'disk', 5);
    await t.call(tok.kradmin, 'PATCH', `/api/corps/${kr.id}/devices/${old}`, { status: 'retired' });

    const sum = (await t.call(tok.admin, 'GET', '/api/capacity/summary')).body;
    const k = sum.corps.find((c) => c.code === 'KR');
    assert.deepEqual(k.clusters, { total: 2, over: 1, tight: 0, single: 0, haOff: 1, overcommit: 0, imbalanced: 0, soon: 0 }); // prod: 2대 × 60% → 120%
    assert.deepEqual(k.datastores, { total: 3, hot: 1, inaccessible: 1, soon: 1 });
    assert.deepEqual(k.forecasts, { soon: 1 }); // 50일 남은 것·은퇴 장비는 빼고
    assert.equal(sum.totals.clusters.over, 1);
    assert.equal(sum.corps.find((c) => c.code === 'US').clusters.total, 0);

    const soon = (await t.call(tok.krview, 'GET', `/api/capacity/soon?corpId=${kr.id}`)).body;
    assert.deepEqual([soon.days, soon.devices.map((f) => [f.deviceName, f.metric]), soon.datastores.map((d) => d.name)], [30, [['kr-srv-01', 'disk']], ['ds-ok']]);
    assert.equal((await t.call(tok.krview, 'GET', '/api/capacity/soon?days=60')).body.devices.length, 2);
    assert.equal((await t.call(tok.krview, 'GET', '/api/capacity/soon?days=0')).status, 400);

    // 범위 — 법인 사용자는 소속 법인만, 범위 밖 법인 지정은 404
    const mine = (await t.call(tok.usadmin, 'GET', '/api/capacity/summary')).body;
    assert.deepEqual(mine.corps.map((c) => c.code), ['US']);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/capacity/summary?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/capacity/soon?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/capacity/summary?corpId=${us.id}`)).status, 404);
  } finally { await t.close(); }
});
