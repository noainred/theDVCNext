// 클러스터 ESXi 빌드 섞임 — 새것부터 묶음, 모름 따로, 마지막 빌드 변경이 7일 안이면 '진행 중'(info), 아니면·기록 없으면 '멈춤'(warn).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { buildMixOf, cmpBuild } from '../src/cluster/builds.js';

const DAY = 86400000;

test('buildMixOf — 순수 판정', () => {
  const at = Date.parse('2026-12-18T00:00:00Z');
  assert.ok(cmpBuild('22380479', '9999999') > 0); // 수로 비교(글자 비교면 거꾸로)
  // 한 종류 · 모름은 따로
  let r = buildMixOf([{ name: 'a', version: '8.0.2', build: '22380479' }, { name: 'b', version: '8.0.2', build: '22380479' }, { name: 'c', build: null }], at);
  assert.deepEqual([r.mixed, r.unknown, r.groups.length], [false, 1, 1]);
  // 섞임 — 새것부터, 뒤처진 호스트, 변경 기록 없음 = warn
  const hosts = [
    { name: 'a', version: '8.0.2', build: '22380479' }, { name: 'b', version: '8.0.2', build: '22380479' }, { name: 'c', version: '8.0.2', build: '22380479' },
    { name: 'd', version: '8.0.1', build: '21495797' },
  ];
  r = buildMixOf(hosts, at);
  assert.deepEqual([r.mixed, r.newest.build, r.behind, r.behindCount, r.days, r.level], [true, '22380479', ['d'], 1, null, 'warn']);
  assert.deepEqual(r.groups.map((g) => [g.build, g.count]), [['22380479', 3], ['21495797', 1]]);
  // 이틀 전 바뀐 호스트가 있으면 진행 중(info), 8일 전이면 멈춤(warn)
  assert.equal(buildMixOf(hosts.map((h, i) => (i === 0 ? { ...h, changedAt: at - 2 * DAY } : h)), at).level, 'info');
  r = buildMixOf(hosts.map((h, i) => (i === 0 ? { ...h, changedAt: at - 8 * DAY } : h)), at);
  assert.deepEqual([r.level, r.days], ['warn', 8]);
  // 뒤처진 쪽이 더 많아도 최신 빌드가 기준
  r = buildMixOf([{ name: 'x', build: '200' }, { name: 'y', build: '100' }, { name: 'z', build: '100' }], at);
  assert.deepEqual([r.newest.build, r.behindCount], ['200', 2]);
});

test('가상화 화면 — 클러스터 빌드 섞임 칩·호스트 뒤처짐·볼 것', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    for (const n of ['esx-a', 'esx-b', 'esx-c']) await mk('esxi_host', n);
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const report = (builds, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b', 'esx-c'].map(host) }] },
        ...['esx-a', 'esx-b', 'esx-c'].map((n, i) => ({ name: n, state: 'up', inventory: { esxiVersion: builds[i][0], esxiBuild: builds[i][1] } })),
      ] }) }).then((r) => r.status);
    // 처음부터 섞임(변경 기록 없음) → 주의
    assert.equal(await report([['8.0.2', '22380479'], ['8.0.2', '22380479'], ['8.0.1', '21495797']], Date.now()), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    let c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual([c.build.mixed, c.build.level, c.build.behind, c.build.days], [true, 'warn', ['esx-c'], null]);
    assert.deepEqual(c.hosts.map((h) => [h.name, h.esxi.build, h.buildBehind]), [['esx-a', '22380479', false], ['esx-b', '22380479', false], ['esx-c', '21495797', true]]);
    const chk = v.checks.find((k) => k.kind === 'build');
    assert.equal(chk.level, 'warn');
    assert.equal(chk.text, 'prod: ESXi 빌드가 2종 섞여 있습니다 — 최신 8.0.2 (22380479) 2대, 뒤처진 호스트 1대(esx-c) · 처음 수집 때부터 섞여 있음.');
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'build'));
    // esx-a 를 새 빌드로 올림(지금 변경 기록) → 진행 중(info), 전체 볼 것에서는 빠짐
    assert.equal(await report([['8.0.3', '24022510'], ['8.0.2', '22380479'], ['8.0.1', '21495797']], Date.now() + 1000), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual([c.build.groups.length, c.build.newest.build, c.build.level, c.build.days, c.build.behindCount], [3, '24022510', 'info', 0, 2]);
    assert.equal(v.checks.find((k) => k.kind === 'build').level, 'info');
    assert.ok(!(await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'build'));
  } finally { await t.close(); }
});
