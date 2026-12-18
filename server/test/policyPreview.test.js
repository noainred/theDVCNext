// 감시 정책 미리보기 — 지금 넘는 장비(오래된 보고 제외)·지난 7일 1시간 최댓값 연속 구간 수·지속 시간(시간 단위 올림)·태그 범위·대상 법인·권한.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('감시 정책 미리보기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (corp, dc, tok, name, tags) => (await t.call(tok, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type: 'server', name, tags })).body;
    const a = await mk(s.kr, s.krDc1, s.tok.kradmin, 'kr-a', ['env:prod']);
    const b = await mk(s.kr, s.krDc1, s.tok.kradmin, 'kr-b', ['env:dev']);
    const u = await mk(s.us, s.usDc1, s.tok.usadmin, 'us-a', ['env:prod']);
    const H = 3600; const nowB = Math.floor(Date.now() / 1000 / H) * H;
    const put = (dev, corpId, hoursAgo, cpu) => t.db.prepare('INSERT INTO metrics_rollup (device_id, res, bucket, corp_id, cpu_sum, cpu_n, cpu_max) VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(dev.id, H, nowB - hoursAgo * H, corpId, cpu, cpu);
    // kr-a: 95 가 2시간 연속(10·9시간 전) + 1시간(5시간 전) → 구간 2, 시간 3
    for (const [h, v] of [[11, 50], [10, 95], [9, 96], [8, 40], [5, 91], [4, 30]]) put(a, s.kr.id, h, v);
    // kr-b: 99 한 시간 (dev 태그) · us-a: 92 한 시간 · 8일 전 99(기간 밖)
    put(b, s.kr.id, 3, 99); put(u, s.us.id, 2, 92); put(u, s.us.id, 8 * 24, 99);
    const st = (dev, corpId, cpu, ageMs) => t.db.prepare('INSERT INTO device_status (device_id, corp_id, state, cpu, observed_at, received_at) VALUES (?, ?, ?, ?, ?, ?)').run(dev.id, corpId, 'up', cpu, Date.now() - ageMs, Date.now());
    st(a, s.kr.id, 97, 1000); st(b, s.kr.id, 98, 24 * 3600 * 1000); st(u, s.us.id, 10, 1000);

    const pv = (body, tok = s.tok.admin) => t.call(tok, 'POST', '/api/policies/preview', body);
    let r = (await pv({ rules: { thresholds: { cpu: 90 } } })).body;
    assert.equal(r.devices, 3);
    assert.equal(r.now.breaching, 1); // kr-b 는 보고가 오래돼 제외
    assert.equal(r.now.top[0].name, 'kr-a');
    assert.equal(r.history.devices, 3);
    assert.equal(r.history.episodes, 4); // kr-a 2 · kr-b 1 · us-a 1
    assert.deepEqual(r.history.top[0], { deviceId: a.id, name: 'kr-a', corpCode: 'KR', episodes: 2, hours: 3, metrics: ['cpu'] });
    assert.deepEqual(r.history.corps.map((c) => [c.code, c.devices, c.episodes]), [['KR', 2, 3], ['US', 1, 1]]);

    // 지속 시간 90분 → 2시간 연속만
    r = (await pv({ rules: { thresholds: { cpu: 90 }, forMinutes: 90 } })).body;
    assert.equal(r.history.episodes, 1); assert.equal(r.history.top[0].name, 'kr-a');
    // 태그 범위 · 대상 법인
    r = (await pv({ rules: { thresholds: { cpu: 90 }, tagFilter: 'env:prod' }, targetAll: false, targetCorpIds: [s.kr.id] })).body;
    assert.equal(r.devices, 1); assert.equal(r.history.episodes, 2);
    // 임계치 없음 → 0
    r = (await pv({ rules: { forMinutes: 10 } })).body;
    assert.equal(r.history.episodes, 0); assert.deepEqual(r.thresholds, {});

    assert.equal((await pv({ rules: { thresholds: { cpu: 200 } } })).status, 400);
    assert.equal((await pv({ rules: { thresholds: { cpu: 90 } } }, s.tok.cview)).status, 200);
    assert.equal((await pv({ rules: { thresholds: { cpu: 90 } } }, s.tok.kradmin)).status, 403);
  } finally { await t.close(); }
});
