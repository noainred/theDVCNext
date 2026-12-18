// 태그 범위 알림 채널 — 장비 태그가 맞는 이벤트만, SLO·정책 요약은 받지 않음, 사건으로 묶지 않음, 미확인 재알림도 태그를 따름.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { enqueuePolicy, escalateUnacked } from '../src/notify/notify.js';

test('태그 범위 채널', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = (name, tags) => t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, tags });
    await mk('db-1', 'team:db env:prod'); await mk('web-1', 'team:web env:prod'); await mk('db-2', 'team:db env:dev');
    const ch = (body) => t.call(s.tok.admin, 'POST', '/api/notify/channels', { format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, ...body });
    assert.equal((await ch({ name: 'bad', tagFilter: 'team:' })).status, 400);
    const dbCh = (await ch({ name: 'DB팀', tagFilter: 'team:db -env:dev', groupIncidents: true, escalateMin: 30 })).body;
    const all = (await ch({ name: '전체', groupIncidents: true })).body;
    assert.equal(dbCh.tagFilter, 'team:db -env:dev');

    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const rep = (devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ devices }) }).then((r) => r.json());
    await rep([{ name: 'db-1', state: 'up' }, { name: 'web-1', state: 'up' }, { name: 'db-2', state: 'up' }]);
    // 세 대가 한꺼번에 장애 → 같은 사건. 전체 채널은 사건 첫 알림 1건, DB팀 채널은 자기 범위(db-1) 1건.
    await rep([{ name: 'db-1', state: 'down' }, { name: 'web-1', state: 'down' }, { name: 'db-2', state: 'down' }]);
    const sent = (cid) => t.db.prepare('SELECT e.device_id, o.payload FROM notify_outbox o LEFT JOIN events e ON e.id = o.event_id WHERE o.channel_id = ?').all(cid);
    const dbRows = sent(dbCh.id);
    assert.equal(dbRows.length, 1); assert.match(JSON.parse(dbRows[0].payload).text, /db-1/);
    assert.equal(sent(all.id).length, 1);
    // 정책 요약(장비 이벤트 아님)은 태그 채널로 가지 않는다
    enqueuePolicy(t.db, s.kr.id, 'open', { corpCode: 'KR', deviceCount: 1, total: 1, text: '', policies: [] });
    assert.equal(sent(dbCh.id).length, 1); assert.equal(sent(all.id).length, 2);
    // 미확인 재알림: 30분 지난 것으로 시각을 당기면 DB팀은 db-1 만
    t.db.prepare('UPDATE events SET started_at = started_at - 40 * 60000').run();
    escalateUnacked(t.db, Date.now());
    const esc = t.db.prepare("SELECT o.payload FROM notify_outbox o WHERE o.channel_id = ? AND o.phase = 'escalate'").all(dbCh.id);
    assert.equal(esc.length, 1); assert.match(JSON.parse(esc[0].payload).text, /^\[미확인 4\d분\] KR db-1/);
    // 수정: 태그 범위 지우기
    const up = await t.call(s.tok.admin, 'PATCH', `/api/notify/channels/${dbCh.id}`, { tagFilter: '' });
    assert.equal(up.status, 200); assert.equal(up.body.tagFilter, '');
  } finally { await t.close(); }
});
