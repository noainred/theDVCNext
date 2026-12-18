import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { fitRunway, computeClusterForecasts, storeClusterForecasts, asClusterDeviceForecasts } from '../src/cluster/forecast.js';
import { clusterWriter, vcenterClusters } from '../src/cluster/clusters.js';
import { forecastDetail, applyForecastEvents } from '../src/insight/forecastEvents.js';
import { parseQuestion } from '../src/ask/parse.js';

test('질문 — 여유 바닥 낱말은 클러스터 runway, 쏠림·과할당·부족은 그대로', () => {
  const mode = (q) => { const p = parseQuestion(q, { corps: [], datacenters: [] }); return [p.topic, p.infraMode ?? null]; };
  assert.deepEqual(mode('여유가 바닥날 클러스터'), ['clusters', 'runway']);
  assert.deepEqual(mode('곧 N+1 넘을 클러스터'), ['clusters', 'runway']);
  assert.deepEqual(mode('클러스터 여유 언제까지'), ['clusters', 'runway']);
  assert.deepEqual(mode('쏠린 클러스터'), ['clusters', 'imbalance']);
  assert.deepEqual(mode('과할당 클러스터'), ['clusters', 'overcommit']);
  assert.deepEqual(mode('부족한 클러스터'), ['clusters', null]);
  assert.deepEqual(mode('곧 가득 찰 데이터스토어'), ['datastores', 'forecast']);
});

const DAY = 86400000;
const kst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);

test('fitRunway — 7일 이상·꾸준히 늘 때만, 이미 100 넘으면 예측 아님', () => {
  const today = 20000;
  const line = (n, from, slope) => Array.from({ length: n }, (_, i) => [today - (n - 1 - i), from + slope * i]);
  const f = fitRunway(line(10, 80, 1), today); // 오늘 89 → 11일
  assert.deepEqual([f.current, f.slopePerDay, f.daysToFull, f.days], [89, 1, 11, 10]);
  assert.equal(fitRunway(line(6, 80, 1), today), null); // 6일뿐
  assert.equal(fitRunway(line(10, 80, 0.04), today), null); // 거의 그대로
  assert.equal(fitRunway(line(10, 95, 1), today), null); // 이미 100 넘음 — 지금 'N+1 초과' 로 보인다
  assert.equal(fitRunway(line(10, 80, -1), today), null);
  assert.equal(fitRunway([[1, 80], [2, 99], [3, 70], [4, 95], [5, 60], [6, 98], [7, 81], [8, 75]].map(([d, v]) => [today - 8 + d, v]), today), null); // 들쭉날쭉(R² 낮음)
});

test('클러스터 여유 예측 — 하루 최고값 기록·예측 저장·목록·용량·곧 목록·예고 이벤트', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const vc = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'vcenter', name: 'kr-vc-1' })).body.id;
    const at = Date.now();
    const item = (key, name, cpuN1, memN1) => ({ key, name, ha: true, admission: true, drs: true, drsMode: 'fullyAutomated', hostCount: 3, activeCount: 3, cpuPct: 40, cpuN1, memPct: 50, memN1, status: 'ok', hosts: [] });
    const w = clusterWriter(t.db, s.kr.id);
    // 같은 날 두 번 — 큰 값이 남고, 못 읽은 값(null)은 덮지 않는다
    w(vc, [item('c1', 'prod', 50, 90)], at);
    w(vc, [item('c1', 'prod', null, 85)], at + 1000);
    assert.deepEqual({ ...t.db.prepare('SELECT cpu_n1, mem_n1 FROM cluster_daily WHERE vcenter_id = ? AND day = ?').get(vc, kst(at)) }, { cpu_n1: 50, mem_n1: 90 });
    // 지난 14일: prod 메모리 하루 +0.5%p(오늘 약 95.5 → 약 9일), dev 는 평평, fast 는 하루 +1%p(오늘 약 96 → 약 4일)
    w(vc, [item('c1', 'prod', 50, 90), item('c2', 'dev', 30, 40), item('c3', 'fast', 20, 83)], at);
    const ins = t.db.prepare('INSERT OR REPLACE INTO cluster_daily (vcenter_id, cl_key, day, cpu_n1, mem_n1) VALUES (?, ?, ?, ?, ?)');
    for (let i = 13; i >= 0; i -= 1) {
      ins.run(vc, 'c1', kst(at - i * DAY), 50 + (i % 3), 89 - i * 0.5 + 6.5);
      ins.run(vc, 'c2', kst(at - i * DAY), 30, 40 + (i % 2));
      ins.run(vc, 'c3', kst(at - i * DAY), 20, 96 - i);
    }
    const list = computeClusterForecasts(t.db, s.kr.id, at);
    assert.deepEqual(list.map((f) => [f.name, f.resource]).sort(), [['fast', 'mem'], ['prod', 'mem']]);
    const fast = list.find((f) => f.name === 'fast');
    assert.ok(fast.daysToFull > 3 && fast.daysToFull < 5, `fast ${fast.daysToFull}`);
    storeClusterForecasts(t.db, s.kr.id, list, at);
    const cl = Object.fromEntries(vcenterClusters(t.db, vc).map((c) => [c.name, c]));
    assert.equal(cl.dev.forecast, null);
    assert.equal(cl.fast.forecast.resource, 'mem');
    // 용량 요약·곧 목록(30일)
    const sum = (await t.call(s.tok.krview, 'GET', '/api/capacity/summary')).body;
    assert.equal(sum.totals.clusters.soon, 2);
    const soon = (await t.call(s.tok.krview, 'GET', '/api/capacity/soon')).body;
    assert.deepEqual(soon.clusters.map((c) => c.name), ['fast', 'prod']); // 가까운 순
    assert.equal((await t.call(s.tok.usadmin, 'GET', '/api/capacity/soon')).body.clusters.length, 0); // 다른 법인은 안 보인다
    // 질문 — '여유가 바닥날 클러스터' 는 예측 가까운 순(90일 안), 쏠림·과할당 낱말이 있으면 그쪽이 먼저
    const ask = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: '여유가 바닥날 클러스터' })).body;
    assert.deepEqual([ask.topic, ask.total, ask.rows.map((c) => c.name)], ['clusters', 2, ['fast', 'prod']]);
    assert.equal((await t.call(s.tok.usadmin, 'POST', '/api/ask', { q: '곧 N+1 넘을 클러스터' })).body.total, 0); // 다른 법인
    // 컴퓨팅 가상화 '볼 것' — 30일 안이면 runway
    const view = (await t.call(s.tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.equal(view.checks.filter((c) => c.kind === 'runway').length, 2);
    // 예고 이벤트 — 기본 7일 안인 fast 만, 내용은 클러스터 문장
    const items = asClusterDeviceForecasts(list);
    assert.match(forecastDetail(items.filter((f) => f.metric === 'cl:fast')), /^클러스터 fast 1대 장애 시 메모리 약 [\d.]+일 뒤 100%\(지금 [\d.]+%, 하루 \+1%p\)$/);
    applyForecastEvents(t.db, s.kr.id, items, at);
    const ev = t.db.prepare("SELECT device_id, detail FROM events WHERE kind = 'forecast' AND ended_at IS NULL").all();
    assert.equal(ev.length, 1); assert.equal(ev[0].device_id, vc); assert.match(ev[0].detail, /^클러스터 fast/);
  } finally { await t.close(); }
});

test('클러스터 1대 장애 시 추이 — 하루 한 점·빈 날 null·추정선·범위·입력 검증', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const vc = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'vcenter', name: 'kr-vc-1' })).body.id;
    const at = Date.now();
    const item = (key, name, memN1) => ({ key, name, ha: true, admission: true, drs: true, drsMode: 'fullyAutomated', hostCount: 3, activeCount: 3, cpuPct: 40, cpuN1: 50, memPct: 50, memN1, status: 'ok', hosts: [] });
    clusterWriter(t.db, s.kr.id)(vc, [item('c1', 'prod', 90), item('c2', 'flat', 40)], at);
    const ins = t.db.prepare('INSERT OR REPLACE INTO cluster_daily (vcenter_id, cl_key, day, cpu_n1, mem_n1) VALUES (?, ?, ?, ?, ?)');
    for (let i = 13; i >= 0; i -= 1) {
      if (i === 5) continue; // 하루 비움 — 0 이 아니라 null 로 나와야 한다
      ins.run(vc, 'c1', kst(at - i * DAY), 50, 90 - i * 0.5);
      ins.run(vc, 'c2', kst(at - i * DAY), 30, 40 + (i % 2));
    }
    storeClusterForecasts(t.db, s.kr.id, computeClusterForecasts(t.db, s.kr.id, at), at);
    const url = (q) => `/api/compute/vcenters/${vc}/cluster-trend?${q}`;
    const r = await t.call(s.tok.kradmin, 'GET', url('cluster=c1'));
    assert.equal(r.status, 200);
    const d = r.body;
    assert.equal(d.name, 'prod');
    assert.equal(d.days, 30);
    assert.equal(d.threshold, 100);
    assert.equal(d.forecast.resource, 'mem');
    // 실제 값 30칸(오늘이 마지막) + 추정 칸(바닥나는 날 + 2일, 최대 60)
    const actual = d.points.slice(0, 30);
    const ahead = d.points.slice(30);
    assert.equal(ahead.length, Math.min(60, Math.ceil(d.forecast.daysToFull) + 2));
    assert.equal(actual[29].memN1, 90);
    assert.equal(actual[29].memProj, d.forecast.current); // 추정선은 오늘 점에서 시작
    assert.equal(actual[29 - 5].memN1, null);
    assert.equal(actual[29 - 5].cpuN1, null);
    assert.equal(actual[0].memN1, null); // 기록 전 날
    assert.ok(ahead.every((p) => p.memN1 === null && p.cpuN1 === null && typeof p.memProj === 'number'));
    assert.ok(ahead.at(-1).memProj > 100, `마지막 추정 ${ahead.at(-1).memProj}`);
    assert.ok(d.points.every((p, i) => i === 0 || p.t - d.points[i - 1].t === DAY), '하루 간격');
    assert.equal(kst(actual[29].t), kst(at)); // 마지막 실제 칸 = 오늘(KST)
    assert.ok(!('cpuProj' in actual[29]));
    // 추세 없는 클러스터 — 예측·추정선 없음, 90일 보기
    const flat = (await t.call(s.tok.kradmin, 'GET', url('cluster=c2&days=90'))).body;
    assert.equal(flat.forecast, null);
    assert.equal(flat.points.length, 90);
    assert.ok(flat.points.every((p) => !('memProj' in p) && !('cpuProj' in p)));
    // 입력·범위
    assert.equal((await t.call(s.tok.kradmin, 'GET', url('days=30'))).status, 400);
    assert.equal((await t.call(s.tok.kradmin, 'GET', url('cluster=c1&days=7'))).status, 400);
    assert.equal((await t.call(s.tok.kradmin, 'GET', url('cluster=nope'))).status, 404);
    assert.equal((await t.call(s.tok.usadmin, 'GET', url('cluster=c1'))).status, 404); // 다른 법인
    assert.equal((await t.call(s.tok.krview, 'GET', url('cluster=c1'))).status, 200); // 조회만 하는 법인 사용자도 본다
    assert.equal((await t.call(s.tok.admin, 'GET', url('cluster=c1'))).status, 200); // 중앙
  } finally { await t.close(); }
});
