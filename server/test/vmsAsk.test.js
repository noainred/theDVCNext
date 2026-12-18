// VM 질문·빠른 찾기 — '꺼진' 은 VM 주제에서 전원 꺼짐, 점검 항목 낱말, 이름·IP 찾기, 범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseQuestion } from '../src/ask/parse.js';

test('VM 질문 해석', () => {
  let p = parseQuestion('스냅숏 오래된 VM');
  assert.deepEqual([p.topic, p.vmFlag, p.vmPower], ['vms', 'snapshot', null]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('꺼진 VM 몇 대?');
  assert.deepEqual([p.topic, p.vmPower, p.states, p.count], ['vms', 'off', [], true]); // 장애로 읽지 않는다
  p = parseQuestion('VMware Tools 꺼진 가상 머신');
  assert.deepEqual([p.topic, p.vmFlag, p.vmPower], ['vms', 'tools', null]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('Tools 업그레이드 필요한 VM');
  assert.equal(p.vmFlag, 'toolsOld');
  p = parseQuestion('오래 꺼진 VM');
  assert.deepEqual([p.vmFlag, p.vmPower], ['offLong', null]);
  // 게스트 OS 지원 종료 — VM 낱말 없이 'OS' + 지원 종료 낱말이면 VM 주제, 임박이 먼저
  p = parseQuestion('지원 끝난 게스트 OS');
  assert.deepEqual([p.topic, p.vmFlag], ['vms', 'osEol']); assert.deepEqual(p.unknown, []);
  p = parseQuestion('지원 종료된 OS VM 몇 대?');
  assert.deepEqual([p.topic, p.vmFlag, p.count], ['vms', 'osEol', true]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('OS 지원 곧 끝나는 VM');
  assert.deepEqual([p.topic, p.vmFlag], ['vms', 'osEolSoon']); assert.deepEqual(p.unknown, []);
  p = parseQuestion('지원 종료 예정 운영체제 꺼진 VM');
  assert.deepEqual([p.vmFlag, p.vmPower], ['osEolSoon', 'off']);
  p = parseQuestion('경보 있는 vm');
  assert.equal(p.vmFlag, 'alarm');
  p = parseQuestion('kr-esx-01 호스트의 VM');
  assert.deepEqual(p.names, ['kr-esx-01']);
  assert.equal(parseQuestion('어제 장애 이벤트').topic, 'events'); // 기존 해석은 그대로
  assert.deepEqual(parseQuestion('꺼진 장비').states, ['down']);
});

test('VM 질문·빠른 찾기 — 범위 안에서만', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, usDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/devices`, { datacenterId: usDc1.id, type: 'vcenter', name: 'us-vc-01' });
    const push = async (corpId, vcenter, vms) => {
      const token = (await t.call(tok.admin, 'POST', `/api/corps/${corpId}/agents`, { name: `e-${vcenter}` })).body.token;
      const r = await fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter, vms }) });
      assert.equal(r.status, 200);
    };
    const old = Date.now() - 10 * 86400000;
    await push(kr.id, 'kr-vc-01', [
      { key: 'k1', name: 'kr-web-01', power: 'on', ip: '10.9.0.1', snapshots: 1, oldestSnapshotAt: old },
      { key: 'k2', name: 'kr-db-01', power: 'off', ip: null },
    ]);
    await push(us.id, 'us-vc-01', [{ key: 'u1', name: 'us-web-01', power: 'on', ip: '10.9.0.2' }]);

    const ask = (who, q) => t.call(tok[who], 'POST', '/api/ask', { q }).then((r) => r.body);
    let a = await ask('krview', '스냅숏 오래된 VM');
    assert.equal(a.topic, 'vms'); assert.deepEqual(a.rows.map((r) => r.name), ['kr-web-01']); assert.match(a.text, /가상 머신 1대를 찾았습니다/);
    a = await ask('krview', '꺼진 VM 몇 대?');
    assert.equal(a.total, 1); assert.match(a.text, /가상 머신은 1대입니다/);
    a = await ask('admin', 'web-01 VM'); // 이름은 하이픈·숫자가 든 낱말만 이름으로 읽는다
    assert.deepEqual(a.rows.map((r) => r.name).sort(), ['kr-web-01', 'us-web-01']);
    a = await ask('admin', 'US 가상 머신');
    assert.deepEqual(a.rows.map((r) => r.name), ['us-web-01']);
    a = await ask('krview', 'us-web-01 vm'); // 다른 법인 VM 은 보이지 않음
    assert.equal(a.total, 0);

    const find = (who, q) => t.call(tok[who], 'GET', `/api/search?q=${encodeURIComponent(q)}`).then((r) => r.body.vms);
    assert.deepEqual((await find('krview', 'web')).map((v) => v.name), ['kr-web-01']);
    const byIp = await find('admin', '10.9.0.2');
    assert.deepEqual(byIp.map((v) => [v.name, v.matched, v.vcenterName]), [['us-web-01', 'ip', 'us-vc-01']]);
    assert.deepEqual(await find('usadmin', 'kr-'), []);
  } finally { await t.close(); }
});
