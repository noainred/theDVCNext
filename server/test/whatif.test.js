// 호스트를 빼면? — VM 합 · 클러스터 남는 용량(추정) · 서비스 역할 멈춤/줄어듦 · 모르는 호스트 · 범위(404) · 입력(400).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('호스트를 빼면 — 영향 미리보기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vcId = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    for (const n of ['esx-a', 'esx-b']) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 65536 });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: false, hosts: [host('esx-a'), host('esx-b')] }] },
      { name: 'esx-a', state: 'up' }, { name: 'esx-b', state: 'up' },
    ] }), 200);
    const vm = (name, h, o = {}) => ({ key: `k-${name}`, name, power: 'on', host: h, cpu: 2, memMb: 4096, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      vm('erp-web-01', 'esx-a'), vm('erp-web-02', 'esx-a'), vm('erp-app-01', 'esx-a'), vm('erp-app-02', 'esx-b'), vm('erp-batch-01', 'esx-b', { power: 'off' }),
      vm('hr-web-01', 'esx-b'), vm('hr-web-02', 'esx-b'), vm('lonely', 'esx-b'),
    ] }), 200);
    await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', tier: 1, vmPatterns: ['erp-*'] });
    await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'] });
    const w = async (hosts, user = tok.krview) => t.call(user, 'GET', `/api/compute/vcenters/${vcId}/whatif?hosts=${encodeURIComponent(hosts)}`);

    let r = (await w('esx-a')).body;
    assert.deepEqual(r.hosts, ['esx-a']);
    assert.deepEqual(r.vms, { total: 3, on: 3, vcpuOn: 6, memGbOn: 12 });
    assert.deepEqual(r.clusters.map((c) => [c.name, c.left, c.mem, c.cpu, c.status]), [['prod', 1, { before: 50, after: 100 }, { before: 25, after: 50 }, 'tight']]);
    assert.deepEqual(r.services.map((x) => [x.name, x.status, x.roles.map((y) => [y.label, y.status, y.here, y.on])]), [['ERP', 'stop', [['web', 'stop', 2, 2], ['app', 'reduced', 1, 2]]]]);
    assert.equal(r.looseOn, 0);
    assert.ok(r.notes.some((n) => /HA 가 꺼져/.test(n)));

    r = (await w('esx-a, esx-b,zzz')).body;
    assert.deepEqual([r.hosts, r.unknownHosts], [['esx-a', 'esx-b'], ['zzz']]);
    assert.equal(r.clusters[0].status, 'none');
    assert.ok(r.notes.some((n) => /남는 일하는 호스트가 없습니다/.test(n)));
    assert.deepEqual(r.services.map((x) => [x.name, x.status]), [['ERP', 'stop'], ['HR', 'stop']]);
    assert.equal(r.looseOn, 1); // lonely(서비스 없음)

    assert.equal((await w('esx-a', tok.usadmin)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/whatif`)).status, 400);
    assert.equal((await w(Array.from({ length: 33 }, (_, i) => `h${i}`).join(','))).status, 400);
  } finally { await t.close(); }
});

test('VM 한 대 — 놓인 곳 · 저장소 · 같은 역할 VM · 살펴볼 것 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vcId = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    for (const n of ['esx-a', 'esx-b']) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 65536 });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: false, hosts: [host('esx-a'), host('esx-b')] }],
        datastores: [{ key: 'ds-1', name: 'vsan-01', type: 'vsan', capacityGb: 1000, freeGb: 80, accessible: true }] },
      { name: 'esx-a', state: 'up' }, { name: 'esx-b', state: 'up' },
    ] }), 200);
    const vm = (name, h, o = {}) => ({ key: `vm-${name}`, name, power: 'on', host: h, cpu: 2, memMb: 4096, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      vm('erp-web-01', 'esx-a', { datastores: ['ds-1'], status: 'yellow' }), vm('erp-web-02', 'esx-a'), vm('erp-web-03', 'esx-b'), vm('solo', 'esx-b'),
    ] }), 200);
    await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', tier: 1, vmPatterns: ['erp-*'] });
    const get = (key, user = tok.krview) => t.call(user, 'GET', `/api/compute/vcenters/${vcId}/vms/${encodeURIComponent(key)}`);
    const d = (await get('vm-erp-web-01')).body;
    assert.equal(d.vm.name, 'erp-web-01');
    assert.deepEqual([d.host.name, d.host.cpuPct, d.cluster.name, d.cluster.ha], ['esx-a', 25, 'prod', false]);
    assert.deepEqual(d.datastores.map((x) => [x.name, x.usedPct]), [['vsan-01', 92]]);
    assert.deepEqual([d.service.name, d.role.label], ['ERP', 'web']);
    assert.deepEqual(d.siblings.map((x) => [x.name, x.sameHost]), [['erp-web-02', true], ['erp-web-03', false]]);
    assert.equal(d.checks[0].level, 'bad');
    assert.match(d.checks[0].text, /같은 역할 VM erp-web-02 가 같은 호스트 esx-a/);
    assert.ok(d.checks.some((c) => /데이터스토어 vsan-01 92%/.test(c.text)));
    assert.ok(d.checks.some((c) => /HA 가 꺼져/.test(c.text)));
    assert.ok(d.checks.some((c) => /노랑/.test(c.text)));
    // 저장소를 모르는 VM(엣지 0.8.0 이하) — null, 서비스 없음
    const solo = (await get('vm-solo')).body;
    assert.deepEqual([solo.datastores, solo.dsKnown, solo.service, solo.siblings.length], [null, false, null, 0]);
    // 없는 키·범위 밖
    assert.equal((await get('vm-nope')).status, 404);
    assert.equal((await get('vm-solo', tok.usadmin)).status, 404);
  } finally { await t.close(); }
});
