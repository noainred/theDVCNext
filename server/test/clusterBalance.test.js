// 클러스터 쏠림 — 판정(balanceOf) 경계 · 못 읽은 호스트 · 이동안(표본·메모리 90%·유지보수 제외·DRS 안내·PowerCLI) · 범위(404)·입력(400).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { balanceOf, balanceText, SPREAD_PP, HOT_PCT } from '../src/cluster/balance.js';

const h = (name, cpuPct, memPct = 50, o = {}) => ({ name, connection: 'connected', maintenance: false, cpuPct, memPct, ...o });

test('쏠림 판정 — 차이 30%p 이상이면서 가장 높은 곳 70% 이상', () => {
  assert.deepEqual([SPREAD_PP, HOT_PCT], [30, 70]);
  let b = balanceOf([h('a', 86), h('b', 22)]);
  assert.deepEqual([b.imbalanced, b.metric, b.cpu.hot, b.cpu.cool, b.cpu.spread, b.cpu.partial], [true, 'cpu', 'a', 'b', 64, false]);
  assert.equal(balanceText(b), '호스트 간 CPU 사용률 차이 64%p (a 86% ↔ b 22%)');
  assert.equal(balanceOf([h('a', 65), h('b', 20)]).imbalanced, false); // 차이는 크지만 가장 높은 곳이 70% 아래
  assert.equal(balanceOf([h('a', 80), h('b', 50.1)]).imbalanced, false); // 차이 29.9
  assert.equal(balanceOf([h('a', 80), h('b', 50)]).imbalanced, true); // 경계 30 포함
  // 못 읽은 호스트는 0 으로 세지 않는다 — partial
  b = balanceOf([h('a', 86), h('b', 22), h('c', null)]);
  assert.deepEqual([b.imbalanced, b.cpu.partial], [true, true]);
  // 유지보수·끊긴 호스트는 빼고 본다
  assert.equal(balanceOf([h('a', 86, 50, { maintenance: true }), h('b', 22), h('c', 30)]).imbalanced, false);
  assert.equal(balanceOf([h('a', 86), h('b', 22, 50, { connection: 'disconnected' })]).cpu, null); // 값 읽은 일하는 호스트 1대
  // 메모리 차이가 더 크면 메모리
  b = balanceOf([h('a', 80, 95), h('b', 45, 20)]);
  assert.deepEqual([b.metric, b.mem.spread], ['mem', 75]);
});

test('쏠림 이동안 — 표본 있는 VM 을 가장 낮은 호스트로 · 메모리 90% · 유지보수 제외 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vcId = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    for (const n of ['esx-a', 'esx-b', 'esx-c']) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    // 코어 16 × 2500 MHz = 40000 MHz
    const host = (name, cpu, memUsedMb = 65536, o = {}) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: Math.round(40000 * cpu / 100), memTotalMb: 131072, memUsedMb, ...o });
    const report = (bMem = 65536) => post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: true, drs: false, hosts: [host('esx-a', 86), host('esx-b', 22, bMem), host('esx-c', 0, 0, { maintenance: true })] }] },
      { name: 'esx-a', state: 'up' }, { name: 'esx-b', state: 'up' }, { name: 'esx-c', state: 'up' },
    ] });
    assert.equal(await report(), 200);
    const vm = (name, o = {}) => ({ key: `vm-${name}`, name, power: 'on', host: 'esx-a', cpu: 8, memMb: 16384, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      vm('rpt-01', { cpuPct: 42 }), vm('rpt-02', { cpuPct: 40 }), vm('web-01', { cpu: 2, memMb: 4096, cpuPct: 10 }), vm('nos-01'),
      vm('off-01', { power: 'off' }), vm('b-01', { host: 'esx-b', cpu: 2, cpuPct: 30 }),
    ] }), 200);
    const plan = (q, user = tok.krview) => t.call(user, 'GET', `/api/compute/vcenters/${vcId}/balance?${q}`);

    // vCenter 화면 — 클러스터 balance · 살펴볼 것
    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body;
    const cl = v.clusters.find((c) => c.key === 'domain-c1');
    assert.deepEqual([cl.balance.imbalanced, cl.balance.metric, cl.balance.cpu.spread], [true, 'cpu', 64]);
    const chk = v.checks.find((c) => c.kind === 'balance');
    assert.equal(chk.cluster, 'domain-c1');
    assert.match(chk.text, /prod: 호스트 간 CPU 사용률 차이 64%p \(esx-a 86% ↔ esx-b 22%\) · DRS 꺼짐/);
    // N+1 은 나쁜 쪽 자원 이름으로 — CPU (34400 + 8800) ÷ 40000 = 108%
    assert.ok(v.checks.some((c) => c.level === 'bad' && /prod: 호스트 1대 장애 시 CPU 108% — 남은 호스트가 받지 못합니다/.test(c.text)));

    // rpt-01 = 0.42 × 8 × 2500 = 8400 MHz(21%) → a 65 · b 43 → 차이 22 (기준 아래라 멈춤)
    let r = (await plan('cluster=domain-c1')).body;
    assert.equal(r.metric, 'cpu');
    assert.deepEqual([r.spreadBefore, r.spreadAfter], [64, 22]);
    assert.deepEqual(r.moves.map((m) => [m.vm, m.from, m.to, m.load, m.unit, m.fromPct, m.toPct]), [['rpt-01', 'esx-a', 'esx-b', 8400, 'MHz', [86, 65], [22, 43]]]);
    assert.deepEqual(r.hosts.map((x) => [x.name, x.eligible, x.before, x.after]), [['esx-a', true, 86, 65], ['esx-b', true, 22, 43], ['esx-c', false, 0, 0]]);
    assert.ok(r.notes.some((n) => /표본이 없는 켜진 VM 1대/.test(n)));
    assert.ok(r.notes.some((n) => /DRS 가 꺼져/.test(n)));
    assert.match(r.powercli, /Move-VM -VM \(Get-VM -Name 'rpt-01'\) -Destination \(Get-VMHost -Name 'esx-b'\)/);
    assert.match(r.powercli, /^# KR prod — CPU 쏠림 줄이기\(추정\) 64%p → 22%p/);

    // 받는 호스트 메모리 90% — esx-b 가 110000 MB 쓰면 16 GB VM 은 못 받고 4 GB VM 만(조금 줄어듦)
    assert.equal(await report(110000), 200);
    r = (await plan('cluster=domain-c1&metric=cpu')).body;
    assert.deepEqual(r.moves.map((m) => m.vm), ['web-01']);
    assert.ok(r.spreadAfter >= SPREAD_PP);
    assert.ok(r.notes.some((n) => /1대를 옮겨도 차이가 30%p 아래로 내려가지 않습니다/.test(n)));

    // 메모리는 고르게 — 옮길 것 없음
    assert.equal(await report(), 200);
    r = (await plan('cluster=domain-c1&metric=mem')).body;
    assert.deepEqual([r.metric, r.moves.length, r.powercli], ['mem', 0, '']);
    assert.ok(r.notes.some((n) => /기준\(30%p\) 아래라 옮길 것이 없습니다/.test(n)));
    assert.ok(!r.notes.some((n) => /DRS/.test(n))); // 쏠리지 않았으면 DRS 안내 없음

    // 한눈에 — 클러스터 목록 balance · ?imbalance=1 · 용량 요약 · 컴퓨팅 요약 · vCenter 칩 · 질문 주제
    let l = (await t.call(tok.krview, 'GET', '/api/clusters?imbalance=1')).body;
    assert.deepEqual([l.matched, l.rows[0].key, l.rows[0].balance.metric, l.rows[0].balance.cpu.spread], [1, 'domain-c1', 'cpu', 64]);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/clusters?imbalance=1')).body.rows.length, 0);
    l = (await t.call(tok.krview, 'GET', '/api/clusters')).body;
    assert.equal(l.rows[0].balance.imbalanced, true);
    const cap = (await t.call(tok.krview, 'GET', '/api/capacity/summary')).body;
    assert.deepEqual([cap.totals.clusters.imbalanced, cap.corps.find((c) => c.corpId === kr.id).clusters.imbalanced], [1, 1]);
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.clusterImbalanced, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/summary')).body.clusterImbalanced, 0);
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/vcenters')).body.vcenters.find((x) => x.id === vcId).clusterImbalanced, 1);
    const a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '쏠린 클러스터' })).body;
    assert.deepEqual([a.topic, a.rows.map((x) => x.key)], ['clusters', ['domain-c1']]);
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/ask', { q: '호스트 간 불균형 클러스터' })).body.rows.length, 0);

    // 범위·입력
    assert.equal((await plan('cluster=domain-c1', tok.usadmin)).status, 404);
    assert.equal((await plan('cluster=domain-zz')).status, 404);
    assert.equal((await plan('')).status, 400);
    assert.equal((await plan('cluster=domain-c1&metric=disk')).status, 400);
  } finally { await t.close(); }
});
