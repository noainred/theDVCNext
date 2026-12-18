import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { sloMath, sloTransition, refreshSloStates } from '../src/slo/slo.js';

test('sloMath — 가용성·남은 예산·소진 속도·상태', () => {
  assert.equal(sloMath({ up: 0, down: 0 }, 99.9).status, 'no_data');
  let m = sloMath({ up: 9995, down: 5 }, 99.9, { up: 12, down: 0 }, { up: 72, down: 0 });
  assert.equal(m.availability, 99.95); assert.equal(m.budgetRemaining, 0.5); assert.equal(m.burn1h, 0); assert.equal(m.status, 'ok');
  m = sloMath({ up: 9992, down: 8 }, 99.9);
  assert.equal(m.status, 'at_risk'); assert.equal(m.budgetRemaining, 0.2);
  m = sloMath({ up: 9998, down: 2 }, 99.9, { up: 11, down: 1 }, { up: 70, down: 2 });
  assert.equal(m.status, 'at_risk'); // 예산은 남았지만 6시간 소진 속도 ≥ 6
  assert.ok(m.burn6h > 27 && m.burn6h < 28);
  m = sloMath({ up: 980, down: 20 }, 99);
  assert.equal(m.status, 'breached'); assert.equal(m.budgetRemaining, -1);
});

test('SLO — 권한(전 법인=중앙 관리자, 법인=법인 관리자), 범위, 법인별 계산·상세', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const mk = (tok, body) => t.call(tok, 'POST', '/api/slos', body);
    assert.equal((await mk(s.tok.kradmin, { name: '전사', target: 99.9, windowDays: 30 })).status, 403);
    assert.equal((await mk(s.tok.cview, { name: '전사', target: 99.9, windowDays: 30 })).status, 403);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 100, windowDays: 30 })).status, 400);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 99.9, windowDays: 31 })).status, 400);
    assert.equal((await mk(s.tok.admin, { name: 'x', target: 99.9, windowDays: 30, tagFilter: 'env:(' })).status, 400);
    const g = await mk(s.tok.admin, { name: '전사 ESXi', target: 99.9, windowDays: 30, deviceTypes: ['esxi_host'] });
    assert.equal(g.status, 201);
    assert.equal((await mk(s.tok.krop, { name: 'KR', corpId: s.kr.id, target: 99, windowDays: 7 })).status, 403);
    assert.equal((await mk(s.tok.usadmin, { name: 'KR', corpId: s.kr.id, target: 99, windowDays: 7 })).status, 404);
    const k = await mk(s.tok.kradmin, { name: 'KR prod', corpId: s.kr.id, target: 99, windowDays: 7, tagFilter: 'env:prod' });
    assert.equal(k.status, 201);

    // 장비·보고: KR esxi 2대(1대는 장애), env:prod 서버 1대
    const dev = async (name, type, tags) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type, name, tags })).body;
    await dev('kr-esx-1', 'esxi_host', []); await dev('kr-esx-2', 'esxi_host', []); await dev('kr-web-1', 'server', ['env:prod']);
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const base = Date.now() - 50 * 60000;
    for (let i = 0; i < 10; i++) {
      await fetch(`${t.base}/api/agent/v1/report`, {
        method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ collectedAt: base + i * 300000, devices: [{ name: 'kr-esx-1', state: 'up' }, { name: 'kr-esx-2', state: i < 2 ? 'down' : 'up' }, { name: 'kr-web-1', state: 'up' }] }),
      });
    }
    const list = (await t.call(s.tok.kradmin, 'GET', '/api/slos')).body;
    const gl = list.find((x) => x.id === g.body.id);
    assert.equal(gl.canEdit, false);
    assert.deepEqual(gl.results.map((r) => r.corpCode), ['KR']); // 법인 사용자는 자기 법인만
    const kr = gl.results[0];
    assert.equal(kr.devices, 2); assert.equal(kr.samples, 20); assert.equal(kr.availability, 90); assert.equal(kr.status, 'breached');
    const kp = list.find((x) => x.id === k.body.id);
    assert.equal(kp.canEdit, true); assert.equal(kp.results[0].devices, 1); assert.equal(kp.results[0].availability, 100); assert.equal(kp.results[0].status, 'ok');
    // 중앙 조회자: 전 법인 SLO 를 모든 법인에 대해
    const cv = (await t.call(s.tok.cview, 'GET', '/api/slos')).body.find((x) => x.id === g.body.id);
    assert.deepEqual(cv.results.map((r) => r.corpCode), ['KR']); // 대상 장비 없는 US 는 빠진다
    await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'esxi_host', name: 'us-esx-1' });
    const cv2 = (await t.call(s.tok.cview, 'GET', '/api/slos')).body.find((x) => x.id === g.body.id);
    assert.deepEqual(cv2.results.map((r) => [r.corpCode, r.status]), [['KR', 'breached'], ['US', 'no_data']]);
    // US 관리자는 KR 법인 SLO 를 못 본다
    assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/slos')).body.some((x) => x.id === k.body.id), false);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/slos/${k.body.id}`)).status, 404);
    // 상세
    const d = (await t.call(s.tok.krview, 'GET', `/api/slos/${g.body.id}?corpId=${s.kr.id}`)).body;
    assert.equal(d.result.contributors[0].name, 'kr-esx-2'); assert.equal(d.result.contributors[0].shareOfErrors, 1);
    assert.ok(d.result.daily.length >= 30);
    // 보고 10번(50분 전부터)이 KST 자정을 넘으면 이틀로 갈린다 — 그때는 '어느 날이 100 미만' 까지만 본다(00시대에 돌리면 깨지던 시각 의존).
    const kstDay = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
    if (kstDay(base) === kstDay(base + 9 * 300000)) assert.ok(d.result.daily.some((x) => x.availability === 90));
    else assert.ok(d.result.daily.some((x) => x.availability !== null && x.availability < 100));
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/slos/${g.body.id}`)).status, 400);
    const ask = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: 'SLO 어때' })).body;
    assert.equal(ask.topic, 'slos'); assert.equal(ask.rows[0].status, 'breached'); assert.equal(ask.total, 2);
    // 수정·삭제 권한
    assert.equal((await t.call(s.tok.kradmin, 'PATCH', `/api/slos/${g.body.id}`, { target: 99 })).status, 403);
    assert.equal((await t.call(s.tok.kradmin, 'PATCH', `/api/slos/${k.body.id}`, { target: 95 })).body.target, 95);
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/slos/${k.body.id}`)).status, 200);
  } finally { await t.close(); }
});


test('sloTransition — 나빠지면 open, 정상 회복은 close, 덜 나빠짐·자료 없음은 조용히', () => {
  assert.equal(sloTransition(null, 'ok'), null);
  assert.equal(sloTransition(null, 'breached'), 'open');
  assert.equal(sloTransition('ok', 'at_risk'), 'open');
  assert.equal(sloTransition('at_risk', 'breached'), 'open');
  assert.equal(sloTransition('breached', 'at_risk'), null);
  assert.equal(sloTransition('breached', 'ok'), 'close');
  assert.equal(sloTransition('ok', 'no_data'), null);
  assert.equal(sloTransition('no_data', 'at_risk'), 'open');
});

test('refreshSloStates — 상태 바뀔 때만 기록·알림(종류 slo 채널만)', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'slo', format: 'generic', url: 'http://127.0.0.1:9/x', kinds: ['slo'] });
    await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: 'down', format: 'generic', url: 'http://127.0.0.1:9/y', kinds: ['down'] });
    await t.call(s.tok.admin, 'POST', '/api/slos', { name: 'ESXi', target: 99, windowDays: 7, deviceTypes: ['esxi_host'] });
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name: 'kr-esx-1' });
    assert.deepEqual(refreshSloStates(t.db), { evaluated: 1, notified: 0 }); // 자료 없음
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const rep = (at, state) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: at, devices: [{ name: 'kr-esx-1', state }] }) });
    const base = Date.now() - 30 * 60000;
    for (let i = 0; i < 5; i++) await rep(base + i * 300000, i === 0 ? 'down' : 'up');
    const outbox = () => t.db.prepare("SELECT o.phase, o.payload, c.name FROM notify_outbox o JOIN notify_channels c ON c.id = o.channel_id WHERE o.event_id IS NULL").all();
    assert.equal(refreshSloStates(t.db).notified, 1);
    let o = outbox();
    assert.equal(o.length, 1); assert.equal(o[0].name, 'slo'); assert.equal(o[0].phase, 'open');
    assert.match(JSON.parse(o[0].payload).text, /\[SLO 목표 미달\] KR ESXi — 가용성 80%/);
    assert.equal(refreshSloStates(t.db).notified, 0); // 그대로면 다시 보내지 않는다
    assert.equal(t.db.prepare('SELECT status FROM slo_states').get().status, 'breached');
  } finally { await t.close(); }
});
