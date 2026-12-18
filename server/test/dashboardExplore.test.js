// 대시보드 '묶어 보기' 위젯 — 저장 검증(묶기·법인·데이터센터·종류·태그·개수), 볼 때 범위 재판정(고른 법인을 못 보게 되면 hidden,
// 고르지 않았으면 그때 볼 수 있는 법인만), 위젯 자기 시각 축, 대시보드 한 번 열기의 장비 길 예산 공유.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { widgetData } from '../src/dashboard/dashboards.js';
import { rangeSpec } from '../src/metrics/rollup.js';

test('묶어 보기 위젯 저장·데이터·범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, krDc2, usDc1 } = s;
    const mk = async (corp, dc, tk, type, name, tags) => (await t.call(tk, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name, tags })).body.id;
    await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'kr-esx-a', ['env:prod']);
    await mk(kr, krDc1, tok.kradmin, 'server', 'kr-srv-b', ['env:dev']);
    await mk(kr, krDc2, tok.kradmin, 'server', 'kr-srv-c', []);
    await mk(us, usDc1, tok.usadmin, 'server', 'us-srv-d', ['env:prod']);
    const agent = async (corp) => (await t.call(tok.admin, 'POST', `/api/corps/${corp.id}/agents`, { name: `e-${corp.id}` })).body.token;
    const report = (token, devices, collectedAt) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }) });
    const at = Math.floor((Date.now() - 2 * 3600000) / 300000) * 300000 + 10000;
    await report(await agent(kr), [{ name: 'kr-esx-a', state: 'up', cpu: 10 }, { name: 'kr-srv-b', state: 'up', cpu: 50 }, { name: 'kr-srv-c', state: 'up', cpu: 30 }], at);
    await report(await agent(us), [{ name: 'us-srv-d', state: 'up', cpu: 80 }], at);

    const save = (tk, widgets) => t.call(tk, 'POST', '/api/dashboards', { name: 'x', widgets });
    // 검증 — 다른 법인·데이터센터는 존재 여부를 드러내지 않고 400, 묶기·종류·태그·개수
    for (const w of [
      { by: 'vm' }, { by: 'tag:Env' }, { corpId: us.id }, { datacenterId: usDc1.id }, { corpId: kr.id, datacenterId: usDc1.id },
      { datacenterId: 999999 }, { type: 'toaster' }, { tags: 'env:' }, { top: 9 }, { top: 0 }, { agg: 'p99' }, { metric: 'bogus' },
    ]) assert.equal((await save(tok.krview, [{ kind: 'explore', ...w }])).status, 400, JSON.stringify(w));

    const d = await save(tok.krview, [
      { kind: 'explore', metric: 'cpu', by: 'datacenter', junk: 1 },
      { kind: 'explore', metric: 'cpu', by: 'tag:env', agg: 'max', corpId: kr.id, type: '', top: '3' },
      { kind: 'explore', metric: 'cpu', by: 'device', datacenterId: krDc1.id, corpId: kr.id },
    ]);
    assert.equal(d.status, 201);
    assert.deepEqual(d.body.widgets[0], { kind: 'explore', title: '', metric: 'cpu', by: 'datacenter', agg: 'avg', corpId: null, datacenterId: null, type: '', tags: '', top: 8 });
    assert.equal(d.body.widgets[1].top, 3);

    const data = (await t.call(tok.krview, 'GET', `/api/dashboards/${d.body.id}/data`)).body;
    const [w0, w1, w2] = data.widgets;
    // 법인 사용자 — 고르지 않아도 자기 법인만(US 없음)
    assert.equal(w0.source, 'group');
    assert.deepEqual(w0.series.map((x) => x.label), ['KR › ICN1', 'KR › PUS1']);
    assert.ok(Array.isArray(w0.t) && w0.t.length === w0.series[0].values.length);
    assert.equal(w0.resolutionSec, 300);
    const i = w0.t.indexOf(Math.floor(at / 300000) * 300000);
    assert.ok(i >= 0);
    assert.deepEqual(w0.series.map((x) => x.values[i]), [30, 30]); // ICN1 (10+50)/2 · PUS1 30
    assert.deepEqual(w0.series.map((x) => x.slot), [0, 1]);
    assert.equal(w1.source, 'device');
    assert.deepEqual(w1.series.map((x) => [x.label, x.values[i]]), [['(없음)', 30], ['dev', 50], ['prod', 10]]);
    assert.deepEqual(w2.series.map((x) => x.label), ['kr-esx-a', 'kr-srv-b']);
    assert.deepEqual([w0.scope, w1.scope, w2.scope], [null, 'KR', 'KR › ICN1']);
    assert.ok(!JSON.stringify(data).includes('us-srv-d') && !JSON.stringify(data).includes('"US'));

    // 중앙 조회자 — 고르지 않으면 전 법인
    const c = await save(tok.cview, [{ kind: 'explore', metric: 'cpu', by: 'corp' }]);
    const cd = (await t.call(tok.cview, 'GET', `/api/dashboards/${c.body.id}/data`)).body;
    assert.deepEqual(cd.widgets[0].series.map((x) => [x.label, x.values[i]]), [['KR', 30], ['US', 80]]);
    assert.equal(cd.widgets[0].deviceCount, 4);

    // 소속이 KR → US 로 바뀌면: 고른 법인(KR) 위젯은 hidden, 고르지 않은 위젯은 이제 US 만
    const krview = (await t.call(tok.admin, 'GET', '/api/users')).body.find((x) => x.username === 'krview');
    await t.call(tok.admin, 'PUT', `/api/users/${krview.id}/memberships`, { memberships: [{ corpId: us.id, role: 'corp_viewer' }] });
    const after = (await t.call(tok.krview, 'GET', `/api/dashboards/${d.body.id}/data`)).body;
    assert.deepEqual(after.widgets[0].series.map((x) => x.label), ['US › IAD1']);
    for (const w of [after.widgets[1], after.widgets[2]]) { assert.equal(w.hidden, 1); assert.deepEqual(w.series, []); assert.equal(w.scope, undefined); }
    assert.ok(!JSON.stringify(after).includes('kr-'));
  } finally { await t.close(); }
});

test('대시보드 한 번 열기의 장비 길 예산을 위젯이 나눠 쓴다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    for (const n of ['a', 'b', 'c']) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: n });
    const user = { id: 1, globalRole: 'central_viewer', memberships: [] };
    const spec = rangeSpec('1h');
    const w = { kind: 'explore', title: '', metric: 'cpu', by: 'device', agg: 'avg', corpId: null, datacenterId: null, type: '', tags: '', top: 8 };
    const cells = 3 * spec.buckets;
    const ctx = { budget: cells * 2 - 1 };
    const r1 = widgetData(t.db, user, w, spec, ctx);
    assert.equal(r1.error, undefined);
    assert.equal(ctx.budget, cells - 1);
    // 남은 예산으로는 같은 위젯을 못 그린다 — 1시간 칸으로 바꿔 그린다(1h 범위는 1칸)
    const r2 = widgetData(t.db, user, w, spec, ctx);
    assert.equal(r2.coarsened, true);
    assert.equal(r2.resolutionSec, 3600);
    // 바닥나면 그리지 않고 이유를 적는다(값·이름 없음)
    const r3 = widgetData(t.db, user, w, spec, { budget: 0 });
    assert.match(r3.error, /장비 3대/);
    assert.deepEqual(r3.series, []);
    // 법인·데이터센터·종류 묶기는 예산을 쓰지 않는다
    const g = { budget: 1 };
    assert.equal(widgetData(t.db, user, { ...w, by: 'corp' }, spec, g).source, 'group');
    assert.equal(g.budget, 1);
  } finally { await t.close(); }
});
