// 바쁜 VM — ESXi 호스트 CPU·준비율·메모리 이벤트에 그 호스트에서 가장 많이 쓰는 VM(마지막 표본, 절대량 순)을 알림 본문·대응 가이드에 붙인다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { busyVms, busyText } from '../src/vms/busy.js';
import { escalateUnacked, buildPayload } from '../src/notify/notify.js';

test('바쁜 VM — 절대량 순 · 표본 없음/꺼짐 제외 · 알림 본문 · 대응 가이드', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const dev = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    await dev('vcenter', 'kr-vc-01');
    const host = await dev('esxi_host', 'kr-esx-01');
    const srv = await dev('server', 'kr-srv-01');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const vms = [
      { key: 'a', name: 'small-01', power: 'on', host: 'kr-esx-01', cpu: 1, memMb: 4096, cpuPct: 95, memPct: 50 }, // 0.95 vCPU · 2GB
      { key: 'b', name: 'big-01', power: 'on', host: 'kr-esx-01', cpu: 8, memMb: 32768, cpuPct: 60, memPct: 10 }, // 4.8 vCPU · 3.2GB
      { key: 'c', name: 'nosample-01', power: 'on', host: 'kr-esx-01', cpu: 16, memMb: 65536 },
      { key: 'd', name: 'off-01', power: 'off', host: 'kr-esx-01', cpu: 16, memMb: 65536, cpuPct: 99, memPct: 99 },
    ];
    const r = await fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms }) });
    assert.equal(r.status, 200);

    assert.deepEqual(busyVms(t.db, host, 'breach:cpu').map((v) => [v.name, v.pct, v.used, v.unit]), [['big-01', 60, 4.8, 'vCPU'], ['small-01', 95, 1, 'vCPU']]);
    assert.deepEqual(busyVms(t.db, host, 'breach:memory').map((v) => [v.name, v.used, v.unit]), [['big-01', 3.2, 'GB'], ['small-01', 2, 'GB']]);
    assert.deepEqual(busyVms(t.db, host, 'breach:disk'), []);
    assert.equal(busyText(busyVms(t.db, host, 'breach:ready')), 'big-01 60%(약 4.8 vCPU)·small-01 95%(약 1 vCPU)');

    // 본문 — 복구에는 붙이지 않음
    const ev = { kind: 'breach:cpu', corpCode: 'KR', deviceName: 'kr-esx-01', value: 93, threshold: 90, detail: '', busy: 'big-01 60%(약 4.8 vCPU)' };
    assert.match(buildPayload('slack', 'open', ev).text, / · 바쁜 VM\(마지막 표본\) big-01 60%\(약 4\.8 vCPU\)$/);
    assert.doesNotMatch(buildPayload('slack', 'close', ev).text, /바쁜 VM/);

    // 재알림 경로로 실제 연결 확인 — ESXi 호스트 CPU 이벤트에만 붙고 일반 서버에는 없다
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'g', format: 'generic', url: 'https://hooks.example.com/g', targetAll: true, kinds: ['breach:cpu'], onOpen: false, onClose: false, escalateMin: 30, groupIncidents: false });
    const at = Date.now();
    const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, value, threshold, detail) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const eHost = Number(ins.run(kr.id, host, 'breach:cpu', at - 40 * 60000, 93, 90, '').lastInsertRowid);
    const eSrv = Number(ins.run(kr.id, srv, 'breach:cpu', at - 40 * 60000, 93, 90, '').lastInsertRowid);
    assert.equal(escalateUnacked(t.db, at), 2);
    const payload = (id) => JSON.parse(t.db.prepare("SELECT payload FROM notify_outbox WHERE phase = 'escalate' AND event_id = ?").get(id).payload);
    const ph = payload(eHost);
    assert.match(ph.text, /바쁜 VM\(마지막 표본\) big-01 60%\(약 4\.8 vCPU\)·small-01 95%/);
    assert.deepEqual(ph.event.busyVms.map((v) => v.name), ['big-01', 'small-01']);
    assert.doesNotMatch(payload(eSrv).text, /바쁜 VM/);
    assert.deepEqual(payload(eSrv).event.busyVms, []);

    // 대응 가이드 — ESXi CPU 이벤트는 목록, 다른 장비는 null
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${eHost}/guide`)).body;
    assert.deepEqual(g.busyVms.map((v) => v.name), ['big-01', 'small-01']);
    assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${eSrv}/guide`)).body.busyVms, null);
  } finally { await t.close(); }
});
