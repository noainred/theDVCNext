// 이벤트 찾기 — 범위(법인 사용자는 소속만, 남의 corpId 404) · 종류(정확·접두어) · 상태 · 장비 이름 · 기간 · 쪽 넘김 · 시간대별 수 · CSV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('이벤트 찾기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const db = t.db;
    const dev = async (tok, corp, dc, name) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name })).body;
    const a = await dev(s.tok.kradmin, s.kr, s.krDc1, 'kr-web-1');
    const b = await dev(s.tok.kradmin, s.kr, s.krDc1, 'kr-db-1');
    const u = await dev(s.tok.usadmin, s.us, s.usDc1, 'us-web-1');
    const now = Math.floor(Date.now() / 3600000) * 3600000;
    const ins = db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, value, threshold, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(s.kr.id, a.id, 'down', now - 3600000, null, null, null, 'TCP 거부');
    ins.run(s.kr.id, a.id, 'breach:cpu', now - 7200000, now - 3600000, 91, 80, '');
    ins.run(s.kr.id, b.id, 'breach:memory', now - 30 * 60000, null, 95, 90, '');
    ins.run(s.us.id, u.id, 'down', now - 3600000, null, null, null, '');
    ins.run(s.kr.id, b.id, 'down', now - 20 * 86400000, now - 20 * 86400000 + 60000, null, null, '오래된 것');

    const q = async (tok, qs) => (await t.call(tok, 'GET', `/api/events/search?${qs}`)).body;
    let r = await q(s.tok.cview, '');
    assert.equal(r.total, 4); // 기본 7일 — 20일 전 것은 빠진다
    assert.equal(r.rows.length, 4);
    assert.equal(r.histogram.bucketMs, 86400000);
    assert.equal(r.histogram.counts.reduce((x, y) => x + y, 0), 4);
    assert.deepEqual(r.kinds.find((k) => k.kind === 'down'), { kind: 'down', label: r.kinds.find((k) => k.kind === 'down').label, n: 2 });

    r = await q(s.tok.krview, '');
    assert.equal(r.total, 3);
    assert.ok(r.rows.every((e) => e.corpCode === 'KR'));
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/events/search?corpId=${s.us.id}`)).status, 404);

    assert.equal((await q(s.tok.cview, 'kind=breach:')).total, 2);
    assert.equal((await q(s.tok.cview, 'kind=breach:cpu')).total, 1);
    assert.equal((await q(s.tok.cview, 'state=open')).total, 3);
    assert.equal((await q(s.tok.cview, 'state=closed')).total, 1);
    assert.equal((await q(s.tok.cview, 'q=web')).total, 3);
    assert.equal((await q(s.tok.cview, 'q=%25')).total, 0); // LIKE 와일드카드는 글자 그대로
    assert.equal((await q(s.tok.cview, `from=${now - 30 * 86400000}&to=${now + 3600000}`)).total, 5);
    const short = await q(s.tok.cview, `from=${now - 86400000}&to=${now}`);
    assert.equal(short.histogram.bucketMs, 3600000);
    assert.equal(short.histogram.counts.length, 24);
    for (const bad of ['kind=DROP%20TABLE', 'state=x', 'from=abc', `from=${now}&to=${now - 1}`, `from=0&to=${now}`]) {
      assert.equal((await t.call(s.tok.cview, 'GET', `/api/events/search?${bad}`)).status, 400, bad);
    }

    // 쪽 넘김 — 다음 쪽에는 시간대별 수를 다시 싣지 않는다
    const p1 = await q(s.tok.cview, 'limit=3');
    assert.equal(p1.rows.length, 3);
    assert.ok(p1.nextBefore);
    const p2 = await q(s.tok.cview, `limit=3&before=${p1.nextBefore}`);
    assert.equal(p2.rows.length, 1);
    assert.equal(p2.histogram, undefined);
    assert.equal(new Set([...p1.rows, ...p2.rows].map((e) => e.id)).size, 4);

    const csv = await fetch(`${t.base}/api/events/export.csv?corpId=${s.kr.id}`, { headers: { authorization: `Bearer ${s.tok.kradmin}` } });
    assert.equal(csv.status, 200);
    const lines = (await csv.text()).trim().split('\n');
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^id,started_utc/);
    assert.ok(!lines.some((l) => l.includes('us-web-1')));
    assert.equal((await t.call(null, 'GET', '/api/events/search')).status, 401);
  } finally { await t.close(); }
});
