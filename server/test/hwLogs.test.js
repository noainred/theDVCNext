// BMC 하드웨어 기록 → 하드웨어 이벤트 내용의 원인 한 줄 · 대응 가이드 'BMC 하드웨어 기록'.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('하드웨어 이벤트 — BMC 기록 원인 한 줄 · 대응 가이드에 기록', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const dev = async (name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name })).body.id;
    const a = await dev('kr-srv-01');
    const b = await dev('kr-srv-02');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const now = Date.now();
    const hwA = { health: 'critical', components: [{ kind: 'psu', name: 'PS2', health: 'critical' }],
      logs: [{ at: now - 3600000, severity: 'warning', message: 'Redundancy lost', source: 'Sel' }, { at: now - 7200000, severity: 'critical', message: 'PS2 input lost', msgId: 'PSU0003', source: 'Sel' }] };
    const hwB = { health: 'warning', components: [{ kind: 'fan', name: 'Fan 1', health: 'warning' }] }; // 옛 엣지 — 기록 없음
    const r = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: now, devices: [{ name: 'kr-srv-01', state: 'up', hardware: hwA }, { name: 'kr-srv-02', state: 'up', hardware: hwB }] }) });
    assert.equal(r.status, 200);
    const ev = (id) => t.db.prepare("SELECT id, detail FROM events WHERE device_id = ? AND kind = 'hardware' AND ended_at IS NULL").get(id);
    assert.equal(ev(a).detail, '심각: 전원공급장치 PS2 · BMC 기록: PS2 input lost'); // 심각이면 위험 기록 먼저
    assert.equal(ev(b).detail, '경고: 팬 Fan 1');
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${ev(a).id}/guide`)).body;
    assert.deepEqual(g.hwLogs.logs.map((l) => [l.severity, l.message, l.msgId]), [['warning', 'Redundancy lost', null], ['critical', 'PS2 input lost', 'PSU0003']]);
    assert.equal(g.hwLogs.observedAt, now);
    assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${ev(b).id}/guide`)).body.hwLogs, null);
  } finally { await t.close(); }
});
