// VM 놓을 곳 — 메모리·CPU 자리(N+1 90%), 7일 최대 반영, 모름은 판단 안 함, 데이터센터 합, 범위·입력 검사.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { headroomOf, typicalSize } from '../src/capacity/headroom.js';
import { parseQuestion } from '../src/ask/parse.js';

const GB = 1024;
const h = (memGb, memUsedGb, cpu = 100000, cpuUsed = 10000) => ({ mem: memGb * GB, memUsed: memUsedGb === null ? null : memUsedGb * GB, cpu, cpuUsed });

test('headroomOf — 순수 계산', () => {
  // 256GB × 4대, 사용 300GB → N+1 용량 768 × 90% = 691.2 − 300 = 391.2GB ÷ 16 = 24대(메모리)
  // CPU: N+1 300,000MHz × 90% = 270,000 − 40,000 = 230,000 ÷ (40,000/100 vCPU = 400MHz × 4) = 143대 → 메모리가 먼저 막힘
  let r = headroomOf([h(256, 75), h(256, 75), h(256, 75), h(256, 75)].map((x) => ({ ...x, cpuUsed: 10000 })), { vcpu: 100, unknownCpu: 0 }, { vcpu: 4, memGb: 16 });
  assert.deepEqual([r.slots, r.by, r.memSlots, r.cpuSlots, r.mhzPerVcpu], [24, 'mem', 24, 143, 400]);
  assert.equal(r.memN1, Math.round((300 / 768) * 1000) / 10);
  // CPU 가 바쁘면 CPU 가 먼저 — 사용 240,000MHz ÷ 100 vCPU = 2,400MHz/vCPU, 남는 30,000 ÷ 9,600 = 3대
  r = headroomOf([h(256, 10, 100000, 60000), h(256, 10, 100000, 60000), h(256, 10, 100000, 60000), h(256, 10, 100000, 60000)], { vcpu: 100, unknownCpu: 0 }, { vcpu: 4, memGb: 16 });
  assert.deepEqual([r.slots, r.by, r.cpuSlots], [3, 'cpu', 3]);
  // vCPU 하나당 사용은 코어 하나 MHz 를 넘지 않는다 — 호스트 2대(코어 32개 × 3,000MHz), 사용 20,000 씩 = 40,000 ÷ 켜진 vCPU 10 = 4,000 → 3,000 으로 자름
  //   N+1 용량 96,000 × 90% = 86,400 − 40,000 = 46,400 ÷ (3,000 × 4) = 3대
  const core = (cpuUsed) => ({ mem: 512 * GB, memUsed: 10 * GB, cpu: 96000, cpuUsed, cores: 32 });
  r = headroomOf([core(20000), core(20000)], { vcpu: 10, unknownCpu: 0 }, { vcpu: 4, memGb: 16 });
  assert.deepEqual([r.mhzPerVcpu, r.cpuSlots, r.by], [3000, 3, 'cpu']);
  // 이미 넘쳤으면 0(음수 아님)
  assert.equal(headroomOf([h(100, 80), h(100, 80)], null, { vcpu: 2, memGb: 8 }).slots, 0);
  // 둘 다 0 이면 1대 장애 시 더 찬 쪽 — 메모리 20/100 = 20%·CPU 120,000/100,000 = 120% → CPU
  r = headroomOf([h(100, 10, 100000, 60000), h(100, 10, 100000, 60000)], { vcpu: 10, unknownCpu: 0 }, { vcpu: 4, memGb: 128 });
  assert.deepEqual([r.slots, r.memSlots, r.cpuSlots, r.by], [0, 0, 0, 'cpu']);
  // VM 목록 없음 · vCPU 모름 · CPU 값 모름 → 메모리만, 이유를 적는다
  assert.deepEqual(['cpuNote', 'by'].map((k) => headroomOf([h(256, 10), h(256, 10)], null, { vcpu: 4, memGb: 16 })[k]), ['no-vms', 'mem']);
  assert.equal(headroomOf([h(256, 10), h(256, 10)], { vcpu: 10, unknownCpu: 1 }, { vcpu: 4, memGb: 16 }).cpuNote, 'no-demand');
  assert.equal(headroomOf([h(256, 10, 0, null), h(256, 10, 0, null)], { vcpu: 10, unknownCpu: 0 }, { vcpu: 4, memGb: 16 }).cpuNote, 'cpu-unknown');
  // 1대만 · 메모리 모름 → 판단하지 않음
  assert.deepEqual(headroomOf([h(256, 10)], null, { vcpu: 4, memGb: 16 }), { slots: null, reason: 'single' });
  assert.deepEqual(headroomOf([h(256, null), h(256, 10)], null, { vcpu: 4, memGb: 16 }), { slots: null, reason: 'unknown' });
});

test('VM 놓을 곳 API — 7일 최대 · 데이터센터 합 · 범위 · 입력', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1, usDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    const names = ['esx-a', 'esx-b', 'esx-c'];
    for (const n of names) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 512 * GB, memUsedMb: 100 * GB });
    // esx-a 의 7일 최대 메모리 60%(307.2GB) — 사용 합 = 307.2 + 100 + 100 = 507.2GB, N+1 용량 1024 × 90% = 921.6 → 414.4GB 남음
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [
        { key: 'c1', name: 'prod', ha: true, drs: true, hosts: names.map(host) },
        { key: 'c2', name: 'solo', ha: false, hosts: [{ ...host('esx-z'), memUsedMb: 10 * GB }] },
      ] },
      { name: 'esx-a', state: 'up', cpu: 10, memory: 60 }, { name: 'esx-b', state: 'up', cpu: 10, memory: 10 }, { name: 'esx-c', state: 'up', cpu: 10, memory: 10 },
    ] }), 200);
    const vm = (name) => ({ key: `k-${name}`, name, power: 'on', host: 'esx-a', cpu: 10, memMb: 8192 });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm('a1'), vm('a2'), vm('a3')] }), 200);

    const get = (qs, tk = tok.krview) => t.call(tk, 'GET', `/api/capacity/headroom${qs}`);
    let r = (await get('?vcpu=8&memGb=32&count=10')).body;
    assert.deepEqual([r.size, r.count, r.planPct], [{ vcpu: 8, memGb: 32 }, 10, 90]);
    const prod = r.rows.find((x) => x.cluster === 'prod');
    // 메모리 414.4GB ÷ 32 = 12대 · CPU: 사용 30,000(7일 CPU 최대 10% = 10,000 그대로) ÷ 30 vCPU = 1,000MHz/vCPU, 남는 180,000−30,000 = 150,000 ÷ 8,000 = 18대
    assert.deepEqual([prod.slots, prod.by, prod.memSlots, prod.cpuSlots, prod.basis, prod.fits, prod.ha, prod.datacenterCode], [12, 'mem', 12, 18, 'peak7d', true, true, 'ICN1']);
    const solo = r.rows.find((x) => x.cluster === 'solo');
    assert.deepEqual([solo.slots, solo.reason, solo.fits], [null, 'single', false]);
    assert.equal(r.rows[0].cluster, 'prod'); // 판단 못 한 것은 뒤
    assert.deepEqual(r.totals, { clusters: 2, known: 1, fits: 1, slots: 12 });
    assert.deepEqual(r.datacenters.map((d) => [d.label, d.slots, d.clusters, d.fits]), [['KR › ICN1', 12, 2, 1]]);
    // 13대는 안 들어감
    assert.equal((await get('?vcpu=8&memGb=32&count=13')).body.rows[0].fits, false);
    // 기본 크기 4 vCPU · 16GB
    assert.deepEqual((await get('')).body.size, { vcpu: 4, memGb: 16 });
    // 데이터센터 거르기 — 남의 법인 데이터센터는 404, 입력이 틀리면 400
    assert.equal((await get(`?datacenterId=${krDc1.id}`)).body.rows.length, 2);
    assert.equal((await get(`?datacenterId=${usDc1.id}`)).status, 404);
    assert.equal((await get('?datacenterId=999999')).status, 404);
    assert.equal((await get('?vcpu=0')).status, 400);
    assert.equal((await get('?memGb=1.5')).status, 400);
    assert.equal((await get('?count=5000')).status, 400);
    assert.equal((await get(`?corpId=${kr.id}`, tok.usadmin)).status, 404);
    assert.equal((await get('', tok.usadmin)).body.rows.length, 0);
    assert.equal((await t.call(null, 'GET', '/api/capacity/headroom')).status, 401);
    // 질문 — 8 vCPU·32GB 10대 다 들어가는 곳 = prod 하나, 13대면 없음 → 가장 많이 들어가는 곳
    let a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '8 vcpu 32gb VM 10대 놓을 곳' })).body;
    assert.deepEqual([a.topic, a.total, a.rows.map((x) => x.cluster), a.near.length, a.size], ['headroom', 1, ['prod'], 0, { vcpu: 8, memGb: 32 }]);
    a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '8 vcpu 32gb VM 13대 놓을 곳' })).body;
    assert.deepEqual([a.total, a.near.map((x) => [x.cluster, x.slots])], [0, [['prod', 12]]]);
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/ask', { q: 'VM 놓을 곳' })).body.total, 0);
  } finally { await t.close(); }
});

test('typicalSize — 켜진 VM 의 흔한 크기, 같으면 큰 것', () => {
  const v = (cpu, memMb, power = 'on') => ({ cpu, memMb, power });
  assert.deepEqual(typicalSize([v(4, 8192), v(4, 8192), v(8, 16384)]), { vcpu: 4, memGb: 8, same: 2, of: 3 });
  assert.deepEqual(typicalSize([v(2, 4096), v(4, 8192)]), { vcpu: 4, memGb: 8, same: 1, of: 2 }); // 같으면 큰 것
  assert.deepEqual(typicalSize([v(16, 65536, 'off'), v(2, 3000)]), { vcpu: 2, memGb: 3, same: 1, of: 1 }); // 켜진 VM 만 · 메모리 GB 올림
  assert.deepEqual(typicalSize([v(16, 65536, 'off')]), { vcpu: 16, memGb: 64, same: 1, of: 1 }); // 켜진 게 없으면 전부
  assert.equal(typicalSize([v(null, 4096), v(2, null)]), null);
});

test('서비스 역할별 늘릴 수 있는 수 API', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 512 * GB, memUsedMb: 100 * GB });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, hosts: ['esx-a', 'esx-b', 'esx-c'].map(host) }] },
    ] }), 200);
    const vm = (name, cpu, memMb, hostName = 'esx-a') => ({ key: `k-${name}`, name, power: 'on', host: hostName, cpu, memMb });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm('erp-web-01', 4, 16384), vm('erp-web-02', 4, 16384, 'esx-b'), vm('erp-db-01', 16, 131072), vm('erp-batch-01', 2, 4096, 'esx-x')] }), 200);
    const svc = (await t.call(tok.kradmin, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).body;
    const r = (await t.call(tok.krview, 'GET', `/api/services/${svc.id}/headroom`)).body;
    assert.equal(r.planPct, 90);
    const role = (l) => r.roles.find((x) => x.label === l);
    // 메모리: 사용 300GB(7일 최대 없음 — 장비로 등록 안 된 호스트) → N+1 1024 × 90% − 300 = 621.6GB
    // CPU: 남는 180,000 − 30,000 = 150,000MHz, 켜진 vCPU 24(web 8 + db 16 — 클러스터 밖 batch 제외) → 하나당 1,250MHz
    //   web 4 vCPU·16GB: 메모리 38 · CPU 30 → 30(CPU) · db 16 vCPU·128GB: 메모리 4 · CPU 7 → 4(메모리)
    const web = role('web').clusters[0];
    assert.deepEqual([role('web').size.vcpu, role('web').size.memGb, role('web').clusters.length, web.vms, web.memSlots, web.cpuSlots, web.by, role('web').slots], [4, 16, 1, 2, 38, 30, 'cpu', 30]);
    assert.deepEqual([role('db').slots, role('db').clusters[0].by], [4, 'mem']);
    // 클러스터에 없는 호스트의 VM 은 자리를 셀 곳이 없다
    assert.deepEqual([role('batch').clusters.length, role('batch').slots, role('batch').unplaced], [0, null, 1]);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${svc.id}/headroom`)).status, 404);
  } finally { await t.close(); }
});

test('질문 — VM 놓을 곳: 크기·대수를 지표 조건으로 읽지 않는다', () => {
  const ctx = { corps: [{ id: 1, code: 'KR', name: '한국 법인' }], dcs: [{ id: 10, code: 'ICN1', name: '인천', corpId: 1 }] };
  let p = parseQuestion('4vCPU 16GB VM 10대 놓을 곳', ctx);
  assert.deepEqual([p.topic, p.hrSize, p.hrCount, p.conds, p.unknown], ['headroom', { vcpu: 4, memGb: 16 }, 10, [], []]);
  p = parseQuestion('ICN1 에 8코어 32기가 5대 배치할 곳', ctx);
  assert.deepEqual([p.topic, p.hrSize, p.hrCount, p.dcIds], ['headroom', { vcpu: 8, memGb: 32 }, 5, [10]]);
  p = parseQuestion('vcpu 2 메모리 8 가상머신 더 들어갈 수 있는 곳', ctx);
  assert.deepEqual([p.topic, p.hrSize, p.hrCount], ['headroom', { vcpu: 2, memGb: 8 }, 1]);
  assert.deepEqual(parseQuestion('남은 자리', ctx).hrSize, { vcpu: 4, memGb: 16 }); // 기본 크기
  assert.deepEqual(parseQuestion('4c16g 놓을 곳', ctx).hrSize, { vcpu: 4, memGb: 16 });
  assert.equal(parseQuestion('999 vcpu 놓을 곳', ctx).hrSize.vcpu, 4); // 범위 밖은 기본
  // 다른 주제는 그대로
  assert.equal(parseQuestion('cpu 80% 넘는 ESXi', ctx).topic, 'devices');
  assert.equal(parseQuestion('여유 호스트', ctx).topic, 'reclaim');
  assert.equal(parseQuestion('과하게 잡힌 VM', ctx).topic, 'rightsize');
});
