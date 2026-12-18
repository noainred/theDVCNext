// 데이터스토어·클러스터 질문 — '가득 찰'·'HA 꺼진' 을 그 주제 뜻으로 읽기, 기본은 문제 있는 것만, 범위. ESXi 장비 상세의 소속 클러스터.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseQuestion } from '../src/ask/parse.js';

test('질문 해석', () => {
  let p = parseQuestion('가득 찰 데이터스토어');
  assert.deepEqual([p.topic, p.infraMode], ['datastores', 'forecast']); assert.deepEqual(p.unknown, []);
  p = parseQuestion('용량 부족 데이터스토어 몇 곳?');
  assert.deepEqual([p.topic, p.infraMode, p.count], ['datastores', null, true]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('접근 불가 datastore');
  assert.deepEqual([p.topic, p.unknown], ['datastores', []]);
  p = parseQuestion('N+1 부족 클러스터');
  assert.deepEqual([p.topic, p.haOff, p.infraMode], ['clusters', false, null]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('HA 꺼진 클러스터');
  assert.deepEqual([p.topic, p.haOff, p.states], ['clusters', true, []]); // '꺼진' 을 장애로 읽지 않는다
  p = parseQuestion('kr-icn1 클러스터 전체');
  assert.deepEqual([p.topic, p.infraMode, p.names], ['clusters', 'all', ['kr-icn1']]);
  p = parseQuestion('호스트 1대 장애 시 여유 없는 클러스터');
  assert.deepEqual([p.topic, p.states, p.unknown], ['clusters', [], []]);
  assert.equal(parseQuestion('디스크 가득 찰 장비').topic, 'forecasts'); // 기존 해석은 그대로
  assert.equal(parseQuestion('스토리지 용량').topic, 'storage');
});

test('답 — 기본은 문제 있는 것만, 범위 안에서만 · ESXi 상세의 소속 클러스터', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    const esx = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: 'esx-a' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const hosts = (mem) => ['a', 'b', 'c'].map((n) => ({ name: `esx-${n}`, connection: 'connected', maintenance: false, cpuTotal: 50000, cpuUsed: 10000, memTotalMb: 100000, memUsedMb: mem }));
    await fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now(), devices: [{ name: 'kr-vc-01', state: 'up',
        datastores: [{ key: 'ds-1', name: 'ds-full', capacityGb: 100, freeGb: 5, accessible: true }, { key: 'ds-2', name: 'ds-ok', capacityGb: 100, freeGb: 70, accessible: true }],
        clusters: [{ key: 'domain-c1', name: 'prod', ha: true, hosts: hosts(70000) }, { key: 'domain-c2', name: 'mgmt', ha: false, hosts: hosts(10000).slice(1) }] }] }),
    });
    const ask = (q, who = tok.krview) => t.call(who, 'POST', '/api/ask', { q }).then((r) => r.body);
    let a = await ask('문제 있는 데이터스토어');
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => r.name)], ['datastores', 1, ['ds-full']]);
    assert.match(a.text, /데이터스토어 1곳을 찾았습니다/);
    a = await ask('데이터스토어 전체');
    assert.deepEqual(a.rows.map((r) => r.name), ['ds-full', 'ds-ok']);
    a = await ask('가득 찰 데이터스토어');
    assert.equal(a.total, 0); // 예측은 아직 없다
    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const fc = t.db.prepare('INSERT INTO datastore_forecasts (vcenter_id, ds_key, corp_id, current, slope_per_day, r2, days, days_to_full, last_day, updated_at) VALUES (?, ?, ?, 90, 0.5, 0.9, 30, ?, 0, 0)');
    fc.run(vcId, 'ds-1', kr.id, 20); fc.run(vcId, 'ds-2', kr.id, 200);
    a = await ask('가득 찰 데이터스토어');
    assert.deepEqual(a.rows.map((r) => [r.name, r.forecast.daysToFull]), [['ds-full', 20]]); // 90일 넘게 남은 것은 빼고
    a = await ask('N+1 부족 클러스터');
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => [r.name, r.status])], ['clusters', 1, [['prod', 'over']]]);
    a = await ask('HA 꺼진 클러스터');
    assert.deepEqual(a.rows.map((r) => r.name), ['mgmt']);
    a = await ask('클러스터 전체 몇 곳');
    assert.equal(a.text, '조건에 맞는 클러스터는 2곳입니다.');
    assert.equal((await ask('클러스터 전체', tok.usadmin)).total, 0); // 다른 법인 사용자
    // ESXi 상세 — 소속 클러스터(esx-a 는 prod 에만)
    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esx}`)).body;
    assert.deepEqual(d.clusters.map((c) => [c.name, c.vcenterName, c.hosts]), [['prod', 'kr-vc-01', undefined]]);
  } finally { await t.close(); }
});
