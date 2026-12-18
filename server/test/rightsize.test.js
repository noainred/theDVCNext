// VM 크기 맞추기 — 봉우리(두 번째로 높은 하루 최대), 줄이기·늘리기·표본 부족 판정, 엣지 표본 → 일별 모음(꺼진 VM 값 버림), API 범위·VM 상세.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { peakOf, sizeVerdict, MIN_DAYS } from '../src/capacity/rightsize.js';
import { parseQuestion } from '../src/ask/parse.js';
import { kstDay } from '../src/service/trend.js';

const DAY = 86400000;
const days = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('peakOf · sizeVerdict', () => {
  assert.equal(peakOf([]), null);
  assert.equal(peakOf([40]), 40);
  assert.equal(peakOf([10, 95, 20, null]), 20); // 가장 바쁜 하루는 뺀다
  // 표본 부족
  assert.equal(sizeVerdict({ cpu: 8, memMb: 16384 }, days(MIN_DAYS - 1, () => ({ cpuMax: 5, cpuAvg: 2, memMax: 5, memAvg: 3 }))).kind, 'nodata');
  // 줄이기 — CPU 봉우리 10%: 8 vCPU → ceil(8×10/70)=2, 메모리 봉우리 10%: 16GB → ceil(16×10/50)=4GB
  let v = sizeVerdict({ cpu: 8, memMb: 16384 }, days(10, (i) => ({ cpuMax: i === 0 ? 80 : 10, cpuAvg: 4, memMax: 10, memAvg: 6 })));
  assert.deepEqual([v.kind, v.cpuPeak, v.cpuTo, v.reclaimVcpu, v.memGbTo, v.reclaimMemGb], ['over', 10, 2, 6, 4, 12]);
  // vCPU 1·메모리 4GB 미만은 줄이지 않는다
  assert.equal(sizeVerdict({ cpu: 1, memMb: 2048 }, days(10, () => ({ cpuMax: 3, cpuAvg: 1, memMax: 3, memAvg: 1 }))).kind, 'ok');
  // 늘리기 — 하루 최대 90% 넘는 날 3일: 4 vCPU, 봉우리 95 → ceil(4×95/70)=6
  v = sizeVerdict({ cpu: 4, memMb: 8192 }, days(10, (i) => ({ cpuMax: i < 3 ? 95 : 40, cpuAvg: 30, memMax: 40, memAvg: 30 })));
  assert.deepEqual([v.kind, v.addVcpu, v.cpuTo, v.hotDays], ['under', 2, 6, 3]);
  // 두 날만 뜨거우면 늘리지 않고, 봉우리가 낮지도 않으면 그대로
  assert.equal(sizeVerdict({ cpu: 4, memMb: 8192 }, days(10, (i) => ({ cpuMax: i < 2 ? 95 : 40, cpuAvg: 30, memMax: 40, memAvg: 30 }))).kind, 'ok');
  // 메모리를 못 읽은 VM 은 CPU 만 본다(못 읽은 값으로 줄이지 않음)
  v = sizeVerdict({ cpu: 4, memMb: 16384 }, days(10, () => ({ cpuMax: 5, cpuAvg: 2, memMax: null, memAvg: null })));
  assert.deepEqual([v.kind, v.reclaimVcpu, v.reclaimMemGb, v.memPeak], ['over', 3, 0, null]);
});

test('엣지 표본 → 일별 · API · VM 상세', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    for (const [type, name] of [['vcenter', 'kr-vc-01'], ['esxi_host', 'kr-esx-01']]) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const push = (vms) => fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms }) }).then((r) => r.json());
    const big = { key: 'v1', name: 'big-01', power: 'on', host: 'kr-esx-01', cpu: 8, memMb: 16384 };
    await push([{ ...big, cpuPct: 12.5, memPct: 9 }, { key: 'v2', name: 'off-01', power: 'off', cpu: 2, memMb: 4096, cpuPct: 50, memPct: 50 }, { key: 'v3', name: 'old-edge', power: 'on', cpu: 2, memMb: 4096 }]);
    await push([{ ...big, cpuPct: 7.5, memPct: 11 }, { key: 'v2', name: 'off-01', power: 'off', cpu: 2, memMb: 4096 }, { key: 'v3', name: 'old-edge', power: 'on', cpu: 2, memMb: 4096 }]);
    const rows = t.db.prepare('SELECT vm_key, cpu_n, cpu_max, cpu_sum, mem_n, mem_max FROM vm_usage_daily ORDER BY vm_key').all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ vm_key: 'v1', cpu_n: 2, cpu_max: 12.5, cpu_sum: 20, mem_n: 2, mem_max: 11 }]); // 꺼진 VM·표본 없는 VM 은 없음
    assert.deepEqual({ ...t.db.prepare("SELECT cpu_pct, mem_pct FROM vms WHERE vm_key = 'v1'").get() }, { cpu_pct: 7.5, mem_pct: 11 });

    // 지난 날들(합성) — 9일 더: big-01 은 한가함
    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const ins = t.db.prepare('INSERT INTO vm_usage_daily (vcenter_id, vm_key, day, corp_id, cpu_n, cpu_max, cpu_sum, mem_n, mem_max, mem_sum) VALUES (?, ?, ?, ?, 24, ?, ?, 24, ?, ?)');
    for (let i = 1; i <= 9; i += 1) ins.run(vcId, 'v1', kstDay(Date.now() - i * DAY), kr.id, 15, 24 * 6, 10, 24 * 8);
    const r = (await t.call(tok.krview, 'GET', '/api/capacity/rightsize')).body;
    assert.deepEqual([r.totals.vmsOn, r.totals.judged, r.totals.noData, r.totals.over], [2, 1, 1, 1]);
    assert.deepEqual([r.over[0].name, r.over[0].cpuTo, r.over[0].memGbTo, r.over[0].corpCode], ['big-01', 2, 4, 'KR']); // 봉우리 CPU 15·메모리 11
    assert.equal(r.totals.reclaimVcpu, 6);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/capacity/rightsize')).body.totals.vmsOn, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/capacity/rightsize?corpId=${kr.id}`)).status, 404);

    const d = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/v1`)).body.usage;
    assert.equal(d.days.length, 10);
    assert.deepEqual([d.verdict.kind, d.nowCpu, d.days.at(-1).cpuMax, d.days.at(-1).cpuAvg, d.days.at(-1).samples], ['over', 7.5, 12.5, 10, 2]);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/v2`)).body.usage.verdict, null); // 꺼진 VM 은 판단 안 함

    // 가상화 칸 — 마지막 표본(꺼진 VM 은 null)
    const cells = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body.clusters.flatMap((c) => c.hosts.flatMap((h) => h.vms));
    const cell = Object.fromEntries(cells.map((v) => [v.key, v]));
    assert.deepEqual([cell.v1.cpuPct, cell.v1.memPct, cell.v2.cpuPct, cell.v3.cpuPct], [7.5, 11, null, null]);

    // 질문 — 줄일 VM · 늘릴 VM · 이름 조각 · 범위
    const ask = async (tk, q) => (await t.call(tk, 'POST', '/api/ask', { q })).body;
    let a = await ask(tok.krview, '과하게 잡힌 VM');
    assert.deepEqual([a.topic, a.rsMode, a.total, a.rows[0].name, a.thresholds.cpuLow], ['rightsize', 'over', 1, 'big-01', 25]);
    a = await ask(tok.krview, 'big VM 크기 줄일'); assert.equal(a.total, 1);
    a = await ask(tok.krview, 'zzz VM 크기 줄일'); assert.equal(a.total, 0);
    a = await ask(tok.krview, '모자란 VM'); assert.deepEqual([a.rsMode, a.total], ['under', 0]);
    assert.equal((await ask(tok.usadmin, '과하게 잡힌 VM')).total, 0);

    // 서비스 상세 자원 사용 — 구성원 big-01(8 vCPU·16GB) + old-edge(2 vCPU, 표본 없음). 하루 칸은 vCPU 가중(표본 있는 VM 만).
    const sid = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'BIG', vmPatterns: ['big-*', 'old-*'] })).body.id;
    const u = (await t.call(tok.krview, 'GET', `/api/services/${sid}`)).body.usage;
    assert.deepEqual([u.totals.vmsOn, u.totals.withSamples, u.totals.judged, u.totals.noData, u.totals.over, u.totals.reclaimVcpu], [2, 1, 1, 1, 1, 6]);
    assert.equal(u.days.length, 10);
    assert.deepEqual([u.days[0].cpuAvg, u.days[0].cpuMax, u.days[0].memAvg, u.days[0].vms], [6, 15, 8, 1]); // 지난 날 합성(평균 6·최대 15)
    assert.deepEqual([u.over[0].name, u.over[0].cpuTo], ['big-01', 2]);
  } finally { await t.close(); }
});

test('serviceUsage — 날짜별 vCPU·메모리 가중 합', async () => {
  const { serviceUsage } = await import('../src/service/usage.js');
  const t = await startServer(); const { kr, krDc1, tok } = await seed(t);
  try {
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-09' })).body.id;
    const ins = t.db.prepare('INSERT INTO vm_usage_daily (vcenter_id, vm_key, day, corp_id, cpu_n, cpu_max, cpu_sum, mem_n, mem_max, mem_sum) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const day = kstDay(Date.now());
    ins.run(vc, 'a', day, kr.id, 2, 40, 40, 2, 50, 60); // 평균 CPU 20·메모리 30
    ins.run(vc, 'b', day, kr.id, 1, 90, 90, 0, null, 0); // CPU 90 만, 메모리 못 읽음
    const svc = { corpCode: 'KR', roles: [{ vms: [{ vcenterId: vc, key: 'a', name: 'a', power: 'on', cpu: 2, memMb: 4096 }, { vcenterId: vc, key: 'b', name: 'b', power: 'on', cpu: 6, memMb: 8192 }] }] };
    const u = serviceUsage(t.db, svc);
    // CPU (20×2 + 90×6) ÷ 8 = 72.5, 최대 (40×2 + 90×6) ÷ 8 = 77.5 · 메모리는 a 만(못 읽은 b 는 분모에서도 뺌)
    assert.deepEqual(u.days, [{ day, vms: 2, cpuAvg: 72.5, cpuMax: 77.5, memAvg: 30, memMax: 50 }]);
    assert.deepEqual([u.totals.withSamples, u.totals.noData], [2, 2]); // 하루치라 판단 안 함
  } finally { await t.close(); }
});

test('엣지 — 켜진 VM 의 사용률 표본(quickStats), 꺼진 VM·호스트 MHz 모름은 싣지 않음, 표본만 바뀌면 재전송 안 함', async () => {
  const { parseObjects, summarize } = await import('../../edge/vcenter.js');
  const { vmHash } = await import('../../edge/agent.js');
  const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;
  const vm = (ref, power, host, extra = '') => `<objects><obj type="VirtualMachine">${ref}</obj>${prop('name', ref)}${prop('runtime.powerState', power)}${prop('runtime.host', host)}`
    + `${prop('summary.config.template', 'false')}${prop('summary.config.numCpu', '4')}${prop('summary.config.memorySizeMB', '8192')}${extra}</objects>`;
  const qs = prop('summary.quickStats.overallCpuUsage', '2000') + prop('summary.quickStats.guestMemoryUsage', '1024');
  const xml = `<objects><obj type="HostSystem">host-1</obj>${prop('name', 'esx-1')}${prop('summary.hardware.cpuMhz', '2500')}</objects>`
    + `<objects><obj type="HostSystem">host-2</obj>${prop('name', 'esx-2')}</objects>`
    + vm('vm-a', 'poweredOn', 'host-1', qs) + vm('vm-b', 'poweredOff', 'host-1', qs) + vm('vm-c', 'poweredOn', 'host-2', qs) + vm('vm-d', 'poweredOn', 'host-1');
  const list = summarize(parseObjects(`<x>${xml}</x>`)).vmList;
  const by = Object.fromEntries(list.map((v) => [v.key, v]));
  assert.deepEqual([by['vm-a'].cpuPct, by['vm-a'].memPct], [20, 12.5]); // 2000 ÷ (4 × 2500), 1024 ÷ 8192
  assert.equal('cpuPct' in by['vm-b'], false); // 꺼진 VM
  assert.equal('cpuPct' in by['vm-c'], false); assert.equal(by['vm-c'].memPct, 12.5); // 호스트 MHz 모름 → CPU 만 없음
  assert.equal('cpuPct' in by['vm-d'], false); assert.equal('memPct' in by['vm-d'], false); // quickStats 없음
  assert.equal(vmHash(list), vmHash(list.map((v) => ({ ...v, cpuPct: 99, memPct: 99 }))));
});

test('질문 주제 rightsize — VM 낱말 + 크기 낱말, 늘릴 것은 모자란·늘려야', () => {
  const sc = { corps: [{ id: 1, code: 'KR', name: '한국' }], dcs: [] };
  const p = (q) => parseQuestion(q, sc, Date.now());
  for (const q of ['크기 줄일 VM', '과하게 잡힌 VM', '줄일 수 있는 VM', '놀고 있는 가상 머신', 'rightsizing', 'VM 크기 맞추기', 'overprovisioned vm']) assert.deepEqual([p(q).topic, p(q).rsMode], ['rightsize', 'over'], q);
  for (const q of ['모자란 VM', '늘려야 할 VM', 'CPU 부족한 VM', 'undersized vm']) assert.deepEqual([p(q).topic, p(q).rsMode], ['rightsize', 'under'], q);
  assert.deepEqual(p('KR shop VM 크기 줄일').names, ['shop']);
  // 다른 주제는 그대로
  assert.equal(p('줄일 수 있는 것').topic, 'reclaim');
  assert.equal(p('오래 꺼진 VM').topic, 'vms');
  assert.equal(p('어제 옮긴 VM').topic, 'vmchanges');
  assert.equal(p('N+1 부족 클러스터').topic, 'clusters');
});
