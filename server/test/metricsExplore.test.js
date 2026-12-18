// 지표 탐색 — 묶음 롤업(가중 평균·최대), 묶기(법인·데이터센터·종류·태그·장비), 범위(다른 법인 404), 장비 길 예산(1시간 칸으로 바꿈·거절), 검증, 정리.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { explore, parseBy } from '../src/metrics/explore.js';
import { pruneMetrics, rollupWriter } from '../src/metrics/rollup.js';

test('parseBy', () => {
  assert.deepEqual(parseBy('corp'), { kind: 'corp' });
  assert.deepEqual(parseBy('tag:env'), { kind: 'tag', key: 'env' });
  for (const b of ['tag:', 'tag:Env', 'tags:env', 'vm', 'tag:a b']) assert.equal(parseBy(b), null, b);
});

test('묶음 롤업 = 장비 롤업의 합·최대(모든 칸)', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const ids = [];
    for (const n of ['x1', 'x2', 'x3']) ids.push((await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: n })).body.id);
    const add = rollupWriter(t.db);
    const at = Math.floor(Date.now() / 3600000) * 3600000 + 1000;
    const meta = { datacenterId: krDc1.id, type: 'server' };
    const rep = (cpu, temp, net, state) => ({ state, cpu, memory: cpu === null ? null : cpu + 1, disk: 5, hardware: { maxTempC: temp, powerWatts: temp === null ? null : temp * 10 }, perf: { cpuReadyPct: 1, diskLatencyMs: temp, netMbps: net } });
    add(ids[0], kr.id, rep(10, 40, 100, 'up'), at, meta);
    add(ids[1], kr.id, rep(70, null, 5, 'down'), at, meta);
    add(ids[2], kr.id, rep(null, 55, null, 'unknown'), at + 1000, meta);
    add(ids[0], kr.id, rep(20, 45, 300, 'up'), at + 2000, meta);
    assert.equal(add.flush(), 2); // 5분·1시간 칸 하나씩
    const cols = ['cpu', 'mem', 'disk', 'temp', 'power', 'rdy', 'lat', 'net'].flatMap((c) => [`${c}_sum`, `${c}_n`, `${c}_max`]).concat(['up_n', 'down_n', 'unknown_n']);
    for (const res of [300, 3600]) {
      const g = t.db.prepare('SELECT * FROM metrics_group WHERE res = ?').get(res);
      const d = t.db.prepare(`SELECT ${cols.map((c) => (c.endsWith('_max') ? `MAX(${c}) AS ${c}` : `SUM(${c}) AS ${c}`)).join(', ')} FROM metrics_rollup WHERE res = ?`).get(res);
      for (const c of cols) assert.equal(g[c], d[c], `${res} ${c}`);
    }
    assert.equal(t.db.prepare('SELECT temp_max, net_max, cpu_max FROM metrics_group WHERE res = 300').get().net_max, 300);
  } finally { await t.close(); }
});

test('묶어 보기 · 범위 · 예산 · 검증', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, krDc2, usDc1 } = s;
    const mk = async (corp, dc, tk, type, name, tags) => (await t.call(tk, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name, tags })).body.id;
    const a = await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'kr-esx-a', ['env:prod']);
    await mk(kr, krDc1, tok.kradmin, 'server', 'kr-srv-b', ['env:dev']);
    await mk(kr, krDc2, tok.kradmin, 'server', 'kr-srv-c', []);
    await mk(us, usDc1, tok.usadmin, 'server', 'us-srv-d', ['env:prod']);
    const agent = async (corp) => (await t.call(tok.admin, 'POST', `/api/corps/${corp.id}/agents`, { name: `e-${corp.id}` })).body.token;
    const krTok = await agent(kr); const usTok = await agent(us);
    const report = (token, devices, collectedAt) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }) }).then((r) => r.json());
    const at1 = Math.floor((Date.now() - 3 * 3600000) / 300000) * 300000 + 10000; const at2 = at1 + 60000;
    await report(krTok, [{ name: 'kr-esx-a', state: 'up', cpu: 10 }, { name: 'kr-srv-b', state: 'up', cpu: 50 }, { name: 'kr-srv-c', state: 'up', cpu: null }], at1);
    await report(krTok, [{ name: 'kr-esx-a', state: 'up', cpu: 30 }], at2);
    await report(usTok, [{ name: 'us-srv-d', state: 'up', cpu: 80 }], at1);
    const ex = async (tk, qs) => t.call(tk, 'GET', `/api/metrics/explore?${qs}`);

    // 법인별 — 묶음 표, 가중 평균((10+30+50)/3), 최대, 장비 수, 값 높은 순
    let r = (await ex(tok.cview, 'by=corp')).body;
    assert.equal(r.source, 'group');
    assert.deepEqual(r.groups.map((g) => [g.label, g.avg, g.max, g.devices, g.samples]), [['US', 80, 80, 1, 1], ['KR', 30, 50, 3, 3]]);
    assert.equal(r.series.length, 2);
    assert.deepEqual(r.series.map((x) => x.label), ['KR', 'US']); // 색 자리는 이름순
    assert.equal(r.series[0].values.filter((v) => v !== null).length, 1);
    assert.equal(r.t.length, r.series[0].values.length);
    // 법인 사용자는 자기 법인만, 다른 법인 지정은 404
    r = (await ex(tok.krview, 'by=corp')).body;
    assert.deepEqual(r.groups.map((g) => g.label), ['KR']);
    assert.equal((await ex(tok.krview, `corpId=${us.id}`)).status, 404);
    assert.equal((await ex(tok.krview, `datacenterId=${usDc1.id}`)).status, 404);
    // 데이터센터·종류별
    r = (await ex(tok.cview, `by=datacenter&corpId=${kr.id}`)).body;
    assert.deepEqual(r.groups.map((g) => [g.label, g.avg, g.devices]), [['KR › ICN1', 30, 2], ['KR › PUS1', null, 1]]);
    r = (await ex(tok.cview, 'by=type&agg=max')).body;
    assert.deepEqual(r.groups.map((g) => [g.label, g.max]), [['server', 80], ['esxi_host', 30]]);
    // 태그 값·장비별 — 장비 길
    r = (await ex(tok.cview, 'by=tag:env')).body;
    assert.equal(r.source, 'device');
    assert.deepEqual(r.groups.map((g) => [g.label, g.avg, g.devices, g.tag]), [['dev', 50, 1, 'env:dev'], ['prod', 40, 2, 'env:prod'], ['(없음)', null, 1, null]]);
    r = (await ex(tok.cview, `by=device&corpId=${kr.id}&top=1`)).body;
    assert.deepEqual([r.groups[0].label, r.groups.length, r.series.length], ['kr-srv-b', 3, 1]);
    r = (await ex(tok.cview, 'by=corp&tags=env:prod')).body; // 태그로 거르면 장비 길
    assert.deepEqual([r.source, r.groups.map((g) => [g.label, g.avg])], ['device', [['US', 80], ['KR', 20]]]);
    r = (await ex(tok.cview, `by=device&datacenterId=${krDc1.id}&type=esxi_host`)).body;
    assert.deepEqual(r.groups.map((g) => [g.label, g.deviceId]), [['kr-esx-a', a]]);

    // 예산 — 넘으면 1시간 칸, 그래도 넘으면 거절
    const base = { metric: 'cpu', by: { kind: 'device' }, range: '24h', agg: 'avg', corpIds: [kr.id], tagTerms: [], top: 8 };
    r = explore(t.db, { ...base, budget: 100 });
    assert.deepEqual([r.coarsened, r.resolutionSec, r.groups[0].label], [true, 3600, 'kr-srv-b']);
    assert.ok(explore(t.db, { ...base, budget: 5 }).tooWide);

    // 검증
    for (const qs of ['metric=foo', 'by=tag:BAD', 'by=vm', 'range=2d', 'agg=sum', 'type=router', 'top=9', 'top=0', 'tags=((']) {
      assert.equal((await ex(tok.cview, qs)).status, 400, qs);
    }
    // 보관 기간이 지나면 묶음 표도 정리
    assert.ok(t.db.prepare('SELECT COUNT(*) n FROM metrics_group').get().n > 0);
    pruneMetrics(t.db, Date.now() + 40 * 86400000);
    assert.equal(t.db.prepare('SELECT COUNT(*) n FROM metrics_group').get().n, 0);
  } finally { await t.close(); }
});
