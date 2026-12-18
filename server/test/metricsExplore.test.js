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

test('묶음 롤업 = 장비 롤업의 합·최대(모든 칸) · 좁은 판(법인·DC / 종류·법인) = 넓은 표를 다시 묶은 값', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1, krDc2 } = s;
    const devs = [['x1', krDc1, 'server'], ['x2', krDc1, 'esxi_host'], ['x3', krDc2, 'server']];
    const ids = [];
    for (const [n, dc, type] of devs) ids.push((await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: dc.id, type, name: n })).body.id);
    const add = rollupWriter(t.db);
    const at = Math.floor(Date.now() / 3600000) * 3600000 + 1000;
    const meta = (i) => ({ datacenterId: devs[i][1].id, type: devs[i][2] });
    const rep = (cpu, temp, net, state) => ({ state, cpu, memory: cpu === null ? null : cpu + 1, disk: 5, hardware: { maxTempC: temp, powerWatts: temp === null ? null : temp * 10 }, perf: { cpuReadyPct: 1, diskLatencyMs: temp, netMbps: net } });
    add(ids[0], kr.id, rep(10, 40, 100, 'up'), at, meta(0));
    add(ids[1], kr.id, rep(70, null, 5, 'down'), at, meta(1));
    add(ids[2], kr.id, rep(null, 55, null, 'unknown'), at + 1000, meta(2));
    add(ids[0], kr.id, rep(20, 45, 300, 'up'), at + 2000, meta(0));
    // 칸 2개(5분·1시간) × (넓은 표 묶음 3 + 법인·DC 2 + 종류·법인 2)
    assert.equal(add.flush(), 14);
    const cols = ['cpu', 'mem', 'disk', 'temp', 'power', 'rdy', 'lat', 'net'].flatMap((c) => [`${c}_sum`, `${c}_n`, `${c}_max`]).concat(['up_n', 'down_n', 'unknown_n']);
    const agg = cols.map((c) => (c.endsWith('_max') ? `MAX(${c}) AS ${c}` : `SUM(${c}) AS ${c}`)).join(', ');
    for (const res of [300, 3600]) {
      const g = t.db.prepare(`SELECT ${agg} FROM metrics_group WHERE res = ?`).get(res);
      const d = t.db.prepare(`SELECT ${agg} FROM metrics_rollup WHERE res = ?`).get(res);
      for (const c of cols) assert.equal(g[c], d[c], `${res} ${c}`);
    }
    // 좁은 판은 넓은 표를 그 단위로 다시 묶은 것과 모든 열이 같다
    for (const [table, keys] of [['metrics_group_dc', 'res, bucket, corp_id, datacenter_id'], ['metrics_group_type', 'res, bucket, type, corp_id']]) {
      const want = t.db.prepare(`SELECT ${keys}, ${agg} FROM metrics_group GROUP BY ${keys} ORDER BY ${keys}`).all();
      const got = t.db.prepare(`SELECT ${keys}, ${cols.join(', ')} FROM ${table} ORDER BY ${keys}`).all();
      assert.equal(got.length, 4, table);
      assert.deepEqual(got.map((r) => ({ ...r })), want.map((r) => ({ ...r })), table);
    }
    assert.equal(t.db.prepare('SELECT MAX(net_max) AS m FROM metrics_group WHERE res = 300').get().m, 300);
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
    for (const tb of ['metrics_group', 'metrics_group_dc', 'metrics_group_type']) assert.ok(t.db.prepare(`SELECT COUNT(*) n FROM ${tb}`).get().n > 0, tb);
    pruneMetrics(t.db, Date.now() + 40 * 86400000);
    for (const tb of ['metrics_group', 'metrics_group_dc', 'metrics_group_type']) assert.equal(t.db.prepare(`SELECT COUNT(*) n FROM ${tb}`).get().n, 0, tb);
  } finally { await t.close(); }
});

test('좁은 묶음 롤업이 비어 있으면 열 때 넓은 표에서 한 번 채운다(이 표가 생기기 전 기간)', async () => {
  const { openDb } = await import('../src/db.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-bf-'));
  try {
    const file = path.join(dir, 'x.db');
    let db = openDb(file);
    const t = Date.now();
    db.prepare("INSERT INTO corporations (id, code, name, country, region, status, created_at, updated_at) VALUES (1, 'KR', 'k', 'KR', 'a', 'active', ?, ?)").run(t, t);
    const ins = db.prepare('INSERT INTO metrics_group (res, bucket, corp_id, datacenter_id, type, cpu_sum, cpu_n, cpu_max, up_n) VALUES (300, 600, 1, ?, ?, ?, ?, ?, ?)');
    ins.run(7, 'server', 100, 2, 60, 2); ins.run(7, 'esxi_host', 30, 1, 30, 1); ins.run(8, 'server', 10, 1, 10, 1);
    db.close();
    db = openDb(file);
    assert.deepEqual(db.prepare('SELECT datacenter_id, cpu_sum, cpu_n, cpu_max, up_n FROM metrics_group_dc ORDER BY datacenter_id').all().map((r) => ({ ...r })),
      [{ datacenter_id: 7, cpu_sum: 130, cpu_n: 3, cpu_max: 60, up_n: 3 }, { datacenter_id: 8, cpu_sum: 10, cpu_n: 1, cpu_max: 10, up_n: 1 }]);
    assert.deepEqual(db.prepare('SELECT type, cpu_sum, cpu_n, cpu_max FROM metrics_group_type ORDER BY type').all().map((r) => ({ ...r })),
      [{ type: 'esxi_host', cpu_sum: 30, cpu_n: 1, cpu_max: 30 }, { type: 'server', cpu_sum: 110, cpu_n: 3, cpu_max: 60 }]);
    // 이미 채워졌으면 다시 열어도 두 번 더하지 않는다
    db.close();
    db = openDb(file);
    assert.equal(db.prepare('SELECT SUM(cpu_sum) s FROM metrics_group_dc').get().s, 140);
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
