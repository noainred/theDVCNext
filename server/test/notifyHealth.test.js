// 알림 채널 건강 — 최근 끝난 전송이 실패면 failing(재시도 대기 포함), 성공 뒤면 ok, 기록 없으면 idle. 현황 경고 API 는 사용 중인 채널만·중앙 역할만.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('알림 채널 건강', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, enabled = true) => (await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name, format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, enabled })).body;
    const a = await mk('a'); const b = await mk('b'); const c = await mk('c'); const off = await mk('off', false);
    const ins = (ch, status, attempts, err = '') => t.db.prepare("INSERT INTO notify_outbox (channel_id, phase, payload, status, attempts, next_at, last_error, created_at, sent_at) VALUES (?, 'open', '{}', ?, ?, 0, ?, ?, ?)")
      .run(ch.id, status, attempts, err, Date.now(), status === 'sent' ? Date.now() : null);
    ins(a, 'sent', 1); ins(a, 'failed', 5, 'HTTP 500'); // 마지막이 실패
    ins(b, 'failed', 5, 'HTTP 404'); ins(b, 'sent', 1); // 실패 뒤 성공 → ok
    ins(c, 'pending', 2, '연결 시간 초과'); // 재시도 대기 중
    ins(off, 'failed', 5, 'x');

    const list = (await t.call(s.tok.cview, 'GET', '/api/notify/channels')).body;
    const h = Object.fromEntries(list.map((x) => [x.name, x.health]));
    assert.equal(h.a.state, 'failing'); assert.equal(h.a.lastError, 'HTTP 500'); assert.equal(h.a.failed24h, 1); assert.equal(h.a.sent24h, 1);
    assert.equal(h.b.state, 'ok'); assert.equal(h.b.lastError, '');
    assert.equal(h.c.state, 'failing'); assert.equal(h.c.retrying, true); assert.equal(h.c.pending, 1);

    const r = (await t.call(s.tok.cview, 'GET', '/api/notify/health')).body;
    assert.equal(r.channels, 3);
    assert.deepEqual(r.failing.map((x) => x.name), ['a', 'c']); // 중지된 채널은 경고하지 않음
    assert.equal((await t.call(s.tok.kradmin, 'GET', '/api/notify/health')).status, 403);
  } finally { await t.close(); }
});
