// 데이터스토어 가득 참 예측 — datastore_daily 로 직선을 맞추고(7일·증가·R²), vCenter 장비의 예고 이벤트에 함께 싣는다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { computeDatastoreForecasts } from '../src/datastore/datastores.js';
import { refreshInsights } from '../src/insight/insights.js';

const DAY = 86400000;
const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);

test('데이터스토어 예측·예고 이벤트·장비 상세', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const at = Date.now();
    const ds = [
      { key: 'datastore-1', name: 'ds-grow', capacityGb: 1000, freeGb: 200, accessible: true },
      { key: 'datastore-2', name: 'ds-flat', capacityGb: 1000, freeGb: 500, accessible: true },
      { key: 'datastore-3', name: 'ds-short', capacityGb: 1000, freeGb: 500, accessible: true },
    ];
    await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: at, devices: [{ name: 'kr-vc-01', state: 'up', datastores: ds }] }) });
    const ins = t.db.prepare('INSERT OR REPLACE INTO datastore_daily (vcenter_id, ds_key, day, used_pct) VALUES (?, ?, ?, ?)');
    for (let i = 20; i >= 0; i -= 1) {
      ins.run(vc, 'datastore-1', ymd(at - i * DAY), 80 - i * 0.8 + (i % 2) * 0.2); // 하루 +0.8%p 꾸준히 → 지금 약 80% · 약 25일 뒤 가득
      ins.run(vc, 'datastore-2', ymd(at - i * DAY), 50); // 평탄
    }
    for (let i = 4; i >= 0; i -= 1) ins.run(vc, 'datastore-3', ymd(at - i * DAY), 50 + i); // 5일뿐 → 예측 안 함

    const f = computeDatastoreForecasts(t.db, kr.id, at);
    assert.deepEqual(f.map((x) => x.key), ['datastore-1']);
    assert.ok(f[0].daysToFull > 20 && f[0].daysToFull < 30, String(f[0].daysToFull));
    assert.ok(Math.abs(f[0].slopePerDay - 0.8) < 0.05);

    // 예고 이벤트 — 기본 7일이면 안 열림, 정책으로 30일이면 열림(vCenter 장비, 내용에 데이터스토어 이름)
    await refreshInsights(t.db, at);
    const fc = () => t.db.prepare("SELECT * FROM events WHERE kind = 'forecast' AND ended_at IS NULL").all();
    assert.equal(fc().length, 0);
    await t.call(tok.admin, 'POST', '/api/policies', { name: '예고 30일', type: 'monitoring', rules: { thresholds: { fullDays: 30 } }, targetAll: true });
    await refreshInsights(t.db, at);
    assert.equal(fc().length, 1);
    assert.equal(fc()[0].device_id, vc);
    assert.match(fc()[0].detail, /^데이터스토어 ds-grow 약 \d+(\.\d)?일 뒤 가득 참/);

    // 장비 상세 — 예측 열
    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${vc}`)).body;
    const grow = d.datastores.find((x) => x.key === 'datastore-1');
    assert.ok(grow.forecast && grow.forecast.daysToFull > 20);
    assert.equal(d.datastores.find((x) => x.key === 'datastore-2').forecast, null);
    // 은퇴한 vCenter 는 예측하지 않는다
    t.db.prepare("UPDATE devices SET status = 'retired' WHERE id = ?").run(vc);
    assert.deepEqual(computeDatastoreForecasts(t.db, kr.id, at), []);
  } finally { await t.close(); }
});
