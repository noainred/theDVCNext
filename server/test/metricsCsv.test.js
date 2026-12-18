// 장비 추이 CSV — 머리글·값·빈 칸(못 읽음은 0 이 아님)·범위 검사·다른 법인 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('장비 추이 CSV', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const d = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-m/1' })).body;
    const H = 3600; const b = Math.floor(Date.now() / 1000 / H) * H - 2 * H;
    t.db.prepare('INSERT INTO metrics_rollup (device_id, res, bucket, corp_id, cpu_sum, cpu_n, cpu_max, up_n) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(d.id, H, b, s.kr.id, 120, 2, 80, 2);
    const get = async (q, tok = s.tok.krview) => { const r = await fetch(`${t.base}/api/corps/${s.kr.id}/devices/${d.id}/metrics.csv${q}`, { headers: { authorization: `Bearer ${tok}` } }); return { status: r.status, text: await r.text(), cd: r.headers.get('content-disposition') }; };
    const r = await get('?range=7d');
    assert.equal(r.status, 200);
    assert.match(r.cd, /metrics-KR-kr-m_1-7d\.csv/);
    const lines = r.text.replace(/^\uFEFF/, '').trim().split(/\r\n/);
    assert.match(lines[0], /^ts_utc,cpu_pct_avg,cpu_pct_max,memory_pct_avg,/);
    assert.ok(lines[0].endsWith(',availability_pct'));
    const row = lines.find((l) => l.startsWith(new Date(b * 1000).toISOString()));
    assert.ok(row, 'bucket row');
    const cells = row.split(',');
    assert.equal(cells[1], '60'); assert.equal(cells[2], '80'); assert.equal(cells[3], ''); assert.equal(cells.at(-1), '100');
    assert.equal((await get('?range=9y')).status, 400);
    assert.equal((await get('?range=24h', s.tok.usadmin)).status, 404);
  } finally { await t.close(); }
});
