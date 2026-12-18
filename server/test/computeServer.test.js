// 물리 서버 한 대 — 하드웨어 구성 요소(나쁜 것 먼저)·살펴볼 것·ESXi 호스트의 VM(서비스·사용률)·호스트 할당·이벤트 기간·범위(404).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

const DAY = 86400000;

test('물리 서버 한 대 — 하드웨어·VM·서비스·이벤트·범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const soon = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
    const dev = async (body) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, ...body })).body.id;
    const vc = await dev({ type: 'vcenter', name: 'kr-vc-01' });
    const host = await dev({ type: 'esxi_host', name: 'kr-esx-01', vendor: 'Dell', warrantyUntil: soon });
    const srv = await dev({ type: 'server', name: 'kr-srv-01' });
    const at = Date.now();
    // Redfish(합성) — PSU 하나 위험, 팬 경고
    const comps = [
      { kind: 'fan', name: 'Fan 1', health: 'ok', reading: 7000, unit: 'RPM', threshold: null },
      { kind: 'psu', name: 'PS2 Status', health: 'critical', reading: null, unit: '', threshold: null },
      { kind: 'fan', name: 'Fan 2', health: 'warning', reading: 900, unit: 'RPM', threshold: 1000 },
      { kind: 'temp', name: 'Inlet', health: 'ok', reading: 22, unit: 'C', threshold: 40 },
    ];
    t.db.prepare('INSERT INTO device_hardware (device_id, corp_id, health, data, observed_at) VALUES (?, ?, ?, ?, ?)')
      .run(host, kr.id, 'critical', JSON.stringify({ health: 'critical', model: 'PowerEdge R660', serial: 'SV1', bios: '1.2.3', components: comps,
        logs: [{ at: at - 9 * DAY, severity: 'critical', message: 'old one', msgId: null, source: 'Sel' }, { at: at - DAY, severity: 'warning', message: 'Fan 2 low', msgId: 'FAN0001', source: 'Sel' },
          { at: at - 2 * 3600000, severity: 'critical', message: 'Power supply 2 input lost.', msgId: 'PSU0003', source: 'Sel' }] }), at);
    // 클러스터(호스트 코어·메모리)
    t.db.prepare(`INSERT INTO clusters (vcenter_id, cl_key, corp_id, name, host_count, active_count, status, hosts_json, updated_at) VALUES (?, 'c1', ?, 'prod', 1, 1, 'single', ?, ?)`)
      .run(vc, kr.id, JSON.stringify([{ name: 'kr-esx-01', connection: 'connected', maintenance: false, cores: 16, memTotalMb: 65536 }]), at);
    // VM 목록 — 켜진 2대(하나는 표본 있음)·꺼진 1대
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const vms = [
      { key: 'a', name: 'erp-web-01', power: 'on', host: 'kr-esx-01', cpu: 4, memMb: 8192, cpuPct: 30, memPct: 20 },
      { key: 'b', name: 'erp-db-01', power: 'on', host: 'kr-esx-01', cpu: 8, memMb: 16384 },
      { key: 'c', name: 'old-01', power: 'off', host: 'kr-esx-01', cpu: 2, memMb: 2048 },
    ];
    await fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms }) });
    await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] });
    // 이벤트 — 열린 CPU, 이틀 전 닫힌 장애, 30일 전 닫힌 것(기간 밖)
    const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, value, threshold, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(kr.id, host, 'breach:cpu', at - 3600000, null, 93, 90, '');
    ins.run(kr.id, host, 'down', at - 2 * DAY, at - 2 * DAY + 600000, null, null, '');
    ins.run(kr.id, host, 'down', at - 30 * DAY, at - 30 * DAY + 600000, null, null, '');

    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${host}`)).body;
    assert.deepEqual([d.server.name, d.server.model, d.server.modelFrom, d.server.datacenterCode], ['kr-esx-01', 'PowerEdge R660', 'bmc', krDc1.code]);
    assert.deepEqual(d.components.map((c) => c.name), ['PS2 Status', 'Fan 2', 'Fan 1', 'Inlet']); // 위험 → 경고 → 정상(부분·이름 순)
    assert.deepEqual(d.partSummary.find((p) => p.part === 'fan'), { part: 'fan', label: '팬', count: 2, bad: 0, warn: 1, tone: 'warn' });
    assert.deepEqual(d.events.map((e) => [e.kind, e.endedAt === null]), [['breach:cpu', true], ['down', false]]); // 열린 것 먼저, 14일 밖 제외
    const texts = d.checks.map((c) => `${c.level}:${c.text}`);
    assert.ok(texts[0].startsWith('bad:하드웨어 위험: PS2 Status'), texts[0]);
    assert.ok(texts.some((x) => x.startsWith('warn:하드웨어 경고: Fan 2')));
    assert.ok(texts.some((x) => x.startsWith('warn:열린 이벤트 1건: CPU 임계 초과')));
    assert.ok(texts.some((x) => x.startsWith('info:보증까지 ')));
    // BMC 하드웨어 기록 — 새것부터, 최근 7일 위험만 점검 줄에(9일 전 것은 세지 않음)
    assert.deepEqual(d.logs.map((l) => l.message), ['Power supply 2 input lost.', 'Fan 2 low', 'old one']);
    assert.ok(texts.includes('warn:BMC 하드웨어 기록 — 최근 7일 위험 1건: Power supply 2 input lost.'), texts.join('\n'));
    assert.deepEqual(d.server.hw.logs7d, { critical: 1, warning: 1 });
    assert.ok(texts.some((x) => x.includes('영향받는 서비스: ERP (켜진 VM 2대)')));
    assert.deepEqual(d.services.map((x) => x.name), ['ERP']);
    // ESXi — VM(켜진 것 먼저)·서비스·마지막 표본, 호스트 할당 = 켜진 VM 설정 합 ÷ 물리
    assert.deepEqual(d.host.vms.map((v) => [v.name, v.service?.name ?? null, v.cpuPct]), [['erp-db-01', 'ERP', null], ['erp-web-01', 'ERP', 30], ['old-01', null, null]]);
    assert.deepEqual([d.host.cluster, d.host.cores, d.host.vmsOn, d.host.vcpuOn, d.host.vcpuRatio, d.host.memAllocPct], ['prod', 16, 2, 12, 0.75, 37.5]);

    // 일반 서버 — host 없음, 하드웨어 보고 없음
    const ds = (await t.call(tok.krview, 'GET', `/api/compute/servers/${srv}`)).body;
    assert.equal(ds.host, null); assert.deepEqual(ds.components, []); assert.equal(ds.logs, null); // 기록 모름
    // 범위 — 다른 법인 404, 서버 종류 아님 404
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers/${host}`)).status, 404);
    assert.equal((await t.call(tok.krview, 'GET', `/api/compute/servers/${vc}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', `/api/compute/servers/${host}`)).status, 200); // 중앙은 조회 가능
  } finally { await t.close(); }
});
