// 역할 몰림 풀기 제안 — 같은 클러스터·일하는 호스트로, 메모리 90% 넘지 않게, 덜 받은 호스트 먼저 · DRS 안내 · PowerCLI 초안(위험한 이름은 뺌) · 범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { powercliOf } from '../src/service/spread.js';

test('몰림 풀기 — 받을 호스트 고르기 · 안내 · 초안', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    for (const n of ['esx-a', 'esx-b', 'esx-c', 'esx-d', 'esx-e']) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const GB = 1024;
    const host = (name, usedGb, o = {}) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 100 * GB, memUsedMb: usedGb * GB, ...o });
    // esx-a: 몰린 곳 · esx-b: 여유 50GB · esx-c: 여유 70GB · esx-d: 유지보수 · esx-e: 장애(보고 down)
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, drsMode: 'partiallyAutomated', hosts: [host('esx-a', 40), host('esx-b', 50), host('esx-c', 30), host('esx-d', 0, { maintenance: true }), host('esx-e', 0)] }] },
      { name: 'esx-a', state: 'up' }, { name: 'esx-b', state: 'up' }, { name: 'esx-c', state: 'up' }, { name: 'esx-d', state: 'up' }, { name: 'esx-e', state: 'down' },
    ] }), 200);
    const vm = (name, h, memGb, o = {}) => ({ key: `k-${name}`, name, power: 'on', host: h, cpu: 2, memMb: memGb * GB, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      vm('erp-web-01', 'esx-a', 8), vm('erp-web-02', 'esx-a', 8), vm('erp-web-03', 'esx-a', 8), vm('erp-web-04', 'esx-a', 50),
      vm('erp-app-01', 'esx-a', 8), vm('erp-app-02', 'esx-b', 8), // 나뉘어 있음 — 안 없음
      vm('erp-db-01', 'esx-a', 8), vm('erp-db-02', 'esx-a', 8, { power: 'off' }), // 켜진 것 1대 — 몰림 아님
    ] }), 200);
    const id = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', tier: 1, vmPatterns: ['erp-*'] })).body.id;
    const d = (await t.call(tok.krview, 'GET', `/api/services/${id}`)).body;
    assert.equal(d.spread.length, 1);
    const p = d.spread[0];
    assert.deepEqual([p.role, p.host, p.cluster, p.keep, p.vms.length], ['erp-web', 'esx-a', 'prod', 'erp-web-01', 4]);
    // 02 → c(여유 70, 덜 받음) · 03 → b(받은 수 0) · 04(50GB) → c 는 30+8+50=88% OK? 덜 받은 쪽이 없으니 여유 큰 c(62GB)
    assert.deepEqual(p.moves.map((m) => [m.vm, m.to, m.memPctBefore, m.memPctAfter]), [
      ['erp-web-02', 'esx-c', 30, 38], ['erp-web-03', 'esx-b', 50, 58], ['erp-web-04', 'esx-c', 38, 88],
    ]);
    assert.equal(p.short, 0);
    assert.ok(p.notes.some((n) => /partiallyAutomated/.test(n)));
    assert.match(p.powercli, /^# KR ERP · 역할 erp-web — esx-a 에 몰린 켜진 VM 4대 나누기 \(클러스터 prod\)/);
    assert.match(p.powercli, /Move-VM -VM \(Get-VM -Name 'erp-web-02'\) -Destination \(Get-VMHost -Name 'esx-c'\)/);
    assert.match(p.powercli, /New-DrsRule -Cluster \(Get-Cluster -Name 'prod'\) -Name 'dvc-erp-erp-web-separate' -KeepTogether \$false -VM \(Get-VM -Name 'erp-web-01', 'erp-web-02', 'erp-web-03', 'erp-web-04'\)/);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${id}`)).status, 404);

    // 메모리가 모자라면 short · DRS 꺼짐 안내
    await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: false, hosts: [host('esx-a', 40), host('esx-b', 85), host('esx-c', 85)] }] },
      { name: 'esx-a', state: 'up' }, { name: 'esx-b', state: 'up' }, { name: 'esx-c', state: 'up' }, { name: 'esx-d', state: 'up' }, { name: 'esx-e', state: 'down' },
    ] });
    const p2 = (await t.call(tok.krview, 'GET', `/api/services/${id}`)).body.spread[0];
    assert.equal(p2.moves.length, 0); assert.equal(p2.short, 3);
    assert.ok(p2.notes.some((n) => /메모리가 모자라 3대/.test(n)));
    assert.ok(p2.notes.some((n) => /DRS 가 꺼져/.test(n)));
    assert.doesNotMatch(p2.powercli, /Move-VM/); // 이동 줄은 없고 규칙 줄만
    assert.match(p2.powercli, /New-DrsRule/);
  } finally { await t.close(); }
});

test('PowerCLI 초안 — 따옴표·와일드카드·줄바꿈 이름은 명령 줄에 넣지 않는다', () => {
  const svc = { corpCode: 'KR', name: 'ERP\nRemove-VM *', key: 'erp' };
  const plan = { role: 'web', host: 'esx-a', cluster: 'prod', vcenter: 'vc', vms: ["web-01", "web-0'2", 'web-[3]'], moves: [{ vm: "web-0'2", to: 'esx-b' }, { vm: 'web-[3]', to: 'esx-c' }, { vm: 'web-01', to: 'esx-d' }] };
  const out = powercliOf(svc, plan);
  const lines = out.split('\n');
  assert.ok(lines.every((l) => l.startsWith('#') || l.startsWith('Move-VM ') || l.startsWith('New-DrsRule ')));
  assert.equal(lines.filter((l) => l.startsWith('Move-VM')).length, 1); // web-01 만
  assert.ok(!lines.some((l) => l.startsWith('New-DrsRule'))); // VM 이름 하나라도 위험하면 규칙 줄 없음
  assert.ok(!lines.some((l) => /^Remove-VM/.test(l))); // 서비스 이름의 줄바꿈은 주석 안에서 공백으로
  assert.match(out, /뺀 것: 3개/);
  assert.equal(powercliOf(svc, { ...plan, cluster: 'p*', moves: [{ vm: 'w*', to: 'h' }] }), '');
});
