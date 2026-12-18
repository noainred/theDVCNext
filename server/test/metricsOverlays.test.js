// 추이 그래프에 겹쳐 보이는 이벤트·구성 변경·조치 기록 — 기간과 겹치는 것만, 법인 범위, 상한(가까운 것 먼저).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { MAX_OVERLAYS } from '../src/metrics/overlays.js';

const H = 3600000;

test('장비 추이 응답의 overlays', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    const dev = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'esxi_host', name: 'kr-esx-01' })).body.id;
    const at = Date.now();
    const ev = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail, muted) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ev.run(kr.id, dev, 'breach:cpu', at - 5 * H, at - 4 * H, 'cpu 95%', 0); // 기간 안, 복구됨
    ev.run(kr.id, dev, 'stale', at - 30 * H, null, '', 1); // 기간 앞에서 시작, 아직 열림(무음)
    ev.run(kr.id, dev, 'down', at - 40 * H, at - 30 * H, '', 0); // 기간 앞에 끝남 — 빠짐
    const cc = t.db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)');
    cc.run(kr.id, dev, at - 2 * H, 'esxiVersion', '8.0.2', '8.0.3');
    cc.run(us.id, dev, at - 2 * H, 'esxiVersion', 'x', 'y'); // 이관 전 다른 법인 기록 — 빠짐
    t.db.prepare('INSERT INTO event_notes (corp_id, event_id, device_id, device_name, device_type, kind, text, user_id, username, created_at) VALUES (?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)')
      .run(kr.id, dev, 'kr-esx-01', 'esxi_host', 'breach:cpu', 'VM 두 대 옮김', 'krop', at - 4.5 * H);

    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${dev}/metrics?range=24h`)).body;
    assert.equal(d.overlays.truncated, false);
    assert.deepEqual(d.overlays.items.map((o) => [o.type, o.label, !!o.muted]), [
      ['event', '보고 끊김', true], ['event', 'CPU 임계 초과', false], ['note', '조치 기록 · CPU 임계 초과', false], ['config', 'ESXi 버전 변경', false],
    ]);
    assert.deepEqual(d.overlays.items.slice(0, 2).map((o) => o.end === null), [true, false]); // 열린 이벤트는 end 없음
    assert.equal(d.overlays.items[3].detail, '8.0.2 → 8.0.3');
    assert.equal(d.overlays.items[2].detail, 'krop: VM 두 대 옮김');
    // 범위 밖 법인 사용자는 404
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/corps/${kr.id}/devices/${dev}/metrics?range=24h`)).status, 404);

    // 상한 — 가까운 것 먼저 남기고 잘렸다고 알린다
    for (let i = 0; i < MAX_OVERLAYS + 5; i += 1) cc.run(kr.id, dev, at - 60000 * (i + 1), 'esxiBuild', `a${i}`, `b${i}`);
    const o = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${dev}/metrics?range=24h`)).body.overlays;
    assert.equal(o.truncated, true);
    assert.equal(o.items.length, MAX_OVERLAYS);
    assert.equal(o.items.at(-1).detail, 'a0 → b0'); // 가장 최근 것은 남는다
    assert.ok(o.items.every((x, i) => i === 0 || o.items[i - 1].at <= x.at)); // 시각순
  } finally { await t.close(); }
});
