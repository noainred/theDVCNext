// 미확인 재알림 — 확인되지 않고 열린 이벤트를 escalate_min 뒤 한 번만 다시 보낸다. 확인·무음·닫힘·24시간 넘은 것·대상 밖 법인·종류 밖은 제외.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { escalateUnacked, buildPayload } from '../src/notify/notify.js';

test('재알림 본문', () => {
  const p = buildPayload('slack', 'escalate', { kind: 'down', corpCode: 'KR', deviceName: 'a', unackedMin: 31, detail: '' });
  assert.equal(p.text, '[미확인 31분] KR a — 장애');
});

test('검증 — 범위, 발생·복구를 끈 재알림 전용 채널 허용', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = (extra) => t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: `c${Math.random()}`, format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, ...extra });
    assert.equal((await mk({ escalateMin: -1 })).status, 400);
    assert.equal((await mk({ escalateMin: '30' })).status, 400);
    assert.equal((await mk({ onOpen: false, onClose: false })).status, 400);
    const ok = await mk({ onOpen: false, onClose: false, escalateMin: 30 });
    assert.equal(ok.status, 201); assert.equal(ok.body.escalateMin, 30);
    assert.equal((await t.call(s.tok.cview, 'POST', '/api/notify/channels', { name: 'z', url: 'https://hooks.example.com/z', escalateMin: 5 })).status, 403);
  } finally { await t.close(); }
});

test('대상 고르기 — 한 번만 · 확인/무음/닫힘/오래됨/대상 밖/종류 밖 제외 · 사건 묶기는 사건당 한 번', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = async (corp, dc, name, tok) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name })).body.id;
    const k1 = await dev(s.kr, s.krDc1, 'kr-1', s.tok.kradmin);
    const k2 = await dev(s.kr, s.krDc1, 'kr-2', s.tok.kradmin);
    const u1 = await dev(s.us, s.usDc1, 'us-1', s.tok.usadmin);
    const ch = (await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'mgr', format: 'slack', url: 'https://hooks.example.com/m', targetAll: false, targetCorpIds: [s.kr.id], kinds: ['down', 'check'], onOpen: false, onClose: false, escalateMin: 30, groupIncidents: false })).body;
    const at = Date.now();
    const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail, muted, acked_at, incident_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const ev = (corp, d, kind, ago, { ended = null, muted = 0, acked = null, inc = null } = {}) => Number(ins.run(corp, d, kind, at - ago * 60000, ended, '', muted, acked, inc).lastInsertRowid);
    const target = ev(s.kr.id, k1, 'down', 45);
    ev(s.kr.id, k2, 'down', 10); // 아직 30분 안 됨
    ev(s.kr.id, k2, 'check', 40, { acked: at - 60000 }); // 확인됨
    ev(s.kr.id, k2, 'check', 40, { muted: 1 }); // 무음
    ev(s.kr.id, k2, 'check', 40, { ended: at - 1000 }); // 닫힘
    ev(s.kr.id, k2, 'check', 60 * 25); // 24시간 넘음
    ev(s.kr.id, k2, 'hardware', 40); // 종류 밖
    ev(s.us.id, u1, 'down', 40); // 대상 밖 법인
    assert.equal(escalateUnacked(t.db, at), 1);
    const row = t.db.prepare("SELECT * FROM notify_outbox WHERE phase = 'escalate'").get();
    assert.equal(row.channel_id, ch.id); assert.equal(row.event_id, target);
    assert.equal(JSON.parse(row.payload).text, '[미확인 45분] KR kr-1 — 장애');
    assert.equal(escalateUnacked(t.db, at + 60000), 0); // 한 번만

    // 사건 묶기 채널: 같은 사건의 이벤트 3건이면 1건만
    t.db.prepare('UPDATE notify_channels SET group_incidents = 1 WHERE id = ?').run(ch.id);
    const inc = Number(t.db.prepare('INSERT INTO incidents (corp_id, opened_at, last_event_at, event_count) VALUES (?, ?, ?, 3)').run(s.kr.id, at, at).lastInsertRowid);
    for (let i = 0; i < 3; i++) ev(s.kr.id, k2, 'down', 35 + i, { inc });
    assert.equal(escalateUnacked(t.db, at + 120000), 1);
    assert.equal(escalateUnacked(t.db, at + 180000), 0);

    // 확인(ack) API 로 확인한 뒤 열린 새 이벤트도 확인되면 안 나간다
    const e2 = ev(s.kr.id, k1, 'check', 31);
    assert.equal((await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/events/${e2}/ack`)).status, 200);
    assert.equal(escalateUnacked(t.db, at + 240000), 0);
    // 채널을 끄면 아무것도
    ev(s.kr.id, k1, 'down', 50);
    t.db.prepare('UPDATE notify_channels SET enabled = 0').run();
    assert.equal(escalateUnacked(t.db, at + 300000), 0);
  } finally { await t.close(); }
});
