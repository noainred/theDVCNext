// 흡기 온도 지표 — 보고 → 장비 롤업·묶음 롤업 → 장비 추이·지표 탐색·묶음 감시·질문, 옛 엣지(이름으로 찾기), 옛 DB 열 더하기.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, seed } from './_helpers.js';
import { openDb } from '../src/db.js';
import { sanitizeHardware } from '../src/edge/agentApi.js';
import { parseQuestion } from '../src/ask/parse.js';
import { HW_METRICS } from '../src/metrics/rollup.js';

test('흡기 온도 — 롤업에 쌓이고 추이·탐색·감시·질문에서 쓴다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    for (const name of ['kr-s1', 'kr-s2', 'kr-s3']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name });
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const report = (devices, collectedAt) => fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }),
    }).then((r) => r.json());
    const at = Math.floor(Date.now() / 300000) * 300000 - 240000; // 5분 경계 뒤 1분(앞 칸)
    const comps = (inlet) => [{ kind: 'temp', name: 'System Board Inlet Temp', reading: inlet }, { kind: 'temp', name: 'CPU1 Temp', reading: 70 }];
    const r = await report([
      { name: 'kr-s1', state: 'up', hardware: { health: 'ok', inletC: 24, maxTempC: 60 } }, // 0.11.0+ 엣지
      { name: 'kr-s2', state: 'up', hardware: { health: 'ok', maxTempC: 70, components: comps(30) } }, // 옛 엣지 — 이름으로
      { name: 'kr-s3', state: 'up', hardware: { health: 'ok', maxTempC: 65, components: [{ kind: 'temp', name: 'CPU1 Temp', reading: 65 }] } }, // 흡기 센서 없음
    ], at);
    assert.equal(r.sampled, 3);
    const devs = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const id = (n) => (devs.items || devs).find((d) => d.name === n).id;

    // 장비 추이 — 흡기와 최고 온도는 다른 값, 흡기 센서가 없으면 null(최고 온도로 대신하지 않는다)
    const series = async (n) => (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${id(n)}/metrics?range=1h`)).body;
    const p2 = (await series('kr-s2')).points.find((p) => p.temp !== null);
    assert.deepEqual([p2.inlet, p2.inletMax, p2.temp], [30, 30, 70]);
    assert.equal((await series('kr-s1')).summary.inlet.avg, 24);
    const s3 = await series('kr-s3');
    assert.deepEqual([s3.summary.inlet.samples, s3.summary.temp.samples], [0, 1]);

    // 지표 탐색 — 데이터센터별 흡기 최대·평균(묶음 표)
    const ex = (await t.call(s.tok.cview, 'GET', `/api/metrics/explore?metric=inlet&by=datacenter&corpId=${s.kr.id}&agg=max`)).body;
    assert.equal(ex.source, 'group');
    assert.equal(ex.unit, '°C');
    assert.deepEqual(ex.groups.map((g) => [g.label, g.avg, g.max, g.samples]), [['KR › ICN1', 27, 30, 2]]);

    // 묶음 감시 — 흡기 온도를 고를 수 있고 조건 문구가 '흡기 온도'
    const m = await t.call(s.tok.admin, 'POST', '/api/group-monitors', { name: 'DC 흡기', metric: 'inlet', by: 'datacenter', agg: 'max', op: '>', threshold: 32, forMinutes: 15 });
    assert.equal(m.status, 201);
    const list = (await t.call(s.tok.admin, 'GET', '/api/group-monitors')).body;
    assert.match(JSON.stringify(list), /흡기 온도 최대 > 32°C 15분/);

    // 질문 — '흡기 온도 높은 서버' 는 흡기 순, 흡기를 모르는 장비는 빠진다
    const ask = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: '흡기 온도 높은 서버' })).body;
    assert.deepEqual(ask.rows.map((x) => [x.name, x.inlet]), [['kr-s2', 30], ['kr-s1', 24]]);
    const cond = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: '흡기 온도 28도 이상' })).body;
    assert.deepEqual(cond.rows.map((x) => x.name), ['kr-s2']);

    // CSV 에 흡기 열
    const csv = await (await fetch(`${t.base}/api/corps/${s.kr.id}/devices/${id('kr-s2')}/metrics.csv?range=24h`, { headers: { authorization: `Bearer ${s.tok.krview}` } })).text();
    assert.match(csv.split(/\r\n/)[0], /inlet_c_avg,inlet_c_max/);
  } finally { await t.close(); }
});

test('정제 — 옛 엣지는 온도 센서 이름으로 흡기를 채운다', () => {
  assert.equal(sanitizeHardware({ components: [{ kind: 'temp', name: '01-Inlet Ambient', reading: '22' }, { kind: 'temp', name: 'CPU 1', reading: 70 }] }).inletC, 22);
  assert.equal(sanitizeHardware({ inletC: 25, components: [{ kind: 'temp', name: 'Inlet', reading: 30 }] }).inletC, 25); // 엣지 값이 먼저
  assert.equal(sanitizeHardware({ components: [{ kind: 'temp', name: 'CPU 1', reading: 70 }] }).inletC, null);
  assert.equal(sanitizeHardware({ components: [{ kind: 'temp', name: 'Inlet', reading: 999 }] }).inletC, null); // 범위 밖
  assert.ok(HW_METRICS.includes('inlet'));
});

test('질문 해석 — 흡기 온도는 온도와 다른 지표', () => {
  assert.equal(parseQuestion('흡기 온도 높은 서버').top.metric, 'inlet');
  assert.equal(parseQuestion('inlet 높은 장비').top.metric, 'inlet');
  assert.deepEqual(parseQuestion('흡기온도 30도 이상').conds, [{ metric: 'inlet', op: 'ge', value: 30 }]);
  assert.equal(parseQuestion('온도 높은 서버').top.metric, 'temp');
});

test('옛 DB — 흡기 열이 없으면 더한다(좁은 묶음 표 채우기 전에)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'inlet-'));
  try {
    const file = join(dir, 'old.db');
    let db = openDb(file);
    const tables = ['metrics_rollup', 'metrics_group', 'metrics_group_dc', 'metrics_group_type'];
    for (const tb of tables) for (const c of ['inlet_sum', 'inlet_n', 'inlet_max']) db.exec(`ALTER TABLE ${tb} DROP COLUMN ${c}`);
    // 좁은 표가 비어 있고 넓은 표에 값이 있으면 다시 열 때 채운다 — 그 쿼리가 흡기 열을 읽는다
    db.exec("INSERT INTO metrics_group (res, bucket, corp_id, datacenter_id, type, cpu_sum, cpu_n) VALUES (300, 0, 1, 1, 'server', 10, 1)");
    db.close();
    db = openDb(file);
    for (const tb of tables) assert.ok(db.prepare(`PRAGMA table_info(${tb})`).all().some((c) => c.name === 'inlet_max'), tb);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM metrics_group_dc').get().n, 1);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
