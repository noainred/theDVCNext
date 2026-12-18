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
