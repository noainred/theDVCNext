import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { normalizeRules, evaluateDevice, effectiveMonitoring } from '../src/policy/engine.js';

let t; let s;
before(async () => { t = await startServer(); s = await seed(t); });
after(async () => { await t.close(); });

test('enforce 이름 규칙: 대상 법인에서만 위반 등록을 거부(422)', async () => {
  const { kr, us, tok, krDc1, usDc1 } = s;
  const p = await t.call(tok.admin, 'POST', '/api/policies', {
    name: 'KR 이름 규칙', type: 'naming', enforcement: 'enforce', rules: { pattern: '^KR-[A-Z0-9-]+$' },
    targetAll: false, targetCorpIds: [kr.id],
  });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const bad = await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'web01' });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error, 'policy_violation');
  assert.equal((await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'KR-WEB01' })).status, 201);
  // US 는 대상이 아니다
  assert.equal((await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/devices`, { datacenterId: usDc1.id, type: 'server', name: 'web01' })).status, 201);
});

test('audit 필수 항목: 등록은 되고 위반으로 집계 · 정책 수정 시 버전이 올라 재확인 필요', async () => {
  const { kr, tok, krDc1 } = s;
  const p = (await t.call(tok.admin, 'POST', '/api/policies', { name: '시리얼 필수', type: 'required_fields', rules: { fields: ['serial'] } })).body;
  const r = await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'storage', name: 'KR-STOR01' });
  assert.equal(r.status, 201);
  assert.equal(r.body.violations.length, 1);

  let view = (await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}/policies`)).body;
  let mine = view.policies.find((x) => x.id === p.id);
  assert.equal(mine.needsAck, true);
  assert.ok(mine.violatingDevices >= 1);
  assert.equal(mine.targetCorpIds, undefined); // 법인 화면에 다른 법인 대상 목록을 싣지 않는다

  assert.equal((await t.call(tok.krview, 'POST', `/api/corps/${kr.id}/policies/${p.id}/ack`)).status, 403);
  assert.equal((await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/policies/${p.id}/ack`)).status, 200);
  view = (await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}/policies`)).body;
  assert.equal(view.policies.find((x) => x.id === p.id).needsAck, false);

  const up = (await t.call(tok.admin, 'PATCH', `/api/policies/${p.id}`, { rules: { fields: ['serial', 'owner'] } })).body;
  assert.equal(up.version, 2);
  view = (await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}/policies`)).body;
  mine = view.policies.find((x) => x.id === p.id);
  assert.equal(mine.needsAck, true);
  assert.equal(mine.ackedVersion, 1);
});

test('감시 정책: 법인 지정 정책이 전 법인 정책보다 우선', async () => {
  const { kr, us, tok } = s;
  await t.call(tok.admin, 'POST', '/api/policies', { name: '글로벌 감시', type: 'monitoring', rules: { pollIntervalSec: 300, thresholds: { cpu: 90, memory: 90 } } });
  await t.call(tok.admin, 'POST', '/api/policies', { name: 'KR 감시', type: 'monitoring', rules: { pollIntervalSec: 60, thresholds: { cpu: 80 } }, targetAll: false, targetCorpIds: [kr.id] });
  const k = (await t.call(tok.kradmin, 'GET', `/api/corps/${kr.id}/policies`)).body.monitoring;
  assert.equal(k.pollIntervalSec, 60);
  assert.deepEqual(k.thresholds, { cpu: 80, memory: 90 });
  const u = (await t.call(tok.usadmin, 'GET', `/api/corps/${us.id}/policies`)).body.monitoring;
  assert.equal(u.pollIntervalSec, 300);
});

test('정책 규칙 검증 — 중첩 반복 정규식(ReDoS)·잘못된 값 거부', () => {
  assert.ok(normalizeRules('naming', { pattern: '(a+)+$' }).error);
  assert.ok(normalizeRules('naming', { pattern: '([' }).error);
  assert.ok(normalizeRules('required_fields', { fields: ['password'] }).error);
  assert.ok(normalizeRules('monitoring', { pollIntervalSec: 5 }).error);
  assert.ok(normalizeRules('monitoring', { thresholds: { cpu: 0 } }).error);
  assert.deepEqual(normalizeRules('naming', { pattern: '^(KR|US)-\\d{3}$' }).rules, { pattern: '^(KR|US)-\\d{3}$', deviceTypes: [] });
});

test('엔진 — deviceTypes 로 한정한 정책은 다른 종류 장비에 적용하지 않는다', () => {
  const p = [{ id: 1, name: 'vc', type: 'naming', enforcement: 'enforce', enabled: true, rules: { pattern: '^vc-', deviceTypes: ['vcenter'] } }];
  assert.equal(evaluateDevice({ type: 'server', name: 'x' }, p).length, 0);
  assert.equal(evaluateDevice({ type: 'vcenter', name: 'x' }, p).length, 1);
  assert.equal(evaluateDevice({ type: 'vcenter', name: 'x' }, [{ ...p[0], enabled: false }]).length, 0);
  assert.equal(effectiveMonitoring([]).pollIntervalSec, null);
});
