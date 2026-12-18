// VM 자원 제한(limit, 엣지 0.24.0) — 엣지 파싱·해시·정제·점검 항목·변경 기록·메모리 회수 원인·VM 화면·질문.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize } from '../../edge/vcenter.js';
import { vmHash } from '../../edge/agent.js';
import { sanitizeVms, flagsOf, flagSql, limitOf } from '../src/vms/vms.js';
import { diffVms } from '../src/vms/changes.js';
import { memReclaimOf } from '../src/compute/compute.js';

const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:long">${v}</val></propSet>`;
const vmXml = (ref, name, extra = '') => `<objects><obj type="VirtualMachine">${ref}</obj>${prop('name', name)}${prop('runtime.powerState', 'poweredOn')}${prop('summary.config.template', 'false')}${extra}</objects>`;

test('엣지 파싱 — 메모리·CPU 제한을 싣고(-1 = 없음), 못 읽으면 뺀다 · 해시는 제한을 포함한다', () => {
  const xml = vmXml('vm-1', 'app-01', prop('resourceConfig.memoryAllocation.limit', '4096') + prop('resourceConfig.cpuAllocation.limit', '-1'))
    + vmXml('vm-2', 'app-02', prop('resourceConfig.memoryAllocation.limit', '-1') + prop('resourceConfig.cpuAllocation.limit', '2000'))
    + vmXml('vm-3', 'legacy-01', prop('resourceConfig.memoryAllocation.limit', ''));
  const by = Object.fromEntries(summarize(parseObjects(`<x>${xml}</x>`)).vmList.map((v) => [v.name, v]));
  assert.deepEqual([by['app-01'].memLimitMb, by['app-01'].cpuLimitMhz], [4096, -1]);
  assert.deepEqual([by['app-02'].memLimitMb, by['app-02'].cpuLimitMhz], [-1, 2000]);
  assert.deepEqual(['memLimitMb' in by['legacy-01'], 'cpuLimitMhz' in by['legacy-01']], [false, false]); // '' 는 0 이 아님
  const a = by['app-01'];
  assert.notEqual(vmHash([a]), vmHash([{ ...a, memLimitMb: -1 }])); // 제한을 풀면 다시 보낸다
});

test('정제·판정 — 범위, 설정 메모리 이상의 메모리 제한은 문제 아님, SQL 과 flagsOf 가 같다', () => {
  const at = Date.now();
  const one = (v) => sanitizeVms([{ key: 'k', name: 'n', power: 'off', ...v }], at).items[0];
  assert.deepEqual((({ memLimitMb, cpuLimitMhz }) => [memLimitMb, cpuLimitMhz])(one({ memLimitMb: '-1', cpuLimitMhz: 3000 })), [-1, 3000]);
  assert.deepEqual((({ memLimitMb, cpuLimitMhz }) => [memLimitMb, cpuLimitMhz])(one({ memLimitMb: -2, cpuLimitMhz: 'x' })), [null, null]);
  assert.deepEqual((({ memLimitMb, cpuLimitMhz }) => [memLimitMb, cpuLimitMhz])(one({})), [null, null]);
  assert.equal(one({ power: 'off', memLimitMb: 1024 }).memLimitMb, 1024); // 꺼진 VM 도 설정이라 싣는다

  const row = (x) => ({ power: 'on', snapshots: 0, mem_mb: 8192, mem_limit_mb: null, cpu_limit_mhz: null, ...x });
  const cases = [
    [{}, null], [{ mem_limit_mb: -1, cpu_limit_mhz: -1 }, null],
    [{ mem_limit_mb: 8192 }, null], [{ mem_limit_mb: 16384 }, null], // 설정 메모리 이상 = 실제로 묶지 않음
    [{ mem_limit_mb: 4096 }, { memMb: 4096, cpuMhz: null }], [{ mem_limit_mb: 0 }, { memMb: 0, cpuMhz: null }],
    [{ mem_limit_mb: 4096, mem_mb: null }, null], // 설정 메모리를 모르면 견줄 수 없다
    [{ cpu_limit_mhz: 1500 }, { memMb: null, cpuMhz: 1500 }], [{ mem_limit_mb: 1024, cpu_limit_mhz: 0 }, { memMb: 1024, cpuMhz: 0 }],
  ];
  for (const [x, want] of cases) {
    const r = row(x);
    assert.deepEqual(limitOf(r), want, JSON.stringify(x));
    assert.equal(flagsOf(r, at).includes('limit'), want !== null, JSON.stringify(x));
  }
  assert.match(flagSql('limit', at)[0], /mem_limit_mb >= 0 AND m\.mem_mb IS NOT NULL AND m\.mem_limit_mb < m\.mem_mb\) OR m\.cpu_limit_mhz >= 0/);
});

test('변경 기록 — 둘 다 알 때만, 옛 엣지에서 처음 받은 값은 바뀐 것이 아니다', () => {
  const p = (x) => new Map([['k', { name: 'n', power: 'on', host_name: 'h', cpu: 2, mem_mb: 4096, ds_keys: null, nets: null, mem_limit_mb: null, cpu_limit_mhz: null, ...x }]]);
  const v = (x) => [{ key: 'k', name: 'n', power: 'on', host: 'h', cpu: 2, memMb: 4096, dsKeys: null, nets: null, memLimitMb: null, cpuLimitMhz: null, ...x }];
  const kinds = (a, b) => diffVms(p(a), v(b)).filter((c) => c.kind === 'limit').map((c) => [c.before, c.after]);
  assert.deepEqual(kinds({}, { memLimitMb: 2048, cpuLimitMhz: -1 }), []);
  assert.deepEqual(kinds({ mem_limit_mb: -1, cpu_limit_mhz: -1 }, { memLimitMb: 2048, cpuLimitMhz: -1 }), [['-1/-1', '2048/-1']]);
  assert.deepEqual(kinds({ mem_limit_mb: -1, cpu_limit_mhz: -1 }, { memLimitMb: -1, cpuLimitMhz: -1 }), []);
  assert.deepEqual(kinds({ mem_limit_mb: -1, cpu_limit_mhz: -1 }, {}), []); // 이번에 못 읽음
});

test('호스트 메모리 회수 글 — 제한을 알면 원인을 가른다', () => {
  const vm = (name, b, limit = null, limitKnown = false) => ({ name, power: 'on', flags: ['memReclaim'], balloonMb: b, swapMb: 0, limit, limitKnown });
  assert.match(memReclaimOf({ memPct: 40, vms: [vm('a', 512, { memMb: 2048, cpuMhz: null }, true)] }).text, /— 메모리 제한\(limit\)이 설정 메모리보다 낮게 걸려 있습니다 — 호스트 부족이 아니라 제한 때문/);
  assert.match(memReclaimOf({ memPct: 95, vms: [vm('a', 512, { memMb: 2048, cpuMhz: null }, true), vm('b', 4096, null, true)] }).text,
    /— 1대\(a\)는 메모리 제한\(limit\) 때문, 나머지는 호스트 메모리가 모자란 신호입니다\(사용 95%\)/);
  assert.match(memReclaimOf({ memPct: 40, vms: [vm('a', 512, { memMb: 2048, cpuMhz: null }, true), vm('b', 300, null, true)] }).text, /나머지는 지나간 압박에서 남은 스왑일 수 있습니다/);
  assert.match(memReclaimOf({ memPct: 40, vms: [vm('a', 300, null, true)] }).text, /호스트 메모리 사용 40% — 메모리 제한도 없어 지나간 압박/);
  assert.match(memReclaimOf({ memPct: 40, vms: [vm('a', 300, null, false)] }).text, /호스트 부족보다 VM 메모리 제한\(limit\)이나 지나간 압박/); // 옛 엣지 — 모름
});

test('중앙 — 목록 필터·요약 수, 가상화 볼 것, VM 화면 줄, 변경 기록, 질문', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    await mk('esxi_host', 'esx-a');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name, memUsedMb) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 80000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb });
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: [host('esx-a', 157286)] }] },
    ] }), 200);
    const vms = (devLimit) => [
      { key: 'u-1', name: 'dev-app-01', power: 'on', host: 'esx-a', cpu: 4, memMb: 16384, balloonMb: 3072, swapMb: 0, memLimitMb: 8192, cpuLimitMhz: -1 },
      { key: 'u-2', name: 'dev-app-02', power: 'on', host: 'esx-a', cpu: 4, memMb: 16384, balloonMb: 0, swapMb: 0, memLimitMb: devLimit, cpuLimitMhz: -1 },
      { key: 'u-3', name: 'batch-01', power: 'on', host: 'esx-a', cpu: 4, memMb: 8192, balloonMb: 0, swapMb: 0, memLimitMb: -1, cpuLimitMhz: 2500 },
      { key: 'u-4', name: 'web-01', power: 'on', host: 'esx-a', cpu: 2, memMb: 4096, balloonMb: 0, swapMb: 0, memLimitMb: -1, cpuLimitMhz: -1 },
      { key: 'u-5', name: 'old-01', power: 'on', host: 'esx-a', cpu: 2, memMb: 4096 }, // 옛 엣지 — 모름
    ];
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: vms(-1) }), 200);

    const list = (q) => t.call(tok.krview, 'GET', `/api/vms${q}`).then((r) => r.body);
    const all = await list('');
    assert.equal(all.summary.limit, 2);
    assert.equal(all.flags.limit, '자원 제한(limit)');
    assert.deepEqual((await list('?flag=limit')).rows.map((v) => v.name).sort(), ['batch-01', 'dev-app-01']);
    const old = all.rows.find((v) => v.name === 'old-01');
    assert.deepEqual([old.memLimitMb, old.cpuLimitMhz, old.flags], [null, null, []]);

    // 가상화 볼 것 — 호스트 사용 30% 라 회수 원인 = 제한
    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    const rec = v.checks.find((k) => k.kind === 'memreclaim');
    assert.match(rec.text, /^esx-a: 메모리 회수 중인 VM 1대\(벌룬 3 GB: dev-app-01\) — 메모리 제한\(limit\)이 설정 메모리보다 낮게/);
    assert.match(v.checks.find((k) => k.kind === 'vmflags').text, /자원 제한\(limit\) 2대/);
    const cells = Object.fromEntries(v.clusters.flatMap((c) => c.hosts).flatMap((h) => h.vms).map((x) => [x.name, x]));
    assert.deepEqual([cells['dev-app-01'].limit, cells['web-01'].limit, cells['web-01'].limitKnown, cells['old-01'].limitKnown], [{ memMb: 8192, cpuMhz: null }, null, true, false]);

    // VM 화면 — 회수 중이면 회수 줄 하나(원인 = 제한), CPU 제한은 vCPU 최대치에 견준다(코어 2,500 MHz × 4 = 10,000)
    const d1 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-1`)).body;
    assert.deepEqual([d1.vm.memLimitMb, d1.vm.cpuLimitMhz], [8192, -1]);
    assert.ok(d1.checks.some((c) => c.level === 'warn' && c.text.includes('메모리 제한(limit) 8 GB 이 설정 메모리 16 GB 보다 낮습니다')));
    assert.ok(!d1.checks.some((c) => c.text.startsWith('메모리 제한(limit)')));
    const d3 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-3`)).body;
    assert.ok(d3.checks.some((c) => c.level === 'warn' && c.text.startsWith('CPU 제한(limit) 2,500 MHz — vCPU 4개 최대(약 10,000 MHz)의 25%')));
    const d4 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-4`)).body;
    assert.ok(!d4.checks.some((c) => /제한\(limit\)/.test(c.text)));

    // 제한을 새로 걸면 — 변경 기록 + 회수 없이도 메모리 제한 줄
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: vms(4096) }), 200);
    const ch = (await t.call(tok.krview, 'GET', '/api/vms/changes?kind=limit')).body;
    const rows = ch.rows || ch.items;
    assert.deepEqual(rows.filter((c) => c.kind === 'limit').map((c) => [c.name, c.before, c.after]), [['dev-app-02', '-1/-1', '4096/-1']]);
    const d2 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-2`)).body;
    assert.ok(d2.checks.some((c) => c.level === 'warn' && c.text.startsWith('메모리 제한(limit) 4 GB — 설정 메모리 16 GB 중 넘는 만큼은')));
    assert.ok(d2.changes.rows.some((c) => c.kind === 'limit'));

    // 질문 — '메모리 제한 걸린 VM' · 범위 밖 VLAN 은 전체가 아니라 0대
    const ask = async (q) => (await t.call(tok.krview, 'POST', '/api/ask', { q })).body;
    const a = await ask('메모리 제한 걸린 VM');
    assert.deepEqual([a.topic, a.rows.map((x) => x.name).sort()], ['vms', ['batch-01', 'dev-app-01', 'dev-app-02']]);
    const b = await ask('VLAN 5000 VM');
    assert.deepEqual([b.topic, b.rows.length], ['vms', 0]);
  } finally { await t.close(); }
});

test('질문 해석 — 자원 제한 낱말', async () => {
  const { parseQuestion } = await import('../src/ask/parse.js');
  const one = (q) => { const o = parseQuestion(q); return [o.topic, o.vmFlag, o.unknown]; };
  for (const q of ['메모리 제한 걸린 VM', 'limit 걸린 VM', 'CPU 제한 VM', '리소스 제한 있는 가상 머신', '자원 제한 VM']) assert.deepEqual(one(q), ['vms', 'limit', []], q);
  assert.equal(parseQuestion('메모리 회수 중인 VM').vmFlag, 'memReclaim');
  assert.equal(parseQuestion('VLAN 5000 VM').vmVlan, 5000);
});
