// 줄일 수 있는 것 — 여유 호스트(작은 것부터·N+1 80%·CPU 도·2대 남김·7일 최대 반영·모름은 판단 안 함) · 오래 꺼진 VM · 오래된 스냅숏 · 범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { spareHosts } from '../src/capacity/reclaim.js';
import { parseQuestion } from '../src/ask/parse.js';

const h = (name, mem, memUsed, cpu = 100, cpuUsed = 10) => ({ name, mem, memUsed, cpu, cpuUsed });

test('spareHosts — 순수 계산', () => {
  // 100GB × 6대, 사용 120 → 지금 N+1 = 120/500 = 24%. 4대 남기면 120/300 = 40% · 3대 남기면 120/200 = 60% · 2대면 120/100 = 120% → 3대 뺌
  let r = spareHosts([h('a', 100, 20), h('b', 100, 20), h('c', 100, 20), h('d', 100, 20), h('e', 100, 20), h('f', 100, 20)]);
  assert.deepEqual(r.spare, ['a', 'b', 'c']); assert.equal(r.memN1Now, 24); assert.equal(r.memN1After, 60);
  // 작은 호스트부터 — 사용 100: small 빼면 100/400=25%, big1 도 빼면 100/200=50%, big2 까지 빼면 1대만 남아 멈춤
  r = spareHosts([h('big1', 200, 30), h('big2', 200, 30), h('small', 50, 10), h('big3', 200, 30)]);
  assert.deepEqual(r.spare, ['small', 'big1']); assert.equal(r.memN1After, 50);
  // CPU 가 막으면 못 뺌
  r = spareHosts([h('a', 100, 10, 100, 60), h('b', 100, 10, 100, 60), h('c', 100, 10, 100, 60)]);
  assert.deepEqual(r.spare, []); assert.equal(r.cpuN1Now, 90);
  // 메모리 모름 → null · 2대 이하 → null
  assert.equal(spareHosts([h('a', 100, null), h('b', 100, 10), h('c', 100, 10)]), null);
  assert.equal(spareHosts([h('a', 100, 10), h('b', 100, 10)]), null);
  // CPU 모름이면 메모리만
  r = spareHosts([h('a', 100, 10, 0, null), h('b', 100, 10, 0, null), h('c', 100, 10, 0, null), h('d', 100, 10, 0, null)]);
  assert.deepEqual(r.spare, ['a', 'b']); assert.equal(r.cpuN1Now, null);
});

test('줄일 수 있는 것 API — 7일 최대 반영 · 오래 꺼진 VM · 스냅숏 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    const names = ['esx-a', 'esx-b', 'esx-c', 'esx-d'];
    for (const n of names) await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: n });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const GB = 1024;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 4000, memTotalMb: 100 * GB, memUsedMb: 10 * GB });
    // 지금은 각 10% — 4대 중 2대 뺄 수 있음(40/100=40%). 그런데 esx-a 의 7일 최대 메모리가 70% 면 사용 합 100 → 3대 남기면 100/200 = 50% · 2대면 100% → 1대만
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, hosts: names.map(host) }] },
      { name: 'esx-a', state: 'up', cpu: 10, memory: 70 }, { name: 'esx-b', state: 'up', cpu: 10, memory: 10 }, { name: 'esx-c', state: 'up', cpu: 10, memory: 10 }, { name: 'esx-d', state: 'up', cpu: 10, memory: 10 },
    ] }), 200);
    const now = Date.now();
    const vm = (name, o = {}) => ({ key: `k-${name}`, name, power: 'on', host: 'esx-a', cpu: 2, memMb: 4096, committedGb: 100, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [vm('old-1', { power: 'off', committedGb: 500 }), vm('old-2', { power: 'off', committedGb: 50 }), vm('live-1', { snapshots: 1, oldestSnapshotAt: now - 10 * 86400000 }), vm('live-2')] }), 200);
    // '포탈이 본 때' 를 40일 전으로(꺼진 지 오래)
    t.db.prepare("UPDATE vms SET first_seen_at = ? WHERE name LIKE 'old-%'").run(now - 40 * 86400000);

    const r = (await t.call(tok.krview, 'GET', '/api/capacity/reclaim')).body;
    assert.equal(r.clusters.length, 1);
    const c = r.clusters[0];
    assert.deepEqual([c.cluster, c.working, c.spare, c.basis], ['prod', 4, 1, 'peak7d']);
    assert.equal(c.memN1Now, Math.round((1000 * 100) / 300) / 10); // 사용 70+10+10+10=100GB / (400−100)
    assert.deepEqual(c.spareHosts, ['esx-a']); // 같은 크기면 이름 순 — 남는 3대로 100/200 = 50%, 2대면 100%
    assert.equal(r.vms.offLong.count, 2); assert.equal(r.vms.offLong.committedGb, 550); assert.equal(r.vms.offLong.vcpu, 4); assert.equal(r.vms.offLong.memGb, 8);
    assert.deepEqual(r.vms.offLong.top.map((x) => [x.name, x.committedGb, x.offDays >= 39]), [['old-1', 500, true], ['old-2', 50, true]]);
    assert.equal(r.vms.snapshots, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/capacity/reclaim?corpId=${kr.id}`)).status, 404);
    const ask = (await t.call(tok.krview, 'POST', '/api/ask', { q: '여유 호스트' })).body;
    assert.equal(ask.topic, 'reclaim'); assert.equal(ask.total, 1); assert.equal(ask.rows[0].cluster, 'prod');
    const us = (await t.call(tok.usadmin, 'GET', '/api/capacity/reclaim')).body;
    assert.equal(us.clusters.length, 0); assert.equal(us.vms.offLong.count, 0);
  } finally { await t.close(); }
});

test('질문 주제 reclaim — 여유 호스트·줄일 수 있는', () => {
  const sc = { corps: [{ id: 1, code: 'KR', name: '한국' }], dcs: [] };
  for (const q of ['여유 호스트', '뺄 수 있는 호스트', '줄일 수 있는 것', '여유 호스트 있는 클러스터', 'KR 남는 호스트']) assert.equal(parseQuestion(q, sc, Date.now()).topic, 'reclaim', q);
  assert.equal(parseQuestion('N+1 부족 클러스터', sc, Date.now()).topic, 'clusters');
  assert.equal(parseQuestion('오래 꺼진 VM', sc, Date.now()).topic, 'vms');
  assert.deepEqual(parseQuestion('여유 호스트 있는 클러스터', sc, Date.now()).unknown, []);
});
