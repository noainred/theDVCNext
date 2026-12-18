// 사용자 정의 대시보드 — 개인 소유(남의 것 404) · 저장 때 범위 검사 · 볼 때 다시 판정(소속이 빠지면 이름·값 없이 수만) ·
// 장비 겹쳐 보기 값 · 법인 평균/최대 · 상한 · API 키 사용자 불가.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { MAX_SERIES, MAX_WIDGETS } from '../src/dashboard/dashboards.js';

test('대시보드 저장·데이터·범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = async (tok, corp, dc, name, tags = []) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name, tags })).body;
    const a = await dev(s.tok.kradmin, s.kr, s.krDc1, 'kr-a', ['env:prod']);
    const b = await dev(s.tok.kradmin, s.kr, s.krDc1, 'kr-b', ['env:dev']);
    const u = await dev(s.tok.usadmin, s.us, s.usDc1, 'us-a');
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const base = Math.floor(Date.now() / 300000) * 300000 - 240000;
    const r = await fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: base, devices: [{ name: 'kr-a', state: 'up', cpu: 40 }, { name: 'kr-b', state: 'up', cpu: 80 }] }),
    });
    assert.equal(r.status, 200);

    // 법인 사용자는 다른 법인 장비·법인을 넣을 수 없다(존재 여부도 같은 문구)
    const mk = (tok, body) => t.call(tok, 'POST', '/api/dashboards', body);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'devices', metric: 'cpu', deviceIds: [u.id] }] })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'devices', metric: 'cpu', deviceIds: [999999] }] })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'corp', metric: 'cpu', corpId: s.us.id }] })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'devices', metric: 'bogus', deviceIds: [a.id] }] })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'devices', metric: 'cpu', deviceIds: Array.from({ length: MAX_SERIES + 1 }, (_, i) => i + 1) }] })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: Array.from({ length: MAX_WIDGETS + 1 }, () => ({ kind: 'corp', corpId: s.kr.id })) })).status, 400);
    assert.equal((await mk(s.tok.krview, { name: 'x', widgets: [{ kind: 'corp', corpId: s.kr.id, tags: 'env:' }] })).status, 400);

    const d = await mk(s.tok.krview, {
      name: 'KR CPU', range: '6h', extra: 1,
      widgets: [
        { kind: 'devices', title: '두 대', metric: 'cpu', deviceIds: [a.id, b.id, a.id], junk: 'x' },
        { kind: 'corp', metric: 'cpu', corpId: s.kr.id, tags: 'env:prod' },
      ],
    });
    assert.equal(d.status, 201);
    assert.deepEqual(d.body.widgets[0], { kind: 'devices', title: '두 대', metric: 'cpu', deviceIds: [a.id, b.id] });

    const data = (await t.call(s.tok.krview, 'GET', `/api/dashboards/${d.body.id}/data`)).body;
    assert.equal(data.range, '6h');
    const w0 = data.widgets[0];
    assert.equal(w0.unit, '%');
    assert.deepEqual(w0.series.map((x) => x.label), ['kr-a', 'kr-b']);
    const i = data.t.indexOf(Math.floor(base / 300000) * 300000);
    assert.ok(i >= 0);
    assert.equal(w0.series[0].values.length, data.t.length);
    assert.deepEqual([w0.series[0].values[i], w0.series[1].values[i]], [40, 80]);
    assert.equal(w0.series[0].values[0], null); // 값이 없는 칸은 0 이 아니라 null
    const w1 = data.widgets[1];
    assert.equal(w1.deviceCount, 1);
    assert.deepEqual([w1.series[0].values[i], w1.series[1].values[i]], [40, 40]); // env:prod = kr-a 만

    // 남의 대시보드는 404 — 같은 법인 사람도
    for (const m of ['GET', 'PUT', 'DELETE']) assert.equal((await t.call(s.tok.kradmin, m, `/api/dashboards/${d.body.id}`, m === 'PUT' ? { name: 'y' } : undefined)).status, 404, m);
    assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/dashboards/${d.body.id}/data`)).status, 404);
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/dashboards/${d.body.id}/data?range=2y`)).status, 400);

    // 수정 — 위젯을 안 보내면 유지
    const p = await t.call(s.tok.krview, 'PUT', `/api/dashboards/${d.body.id}`, { name: '이름 바꿈', range: '24h' });
    assert.equal(p.body.name, '이름 바꿈');
    assert.equal(p.body.widgets.length, 2);

    // 소속이 빠지면 저장은 남아도 이름·값은 나가지 않는다
    const krview = (await t.call(s.tok.admin, 'GET', '/api/users')).body.find((x) => x.username === 'krview');
    await t.call(s.tok.admin, 'PUT', `/api/users/${krview.id}/memberships`, { memberships: [{ corpId: s.us.id, role: 'corp_viewer' }] });
    const after = (await t.call(s.tok.krview, 'GET', `/api/dashboards/${d.body.id}/data`)).body;
    assert.deepEqual(after.widgets[0].series, []);
    assert.equal(after.widgets[0].hidden, 2);
    assert.deepEqual(after.widgets[1].series, []);
    assert.equal(after.widgets[1].hidden, 1);
    assert.ok(!JSON.stringify(after).includes('kr-a'));

    // 중앙 조회자는 여러 법인 장비를 한 위젯에
    const c = await mk(s.tok.cview, { name: '전 법인', widgets: [{ kind: 'devices', metric: 'memory', deviceIds: [a.id, u.id] }] });
    assert.equal(c.status, 201);
    const cd = (await t.call(s.tok.cview, 'GET', `/api/dashboards/${c.body.id}/data`)).body;
    assert.deepEqual(cd.widgets[0].series.map((x) => x.sub), ['KR', 'US']);
    // 지운 장비는 missing 으로
    assert.equal((await t.call(s.tok.usadmin, 'DELETE', `/api/corps/${s.us.id}/devices/${u.id}`)).status, 200);
    const cd2 = (await t.call(s.tok.cview, 'GET', `/api/dashboards/${c.body.id}/data`)).body;
    assert.equal(cd2.widgets[0].missing, 1);

    assert.equal((await t.call(s.tok.cview, 'DELETE', `/api/dashboards/${c.body.id}`)).status, 200);
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/dashboards')).body.length, 0);
    assert.equal((await t.call(null, 'GET', '/api/dashboards')).status, 401);
  } finally { await t.close(); }
});
