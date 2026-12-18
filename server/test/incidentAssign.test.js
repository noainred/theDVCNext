// 사건 담당자 지정·사건 단위 확인 — 권한(법인 관리자·운영자만, 중앙 403, 범위 밖 404)·담당자 후보 검증·열린 미확인 이벤트만 확인·내 사건 필터.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('사건 담당자·사건 확인', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-1' })).body.id;
    const at = Date.now();
    const inc = Number(t.db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count) VALUES (?, ?, ?, ?, 3)').run(s.kr.id, s.krDc1.id, at, at).lastInsertRowid);
    const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, acked_at, detail, incident_id) VALUES (?, ?, ?, ?, ?, ?, \'\', ?)');
    ins.run(s.kr.id, dev, 'down', at, null, null, inc);
    ins.run(s.kr.id, dev, 'check', at, null, at, inc); // 이미 확인됨
    ins.run(s.kr.id, dev, 'stale', at - 1000, at, null, inc); // 닫힘
    const base = `/api/corps/${s.kr.id}/incidents/${inc}`;
    const ids = Object.fromEntries(t.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));

    let d = (await t.call(s.tok.krview, 'GET', base)).body;
    assert.equal(d.assignee, null); assert.deepEqual(d.assignable, []); // 조회만 하는 사람에게는 후보를 주지 않음
    d = (await t.call(s.tok.krop, 'GET', base)).body;
    assert.deepEqual(d.assignable.map((u) => u.username), ['kradmin', 'krop']); // 뷰어·다른 법인·중앙은 후보 아님

    assert.equal((await t.call(s.tok.krview, 'PUT', `${base}/assignee`, { userId: ids.krop })).status, 403);
    assert.equal((await t.call(s.tok.admin, 'PUT', `${base}/assignee`, { userId: ids.krop })).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'PUT', `${base}/assignee`, { userId: ids.usadmin })).status, 404);
    assert.equal((await t.call(s.tok.krop, 'PUT', `${base}/assignee`, { userId: ids.krview })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'PUT', `${base}/assignee`, { userId: ids.usadmin })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'PUT', `${base}/assignee`, { userId: String(ids.krop) })).status, 400);
    const ok = await t.call(s.tok.kradmin, 'PUT', `${base}/assignee`, { userId: ids.krop });
    assert.equal(ok.status, 200); assert.equal(ok.body.assignee.username, 'krop');
    assert.equal((await t.call(s.tok.krview, 'GET', base)).body.assignee.username, 'krop');
    let mine = (await t.call(s.tok.krop, 'GET', '/api/incidents?mine=1')).body;
    assert.deepEqual(mine.map((i) => i.id), [inc]); assert.equal(mine[0].assignee.username, 'krop');
    assert.deepEqual((await t.call(s.tok.kradmin, 'GET', '/api/incidents?mine=1')).body, []);
    assert.equal((await t.call(s.tok.krop, 'PUT', `${base}/assignee`, { userId: null })).body.assignee, null);
    mine = (await t.call(s.tok.krop, 'GET', '/api/incidents?mine=1')).body;
    assert.deepEqual(mine, []);

    assert.equal((await t.call(s.tok.krview, 'POST', `${base}/ack`)).status, 403);
    assert.equal((await t.call(s.tok.admin, 'POST', `${base}/ack`)).status, 403);
    const ack = await t.call(s.tok.krop, 'POST', `${base}/ack`);
    assert.deepEqual(ack.body, { acked: 1 }); // 열린 미확인 1건만(이미 확인·닫힌 것은 그대로)
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM events WHERE incident_id = ? AND acked_at IS NULL').get(inc).n, 1); // 닫힌 stale 은 미확인 그대로
    assert.deepEqual((await t.call(s.tok.krop, 'POST', `${base}/ack`)).body, { acked: 0 });
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('incident.assign', 'incident.ack')").get().n, 3);
  } finally { await t.close(); }
});
