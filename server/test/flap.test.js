// 플래핑 억제 — 같은 장비·같은 종류가 판정 시간 안에 N 번째로 열리면 '플래핑' 알림 1건, 그 뒤 열림·닫힘은 알림 없음(기록은 남음).
// 설정 검증(0=끔, 3~20 · 10~1440분), 권한(중앙 관리자만 변경, 중앙 조회자는 읽기, 법인 사용자 403), 끄면 평소대로.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('플래핑 억제', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-flap' });
    const ch = (await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '전체', format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, groupIncidents: true })).body;
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const rep = (state) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ devices: [{ name: 'kr-flap', state }] }) }).then((r) => r.json());
    const sent = () => t.db.prepare('SELECT phase, payload FROM notify_outbox WHERE channel_id = ? ORDER BY id').all(ch.id).map((r) => ({ phase: r.phase, text: JSON.parse(r.payload).text, flap: JSON.parse(r.payload).event?.flapping }));

    // 설정 API
    assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/settings/alerting')).status, 403);
    assert.deepEqual((await t.call(s.tok.cview, 'GET', '/api/settings/alerting')).body.flapCount, 4);
    assert.equal((await t.call(s.tok.cview, 'PUT', '/api/settings/alerting', { flapCount: 3, flapWindowMin: 60 })).status, 403);
    for (const b of [{ flapCount: 2, flapWindowMin: 60 }, { flapCount: 21, flapWindowMin: 60 }, { flapCount: 3, flapWindowMin: 5 }, { flapCount: '3', flapWindowMin: 60 }]) {
      assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/alerting', b)).status, 400, JSON.stringify(b));
    }
    assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/alerting', { flapCount: 3, flapWindowMin: 60 })).status, 200);

    await rep('up');
    for (let i = 0; i < 5; i++) { await rep('down'); await rep('up'); }
    const rows = sent();
    // 1·2 번째: 발생·복구 정상 / 3 번째: 플래핑 1건 / 4·5 번째 및 3 번째 이후 복구: 없음
    assert.deepEqual(rows.map((r) => r.phase), ['open', 'close', 'open', 'close', 'open'], JSON.stringify(rows));
    assert.match(rows[4].text, /^\[플래핑\] KR kr-flap — 장애 .*60분 동안 3번 열림/);
    assert.deepEqual(rows[4].flap, { count: 3, windowMin: 60 });
    const ev = t.db.prepare("SELECT COUNT(*) AS n, SUM(flapping) AS f FROM events WHERE kind = 'down'").get();
    assert.equal(ev.n, 5); assert.equal(ev.f, 3); // 기록은 모두 남고 3~5 번째가 플래핑 표시
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events`)).body;
    assert.equal(list.filter((e) => e.flapping).length, 3);

    // 끄면 평소대로
    assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/alerting', { flapCount: 0, flapWindowMin: 60 })).status, 200);
    const before = sent().length;
    await rep('down'); await rep('up');
    assert.deepEqual(sent().slice(before).map((r) => r.phase), ['open', 'close']);
  } finally { await t.close(); }
});
