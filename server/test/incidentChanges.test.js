// 사건 직전 변경 — 영향 장비의 구성 변경·사람의 변경을 모아 원인 후보 '변경 직후 장애' 로. 같은 DC 다른 장비 변경은 목록에만, 다른 DC·2시간 밖은 제외.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('사건 직전 변경', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, dc) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: dc, type: 'network', name })).body.id;
    const sw = await mk('icn-sw-1', s.krDc1.id);
    const srv = await mk('icn-srv-1', s.krDc1.id);
    const far = await mk('pus-sw-1', s.krDc2.id);
    const at = Date.now();
    const cc = t.db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)');
    cc.run(s.kr.id, sw, at - 20 * 60000, 'firmware', '4.30', '4.31'); // 영향 장비 · 20분 전
    cc.run(s.kr.id, srv, at - 60 * 60000, 'firmware', '2.1', '2.2'); // 같은 DC 다른 장비
    cc.run(s.kr.id, far, at - 10 * 60000, 'firmware', '9', '10'); // 다른 DC — 제외
    cc.run(s.kr.id, sw, at - 3 * 3600000, 'firmware', '4.29', '4.30'); // 2시간 밖 — 제외
    await t.call(s.tok.krop, 'PATCH', `/api/corps/${s.kr.id}/devices/${sw}`, { owner: '네트워크팀' }); // 사람의 변경(지금)
    t.db.prepare("UPDATE audit_log SET ts = ? WHERE action = 'device.update'").run(at - 5 * 60000);

    const inc = Number(t.db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count) VALUES (?, ?, ?, ?, 1)').run(s.kr.id, s.krDc1.id, at, at).lastInsertRowid);
    t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail, incident_id) VALUES (?, ?, 'down', ?, '', ?)").run(s.kr.id, sw, at, inc);

    const d = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/incidents/${inc}`)).body;
    const ch = d.recentChanges;
    assert.ok(ch.some((c) => c.deviceName === 'icn-sw-1' && c.source === 'config' && c.detail === '4.30 → 4.31' && c.affected));
    assert.ok(ch.some((c) => c.deviceName === 'icn-sw-1' && c.source === 'audit' && c.user === 'krop'));
    assert.ok(ch.some((c) => c.deviceName === 'icn-srv-1' && !c.affected));
    assert.ok(!ch.some((c) => c.deviceName === 'pus-sw-1'), '다른 DC 제외');
    assert.ok(!ch.some((c) => c.detail === '4.29 → 4.30'), '2시간 밖 제외');
    assert.ok(ch[0].affected && !ch[ch.length - 1].affected, '영향 장비 먼저');
    const h = d.hypotheses[0];
    assert.match(h.title, /^변경 직후 장애: icn-sw-1 .* 변경$/);
    assert.match(h.evidence[0], /4\.30 → 4\.31/); // 담당자 수정(더 최근)이 아니라 구성 변경이 근거
    assert.equal(h.confidence, 'high'); // 30분 안 · 첫 장비
  } finally { await t.close(); }
});
