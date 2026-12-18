// 정책 위반 알림 — 처음엔 기준만, 새 위반은 법인별 한 건, 해소도 한 건, 채널 종류 'policy' 필터.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { refreshViolationAlerts, diffViolations, summarize } from '../src/policy/violationAlerts.js';
import { buildPolicyPayload } from '../src/notify/notify.js';

test('diff — 새 정책 위반만 added, 모두 지키면 resolved', () => {
  const prev = new Map([[1, '1'], [2, '1,2']]);
  const cur = new Map([[1, { name: 'a', ids: [1, 3], names: ['P1', 'P3'] }], [3, { name: 'c', ids: [2], names: ['P2'] }]]);
  const d = diffViolations(prev, cur);
  assert.deepEqual(d.added.map((x) => [x.deviceId, x.policyNames]), [[1, ['P3']], [3, ['P2']]]);
  assert.deepEqual(d.resolved, [2]);
  const s = summarize('KR', Array.from({ length: 7 }, (_, i) => ({ name: `d${i}`, policyNames: ['태그'] })));
  assert.match(s.text, /태그: d0, d1, d2, d3, d4 외 2/);
  assert.match(buildPolicyPayload('slack', 'open', { ...s, total: 9 }).text, /\[정책 위반\] KR — 새로 위반한 장비 7대\(위반 중 전체 9대\)/);
});

test('주기 실행 — 첫 회 기준, 이후 새 위반·해소를 법인별로 알림 대기열에', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const ch = await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '정책', format: 'generic', url: 'https://hooks.example.com/x', kinds: ['policy'], targetAll: true });
    assert.equal(ch.status, 201, JSON.stringify(ch.body));
    const other = await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '장애만', format: 'generic', url: 'https://hooks.example.com/y', kinds: ['down'], targetAll: true });
    assert.equal(other.status, 201);
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-old' });
    // 기존 위반(owner 없음)이 있는 상태에서 필수 항목 정책 배포
    await t.call(s.tok.admin, 'POST', '/api/policies', { name: '담당자 필수', type: 'required_fields', rules: { fields: ['owner'] }, enforcement: 'audit' });
    const outbox = () => t.db.prepare('SELECT channel_id, phase, payload FROM notify_outbox ORDER BY id').all();
    assert.equal(refreshViolationAlerts(t.db), 0); // 첫 회 — 기준만
    assert.equal(outbox().length, 0);
    const d = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-new' })).body;
    assert.equal(refreshViolationAlerts(t.db), 1);
    let ob = outbox();
    assert.equal(ob.length, 1); assert.equal(ob[0].channel_id, ch.body.id); assert.equal(ob[0].phase, 'open');
    const p = JSON.parse(ob[0].payload);
    assert.equal(p.policy.deviceCount, 1); assert.equal(p.policy.total, 2); assert.match(p.text, /담당자 필수: kr-new/);
    assert.equal(refreshViolationAlerts(t.db), 0); // 그대로면 다시 알리지 않는다
    await t.call(s.tok.kradmin, 'PATCH', `/api/corps/${s.kr.id}/devices/${d.id}`, { owner: '홍길동' });
    assert.equal(refreshViolationAlerts(t.db), 1);
    ob = outbox();
    assert.equal(ob[1].phase, 'close'); assert.match(JSON.parse(ob[1].payload).text, /해소\] KR — 1대/);
  } finally { await t.close(); }
});
