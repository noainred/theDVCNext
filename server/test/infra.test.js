// 전 법인 인프라 요약(스토리지 용량·스위치 포트)과 질문 주제 storage·ports — 조회 범위·합계 제외 규칙.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

const TiB = 1024 ** 4;

test('인프라 요약 — 범위 법인만, 오래된 값은 합계에서 빼고, 임계 넘은 스토리지 수 · 질문 주제', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (tok, corp, dc, type, name) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name })).body.id;
    const st1 = await mk(s.tok.kradmin, s.kr, s.krDc1, 'storage', 'kr-unity-01');
    const st2 = await mk(s.tok.kradmin, s.kr, s.krDc1, 'storage', 'kr-unity-old');
    const sw1 = await mk(s.tok.kradmin, s.kr, s.krDc2, 'network', 'kr-leaf-01');
    const sw2 = await mk(s.tok.kradmin, s.kr, s.krDc2, 'network', 'kr-leaf-02');
    const us1 = await mk(s.tok.usadmin, s.us, s.usDc1, 'storage', 'us-ps-01');
    await t.call(s.tok.admin, 'POST', '/api/policies', { name: '디스크', type: 'monitoring', rules: { thresholds: { disk: 80 } } });
    const now = Date.now();
    const putS = t.db.prepare('INSERT INTO device_storage VALUES (?, ?, ?, ?)');
    putS.run(st1, s.kr.id, JSON.stringify({ kind: 'unity', usedBytes: 90 * TiB, totalBytes: 100 * TiB, pools: [], alerts: null }), now);
    putS.run(st2, s.kr.id, JSON.stringify({ kind: 'unity', usedBytes: 1 * TiB, totalBytes: 10 * TiB, pools: [], alerts: null }), now - 3 * 3600000); // 오래됨
    putS.run(us1, s.us.id, JSON.stringify({ kind: 'powerstore', usedBytes: 10 * TiB, totalBytes: 50 * TiB, pools: [], alerts: null }), now);
    const putN = t.db.prepare('INSERT INTO device_network VALUES (?, ?, ?, ?)');
    putN.run(sw1, s.kr.id, JSON.stringify({ ports: { up: 40, down: 2, adminDown: 1, errDisabled: 1 }, errDisabled: ['Ethernet4'], errorsDelta: 7, topErrors: [] }), now);
    putN.run(sw2, s.kr.id, JSON.stringify({ ports: { up: 48, down: 0, adminDown: 0, errDisabled: 0 }, errDisabled: [], errorsDelta: 0, topErrors: [] }), now);

    const all = (await t.call(s.tok.cview, 'GET', '/api/infra/summary')).body;
    assert.deepEqual(all.map((x) => x.code).sort(), [s.kr.code, s.us.code].sort());
    const kr = all.find((x) => x.corpId === s.kr.id);
    assert.equal(kr.storage.counted, 1); assert.equal(kr.storage.excluded, 1); assert.equal(kr.storage.usedPct, 90); assert.equal(kr.storage.over, 1);
    assert.equal(kr.network.switches, 2); assert.equal(kr.network.errDisabled, 1); assert.equal(kr.network.up, 88); assert.equal(kr.network.errorsDelta, 7);
    assert.equal(all.find((x) => x.corpId === s.us.id).network, null);
    const mine = (await t.call(s.tok.krview, 'GET', '/api/infra/summary')).body;
    assert.deepEqual(mine.map((x) => x.corpId), [s.kr.id]); // 법인 사용자는 자기 법인만

    const ask = async (tok, q) => (await t.call(tok, 'POST', '/api/ask', { q })).body;
    let a = await ask(s.tok.cview, '스토리지 용량');
    assert.equal(a.topic, 'storage'); assert.equal(a.total, 3); assert.equal(a.rows[0].name, 'kr-unity-01');
    a = await ask(s.tok.usadmin, '스토리지 용량');
    assert.deepEqual(a.rows.map((r) => r.name), ['us-ps-01']);
    a = await ask(s.tok.krview, 'err-disabled 포트');
    assert.equal(a.topic, 'ports'); assert.deepEqual(a.rows.map((r) => r.name), ['kr-leaf-01']); // 문제 있는 스위치만
    a = await ask(s.tok.krview, '정상 포트 스위치');
    assert.equal(a.total, 2);
  } finally { await t.close(); }
});
