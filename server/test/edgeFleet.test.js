// 엣지 현황 — 조회 범위 · 버전 분포와 뒤처진 버전 · 끊김/복구 알림(접속한 적 있는 엣지만, 한 번씩).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { refreshAgentAlerts, cmpVersion } from '../src/edge/fleet.js';

test('엣지 현황과 끊김 알림', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (corp, name) => (await t.call(s.tok.admin, 'POST', `/api/corps/${corp.id}/agents`, { name })).body;
    const a1 = await mk(s.kr, 'kr-edge-1'); const a2 = await mk(s.kr, 'kr-edge-2'); await mk(s.kr, 'kr-edge-new');
    const u1 = await mk(s.us, 'us-edge-1');
    const hello = (a, ver) => fetch(`${t.base}/api/agent/v1/config`, { headers: { authorization: `Agent ${a.token}`, 'x-agent-version': ver } });
    await hello(a1, '0.1.10'); await hello(a2, '0.1.9'); await hello(u1, '0.1.10');

    const all = (await t.call(s.tok.cview, 'GET', '/api/agents')).body;
    assert.equal(all.total, 4);
    assert.equal(all.latest, '0.1.10');
    assert.deepEqual(all.versions, { '0.1.10': 2, '0.1.9': 1 });
    assert.equal(all.outdated, 1);
    assert.equal(all.neverSeen, 1);
    assert.equal(all.rows.find((r) => r.name === 'kr-edge-2').outdated, true);
    const kr = (await t.call(s.tok.krview, 'GET', '/api/agents')).body;
    assert.deepEqual(kr.rows.map((r) => r.corpCode).sort(), ['KR', 'KR', 'KR']);

    // 알림 — 채널(종류 agent)
    await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'edge', format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, kinds: ['agent'] });
    const out = () => t.db.prepare("SELECT phase, payload FROM notify_outbox ORDER BY id").all().map((r) => [r.phase, JSON.parse(r.payload).agent?.name]);
    assert.equal(refreshAgentAlerts(t.db), 0); // 모두 접속 중, 한 번도 안 붙은 엣지는 대상 아님
    const later = Date.now() + 2 * 3600 * 1000;
    assert.equal(refreshAgentAlerts(t.db, later), 3);
    assert.equal(refreshAgentAlerts(t.db, later + 60000), 0); // 한 번만
    assert.deepEqual(out().map((x) => x[0]), ['open', 'open', 'open']);
    t.db.prepare('UPDATE edge_agents SET last_seen_at = ? WHERE id IN (?, ?)').run(Date.now() - 3 * 3600 * 1000, a2.id, u1.id); // 그 둘은 계속 끊김
    await hello(a1, '0.1.11');
    assert.equal(refreshAgentAlerts(t.db, Date.now()), 1);
    assert.deepEqual(out().at(-1), ['close', 'kr-edge-1']);
    // 폐기된 엣지는 알리지 않는다
    await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents/${a2.id}/revoke`);
    assert.equal((await t.call(s.tok.cview, 'GET', '/api/agents')).body.total, 3);
  } finally { await t.close(); }
});

test('버전 비교', () => {
  assert.ok(cmpVersion('0.1.10', '0.1.9') > 0);
  assert.ok(cmpVersion('1.0', '1.0.1') < 0);
  assert.equal(cmpVersion('2.0.0', '2.0'), 0);
});
