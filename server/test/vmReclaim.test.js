// VM 메모리 회수(벌룬·스왑)·디스크 통합 필요·관리 연결 이상(엣지 0.19.0) — 엣지 파싱·해시·정제·점검 항목·가상화 볼 것·VM 화면·서비스.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize } from '../../edge/vcenter.js';
import { vmHash } from '../../edge/agent.js';
import { sanitizeVms, flagsOf } from '../src/vms/vms.js';
import { memReclaimOf } from '../src/compute/compute.js';

const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;
const vmXml = (ref, name, power, extra = '') => `<objects><obj type="VirtualMachine">${ref}</obj>${prop('name', name)}${prop('runtime.powerState', power)}${prop('summary.config.template', 'false')}${extra}</objects>`;

test('엣지 파싱 — 켜진 VM 만 벌룬·스왑, 통합 필요·연결 상태는 있으면 싣고 없으면 뺀다 · 해시는 벌룬·스왑을 뺀다', () => {
  const xml = vmXml('vm-1', 'app-01', 'poweredOn', prop('summary.quickStats.balloonedMemory', '512') + prop('summary.quickStats.swappedMemory', '0')
    + prop('runtime.consolidationNeeded', 'true') + prop('runtime.connectionState', 'connected'))
    + vmXml('vm-2', 'old-01', 'poweredOff', prop('summary.quickStats.balloonedMemory', '64') + prop('runtime.connectionState', 'inaccessible') + prop('runtime.consolidationNeeded', 'false'))
    + vmXml('vm-3', 'legacy-01', 'poweredOn', prop('summary.quickStats.balloonedMemory', ''));
  const by = Object.fromEntries(summarize(parseObjects(`<x>${xml}</x>`)).vmList.map((v) => [v.name, v]));
  assert.deepEqual([by['app-01'].balloonMb, by['app-01'].swapMb, by['app-01'].consolidate, by['app-01'].conn], [512, 0, true, 'connected']);
  assert.deepEqual(['balloonMb' in by['old-01'], by['old-01'].consolidate, by['old-01'].conn], [false, false, 'inaccessible']);
  assert.deepEqual(['balloonMb' in by['legacy-01'], 'swapMb' in by['legacy-01'], 'consolidate' in by['legacy-01'], 'conn' in by['legacy-01']], [false, false, false, false]); // '' 는 0 이 아님
  const a = by['app-01'];
  assert.equal(vmHash([a]), vmHash([{ ...a, balloonMb: 4096, swapMb: 10 }]));
  assert.notEqual(vmHash([a]), vmHash([{ ...a, conn: 'orphaned' }]));
});

test('정제·점검 항목 — 켜진 VM 만, 범위·형식, 못 읽은 값은 어느 항목에도 넣지 않는다', () => {
  const at = Date.now();
  const one = (v) => sanitizeVms([{ key: 'k', name: 'n', ...v }], at).items[0];
  assert.deepEqual((({ balloonMb, swapMb, consolidate, conn }) => [balloonMb, swapMb, consolidate, conn])(one({ power: 'on', balloonMb: '256', swapMb: 3, consolidate: true, conn: 'orphaned' })), [256, 3, 1, 'orphaned']);
  assert.deepEqual((({ balloonMb, swapMb, consolidate, conn }) => [balloonMb, swapMb, consolidate, conn])(one({ power: 'off', balloonMb: 256, consolidate: 'yes', conn: 'gone' })), [null, null, null, null]);
  assert.equal(one({ power: 'on', balloonMb: -1 }).balloonMb, null);
  const row = (x) => ({ power: 'on', snapshots: 0, balloon_mb: null, swap_mb: null, consolidate: null, conn: null, ...x });
  assert.deepEqual(flagsOf(row({}), at), []);
  assert.deepEqual(flagsOf(row({ balloon_mb: 0, swap_mb: 0, consolidate: 0, conn: 'connected' }), at), []);
  assert.deepEqual(flagsOf(row({ swap_mb: 1 }), at), ['memReclaim']);
  assert.deepEqual(flagsOf(row({ power: 'off', balloon_mb: 10 }), at), []);
  assert.deepEqual(flagsOf(row({ consolidate: 1, conn: 'inaccessible' }), at), ['consolidate', 'conn']);
  assert.deepEqual(flagsOf(row({ conn: 'disconnected' }), at), []); // 호스트 연결 끊김은 호스트 상태로
});

test('호스트 메모리 회수 글 — 호스트 사용률이 낮으면 메모리 제한·남은 스왑 가능성', () => {
  const vm = (name, b, s) => ({ name, power: 'on', flags: ['memReclaim'], balloonMb: b, swapMb: s });
  assert.equal(memReclaimOf({ vms: [{ name: 'x', power: 'on', flags: [] }] }), null);
  const hi = memReclaimOf({ memPct: 93, vms: [vm('a', 2048, 0), vm('b', 0, 100)] });
  assert.deepEqual([hi.count, hi.balloonMb, hi.swapMb, hi.vms], [2, 2048, 100, ['a', 'b']]);
  assert.match(hi.text, /^메모리 회수 중인 VM 2대\(벌룬 2 GB · 스왑 100 MB: a, b\) — 호스트 메모리가 모자란 신호입니다\(사용 93%\)/);
  assert.match(memReclaimOf({ memPct: 41, vms: [vm('a', 300, 0)] }).text, /호스트 메모리 사용 41% — 호스트 부족보다 VM 메모리 제한/);
  assert.match(memReclaimOf({ memPct: null, vms: [vm('a', 300, 0)] }).text, /호스트 메모리가 모자란 신호입니다 —/);
});

test('중앙 — 목록 필터·요약 수, 가상화 볼 것(호스트 줄·연결 이상), VM 칸 색, VM 화면, 서비스', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const esxA = await mk('esxi_host', 'esx-a');
    await mk('esxi_host', 'esx-b');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name, memUsedMb) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb });
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: [host('esx-a', 503316), host('esx-b', 104858)] }] },
    ] }), 200);
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'u-1', name: 'erp-app-01', power: 'on', host: 'esx-a', cpu: 4, memMb: 16384, balloonMb: 2048, swapMb: 0, consolidate: false, conn: 'connected' },
      { key: 'u-2', name: 'erp-app-02', power: 'on', host: 'esx-a', cpu: 4, memMb: 16384, balloonMb: 0, swapMb: 512, consolidate: false, conn: 'connected' },
      { key: 'u-3', name: 'erp-db-01', power: 'on', host: 'esx-b', cpu: 8, memMb: 65536, balloonMb: 0, swapMb: 0, consolidate: true, conn: 'connected' },
      { key: 'u-4', name: 'erp-old-01', power: 'off', host: 'esx-b', conn: 'orphaned' },
      { key: 'u-5', name: 'erp-web-01', power: 'on', host: 'esx-b', cpu: 2, memMb: 4096 }, // 옛 엣지 — 모름
    ] }), 200);

    const list = (q) => t.call(tok.krview, 'GET', `/api/vms${q}`).then((r) => r.body);
    const all = await list('');
    assert.deepEqual([all.summary.memReclaim, all.summary.consolidate, all.summary.conn], [2, 1, 1]);
    assert.equal(all.flags.memReclaim, '메모리 회수 중(벌룬·스왑)');
    assert.deepEqual((await list('?flag=memReclaim')).rows.map((v) => v.name), ['erp-app-01', 'erp-app-02']);
    assert.deepEqual((await list('?flag=conn')).rows.map((v) => [v.name, v.conn]), [['erp-old-01', 'orphaned']]);
    const web = all.rows.find((v) => v.name === 'erp-web-01');
    assert.deepEqual([web.balloonMb, web.swapMb, web.consolidate, web.conn, web.flags], [null, null, null, null, []]);

    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    const rec = v.checks.filter((k) => k.kind === 'memreclaim');
    assert.deepEqual(rec.map((k) => [k.level, k.host, k.deviceId]), [['warn', 'esx-a', esxA]]);
    assert.match(rec[0].text, /^esx-a: 메모리 회수 중인 VM 2대\(벌룬 2 GB · 스왑 512 MB: erp-app-01, erp-app-02\) — 호스트 메모리가 모자란 신호입니다\(사용 96%\)/);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'vmconn').map((k) => k.level), ['bad']);
    assert.match(v.checks.find((k) => k.kind === 'vmflags').text, /디스크 통합 필요 1대/);
    const cells = Object.fromEntries(v.clusters.flatMap((c) => c.hosts).flatMap((h) => h.vms).map((x) => [x.name, x]));
    assert.deepEqual([cells['erp-old-01'].tone, cells['erp-app-01'].tone, cells['erp-app-01'].balloonMb], ['bad', 'warn', 2048]);
    // 전체 볼 것에도 같은 판정
    const fleet = (await t.call(tok.krview, 'GET', '/api/compute/checks')).body;
    assert.ok(fleet.items.some((k) => k.kind === 'memreclaim' && k.host === 'esx-a'));

    const d1 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-2`)).body;
    assert.ok(d1.checks.some((c) => c.level === 'warn' && c.text.includes('호스트 스왑 512 MB') && c.text.includes('호스트 메모리가 모자란 신호')));
    const d3 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-3`)).body;
    assert.equal(d3.vm.consolidate, true);
    assert.ok(d3.checks.some((c) => c.text.startsWith('디스크 통합이 필요합니다')));
    const d4 = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}/vms/u-4`)).body;
    assert.ok(d4.checks.some((c) => c.level === 'bad' && c.text.includes('고아(호스트에 없음)')));

    // 요약 수 — 컴퓨팅 요약·아침 요약·주간 리포트
    const sum = (await t.call(tok.krview, 'GET', '/api/compute/summary')).body;
    assert.deepEqual([sum.vmMemReclaim, sum.vmConnBad, sum.vmConsolidate], [2, 1, 1]);
    assert.deepEqual((({ vmMemReclaim, vmConnBad }) => [vmMemReclaim, vmConnBad])((await t.call(tok.usadmin, 'GET', '/api/compute/summary')).body), [0, 0]);
    const { vmSignalCounts } = await import('../src/vms/vms.js');
    assert.deepEqual(vmSignalCounts(t.db, [kr.id]), { known: 4, memReclaim: 2, conn: 1, consolidate: 1 }); // erp-web-01 은 모름
    const { dailyBriefing, buildDailyPayload } = await import('../src/notify/daily.js');
    const krCorp = t.db.prepare('SELECT * FROM corporations WHERE id = ?').get(kr.id);
    const b = dailyBriefing(t.db, [krCorp]);
    assert.match(buildDailyPayload('text', b, '2026-12-19').text, /관리 연결 이상 VM 1\(고아·접근 불가\) · 메모리 회수 중인 VM 2\(벌룬·스왑\) · 디스크 통합 필요 VM 1/);
    const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
    const w = buildWeekly(t.db, [krCorp], weekStart(Date.now()));
    const lc = w.corporations[0].compute.lifecycle;
    assert.deepEqual([lc.vmSignalKnown, lc.vmMemReclaim, lc.vmConnBad, lc.vmConsolidate, w.totals.vmMemReclaim, w.totals.vmConnBad], [4, 2, 1, 1, 2, 1]);
    assert.ok(w.corporations[0].highlights.some((h) => h.tone === 'bad' && /고아·접근 불가인 VM 1대/.test(h.text)));
    assert.ok(w.corporations[0].highlights.some((h) => /메모리를 회수 중인\(벌룬·스왑\) VM 2대.*디스크 통합이 필요한 VM 도 1대/.test(h.text)));

    // 서비스 — 연결 이상은 문제, 메모리 회수는 주의
    const svc = (await t.call(tok.kradmin, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', key: 'erp', vmPatterns: ['erp-*'] })).body;
    const sd = (await t.call(tok.krview, 'GET', `/api/services/${svc.id}`)).body;
    const ins = sd.insights || sd.service?.insights;
    assert.ok(ins.some((x) => x.level === 'bad' && x.text.startsWith('관리 연결 이상 VM 1대(erp-old-01)')));
    assert.ok(ins.some((x) => x.level === 'warn' && x.text.startsWith('메모리 회수(벌룬·스왑) 중인 VM 2대')));
  } finally { await t.close(); }
});

test('질문 — 메모리 회수·디스크 통합·관리 연결 이상 VM', async () => {
  const { parseQuestion } = await import('../src/ask/parse.js');
  const one = (q) => { const o = parseQuestion(q); return [o.topic, o.vmFlag, o.unknown]; };
  assert.deepEqual(one('메모리 회수 중인 VM'), ['vms', 'memReclaim', []]);
  assert.deepEqual(one('스왑 쓰는 가상 머신'), ['vms', 'memReclaim', []]);
  assert.deepEqual(one('스냅숏 통합 필요 VM'), ['vms', 'consolidate', []]);
  assert.deepEqual(one('접근 불가 VM'), ['vms', 'conn', []]);
  assert.equal(parseQuestion('접근 불가 데이터스토어').topic, 'datastores'); // VM 낱말이 없으면 그대로
  assert.equal(parseQuestion('스냅숏 오래된 VM').vmFlag, 'snapshot');
});
