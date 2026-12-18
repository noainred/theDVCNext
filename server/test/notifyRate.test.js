// 알림 채널 속도 제한 — 분당 한도를 넘으면 한도 - 1 건은 그대로, 나머지는 묶음 1건. 한도가 찬 채널은 기다리고 다른 채널을 막지 않는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { deliverDue, collapseOverflow, buildDigestPayload } from '../src/notify/notify.js';

const fakeFetch = (log) => async (url, init) => { log.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => '' }; };

test('묶음 본문 — 발생·복구 수와 앞 5건', () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ phase: i < 6 ? 'open' : 'close', payload: JSON.stringify({ text: `줄${i}` }) }));
  const p = buildDigestPayload('slack', rows);
  assert.match(p.text, /8건을 한 번에.*발생 6 · 복구 2 · 기타 0/);
  assert.match(p.text, /- 줄4\n… 외 3건/);
  assert.equal(buildDigestPayload('generic', rows).digest.items.length, 8);
});

test('한도 검증 · 넘치면 묶음 · 한도 찬 채널은 다음 창까지 기다리고 다른 채널은 보낸다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = (name, url, extra) => t.call(s.tok.admin, 'POST', '/api/notify/channels', { name, format: 'generic', url, targetAll: true, ...extra });
    assert.equal((await mk('x', 'https://hooks.example.com/x', { ratePerMin: 601 })).status, 400);
    assert.equal((await mk('y', 'https://hooks.example.com/y', { ratePerMin: '' })).status, 400); // 빈 값은 0 이 아니다
    const a = (await mk('A', 'https://hooks.example.com/a', { ratePerMin: 5 })).body;
    const b = (await mk('B', 'https://hooks.example.com/b', { ratePerMin: 0 })).body;
    assert.equal(a.ratePerMin, 5); assert.equal(b.ratePerMin, 0);
    const at = Date.now();
    const ins = t.db.prepare("INSERT INTO notify_outbox (channel_id, event_id, phase, payload, next_at, created_at) VALUES (?, NULL, 'open', ?, ?, ?)");
    for (let i = 0; i < 12; i++) ins.run(a.id, JSON.stringify({ text: `A${i}` }), at - 1000 + i, at);
    for (let i = 0; i < 3; i++) ins.run(b.id, JSON.stringify({ text: `B${i}` }), at - 500 + i, at);
    const log = [];
    const r = await deliverDue(t.db, { at, fetchImpl: fakeFetch(log) });
    const toA = log.filter((x) => x.url.endsWith('/a'));
    assert.equal(toA.length, 5); // 한도 5 = 앞 4건 + 묶음 1건
    assert.deepEqual(toA.slice(0, 4).map((x) => x.body.text), ['A0', 'A1', 'A2', 'A3']);
    assert.equal(toA[4].body.phase, 'digest'); assert.equal(toA[4].body.digest.count, 8);
    assert.equal(log.filter((x) => x.url.endsWith('/b')).length, 3); // 제한 없는 채널
    assert.equal(r.sent, 8);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'merged'").get().n, 8);
    // 같은 창 안에서 A 에 새 알림 — 한도가 찼으니 묶지도 보내지도 않고 기다린다. 그동안 B 는 보낸다.
    for (let i = 0; i < 30; i++) ins.run(a.id, JSON.stringify({ text: `A2-${i}` }), at + 1000, at + 1000);
    ins.run(b.id, JSON.stringify({ text: 'B-late' }), at + 1000, at + 1000);
    const log2 = [];
    assert.equal(collapseOverflow(t.db, at + 2000), 0);
    await deliverDue(t.db, { at: at + 2000, batch: 20, fetchImpl: fakeFetch(log2) });
    assert.deepEqual(log2.map((x) => x.body.text), ['B-late']);
    // 창이 지나면 앞 4건 + 묶음 1건
    const log3 = [];
    await deliverDue(t.db, { at: at + 61000, fetchImpl: fakeFetch(log3) });
    assert.equal(log3.length, 5); assert.equal(log3[4].body.digest.count, 26);
  } finally { await t.close(); }
});
