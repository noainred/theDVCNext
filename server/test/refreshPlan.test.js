// 서버 교체 계획 — 기한(보증·EOL 중 이른 날)·분기 묶음·한 번에 뺄 수 있는 대수·걸린 서비스·범위·입력.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { addMonths, quarterEnd, bucketOf, dueOf, batchOf } from '../src/compute/refresh.js';
import { kstDay } from '../src/util/dailyTrend.js';
import { parseQuestion } from '../src/ask/parse.js';

const GB = 1024;
const host = (name, memGb, usedGb, extra = {}) => ({ name, connection: 'connected', maintenance: false, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: memGb * GB, memUsedMb: usedGb * GB, ...extra });

test('교체 계획 — 순수 계산', () => {
  assert.equal(addMonths('2026-12-31', 2), '2027-02-28');
  assert.equal(addMonths('2026-01-15', 12), '2027-01-15');
  assert.equal(addMonths('2026-11-30', 3), '2027-02-28');
  assert.deepEqual(['2027-01-01', '2027-03-31', '2027-05-10', '2027-09-02', '2027-12-19'].map(quarterEnd), ['2027-03-31', '2027-03-31', '2027-06-30', '2027-09-30', '2027-12-31']);
  assert.equal(bucketOf('2026-12-18', '2026-12-19'), 'past');
  assert.equal(bucketOf('2026-12-19', '2026-12-19'), '2026-Q4');
  assert.equal(bucketOf('2027-03-31', '2026-12-19'), '2027-Q1');
  assert.equal(bucketOf('2027-04-01', '2026-12-19'), '2027-Q2');
  // 이른 날 · 같은 날이면 EOL · 하나만 있거나 둘 다 모르면
  assert.deepEqual(dueOf({ warrantyUntil: '2027-05-01', eolDate: '2027-03-01' }), { kind: 'eol', ymd: '2027-03-01' });
  assert.deepEqual(dueOf({ warrantyUntil: '2027-03-01', eolDate: '2027-03-01' }), { kind: 'eol', ymd: '2027-03-01' });
  assert.deepEqual(dueOf({ warrantyUntil: '2027-01-01', eolDate: null }), { kind: 'warranty', ymd: '2027-01-01' });
  assert.equal(dueOf({ warrantyUntil: null, eolDate: '' }), null);
  assert.equal(dueOf({ warrantyUntil: '2027/01/01' }), null);

  // 4대 × 100GB, 사용 50GB 씩(200GB): 1대 빼면 200/300 = 66.7% · 2대 빼면 100%(90% 넘음 — tight) → 한 번에 1대씩, 2번
  const four = ['a', 'b', 'c', 'd'].map((n) => host(n, 100, 50));
  let r = batchOf(four, new Set(['a', 'b']));
  assert.deepEqual([r.status, r.batch, r.due, r.dueWorking, r.rounds, r.all.status, r.all.mem.after], ['some', 1, 2, 2, 2, 'tight', 100]);
  // 한 대만 끝나면 한 번에 다
  r = batchOf(four, new Set(['c']));
  assert.deepEqual([r.status, r.batch, r.rounds], ['all', 1, 1]);
  // 큰 것부터 뺀다(가장 나쁜 경우) — 큰 호스트(400GB)를 빼면 200/300 = 66.7%, 작은 것 둘(100GB)만 빼면 400/400 이지만 큰 것 포함이 기준
  const mixed = [host('big', 400, 100), host('s1', 100, 100), host('s2', 100, 100), host('s3', 100, 0)];
  r = batchOf(mixed, new Set(['big', 's3']));
  // big 빼면 300/300 = 100% → 한 대도 못 뺌(s3 를 먼저 빼면 될 것 같아도 가장 나쁜 경우로 본다)
  assert.deepEqual([r.status, r.batch], ['none', 0]);
  // 이미 넘친 클러스터 · 1대짜리
  assert.equal(batchOf([host('x', 100, 95), host('y', 100, 95)], new Set(['x'])).status, 'none');
  assert.equal(batchOf([host('solo', 100, 10)], new Set(['solo'])).status, 'none');
  // 값을 못 읽음(메모리·CPU 둘 다) → 판단 안 함
  const unk = [host('u1', 100, 10, { memUsedMb: null, cpuUsed: null }), host('u2', 100, 10, { memUsedMb: null, cpuUsed: null })];
  assert.deepEqual([batchOf(unk, new Set(['u1'])).status, batchOf(unk, new Set(['u1'])).batch], ['unknown', null]);
  // 끝나는 호스트가 이미 유지보수 → out
  r = batchOf([host('m', 100, 0, { maintenance: true }), host('n', 100, 10), host('o', 100, 10)], new Set(['m']));
  assert.deepEqual([r.status, r.due, r.dueWorking], ['out', 1, 0]);
});

test('교체 계획 API — 분기 묶음 · 클러스터 · 서비스 · 범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, usDc1 } = s;
    const today = kstDay(Date.now());
    const later = (days) => new Date(Date.parse(`${today}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
    const mk = async (type, name, extra = {}) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name, ...extra })).body.id;
    await mk('vcenter', 'kr-vc-01');
    // esx-a·esx-b 는 같은 분기 — 4대 클러스터(사용 50%)에서 한 번에 1대씩. esx-c 는 EOL 이 보증보다 이르다. esx-d 는 날짜 없음.
    const q = later(200);
    await mk('esxi_host', 'esx-a', { warrantyUntil: q, vendor: 'Dell', model: 'R750' });
    await mk('esxi_host', 'esx-b', { warrantyUntil: q, vendor: 'Dell', model: 'R750' });
    await mk('esxi_host', 'esx-c', { warrantyUntil: later(900), eolDate: later(30), vendor: 'Dell', model: 'R740' });
    await mk('esxi_host', 'esx-d');
    // 이미 지난 서버(서비스 태그) · 범위 밖(3년 뒤) 서버
    const dbId = await mk('server', 'erp-db', { warrantyUntil: later(-10), tags: ['service:erp'] });
    await mk('server', 'far', { warrantyUntil: later(1100) });
    assert.equal((await t.call(tok.kradmin, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', key: 'erp', tier: 1, vmPatterns: ['erp-*'] })).status, 201);

    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b', 'esx-c', 'esx-d'].map((n) => host(n, 100, 50)) }] },
    ] }), 200);
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'v1', name: 'erp-app-01', power: 'on', host: 'esx-a', cpu: 2, memMb: 4096 },
      { key: 'v2', name: 'erp-app-02', power: 'off', host: 'esx-a', cpu: 2, memMb: 4096 },
      { key: 'v3', name: 'misc-01', power: 'on', host: 'esx-c', cpu: 2, memMb: 4096 },
    ] }), 200);

    const get = (qs, tk = tok.krview) => t.call(tk, 'GET', `/api/compute/refresh${qs}`);
    let r = (await get(''));
    assert.equal(r.status, 200);
    r = r.body;
    assert.deepEqual([r.months, r.today, r.until, r.tightPct], [12, today, quarterEnd(addMonths(today, 12)), 90]);
    // 기한 있는 서버 6대 중 범위 안 4대(far 빠짐) · 날짜 없는 esx-d 는 unknown
    assert.deepEqual([r.totals.servers, r.totals.past, r.totals.upcoming, r.totals.esxi, r.totals.server, r.totals.unknown, r.totals.all], [4, 1, 3, 3, 1, 1, 6]);
    assert.equal(r.buckets[0].key, 'past');
    assert.deepEqual(r.buckets[0].servers.map((x) => [x.name, x.due.kind, x.due.days]), [['erp-db', 'warranty', -10]]);
    assert.deepEqual(r.buckets[0].servers[0].services.map((x) => x.name), ['ERP']);
    const all = r.buckets.flatMap((b) => b.servers);
    const c = all.find((x) => x.name === 'esx-c');
    assert.deepEqual([c.due.kind, c.due.ymd, c.due.days, c.vmsOn, c.vms], ['eol', later(30), 30, 1, 1]);
    const a = all.find((x) => x.name === 'esx-a');
    assert.deepEqual([a.vmsOn, a.vms, a.services.map((x) => x.name), a.role.cluster], [1, 2, ['ERP'], 'prod']);
    // esx-a·esx-b 묶음 — 클러스터 prod 에서 한 번에 1대씩(2번), 모델 Dell R750 ×2
    const qb = r.buckets.find((b) => b.key === bucketOf(q, today));
    assert.deepEqual(qb.servers.map((x) => x.name), ['esx-a', 'esx-b']);
    assert.deepEqual(qb.clusters.map((x) => [x.cluster, x.status, x.batch, x.rounds, x.due, x.hosts, x.names]), [['prod', 'some', 1, 2, 2, 4, ['esx-a', 'esx-b']]]);
    assert.deepEqual(qb.models, [{ vendor: 'Dell', model: 'R750', n: 2 }]);
    // 서비스 표 — 직접 걸린 것만, 서버 수·가장 이른 날
    assert.deepEqual(r.services.map((x) => [x.name, x.servers, x.first, x.firstDays]), [['ERP', 2, later(-10), -10]]);
    // 24개월이어도 far(약 3년 뒤)는 빠짐 · 잘못된 months 400
    assert.equal((await get('?months=24')).body.totals.servers, 4);
    assert.equal((await get('?months=36')).status, 400);
    assert.equal((await get('?months=abc')).status, 400);
    // 범위 — 다른 법인 사람은 비어 있고, 남의 데이터센터·법인은 404
    assert.equal((await get('', tok.usadmin)).body.totals.servers, 0);
    assert.equal((await get(`?corpId=${kr.id}`, tok.usadmin)).status, 404);
    assert.equal((await get(`?datacenterId=${krDc1.id}`, tok.usadmin)).status, 404);
    assert.equal((await get(`?datacenterId=${usDc1.id}`)).status, 404);
    assert.equal((await get(`?datacenterId=${krDc1.id}`)).body.totals.servers, 4);
    assert.equal((await get(`?corpId=${us.id}`, tok.cview)).body.totals.servers, 0);
    assert.equal((await t.call(null, 'GET', '/api/compute/refresh')).status, 401);
    assert.ok(dbId);

    // 질문 '교체할 서버' — 같은 계산을 서버 한 줄씩(기한 이른 순: 지난 것 → 가까운 분기)
    const ask = (qq, tk = tok.krview) => t.call(tk, 'POST', '/api/ask', { q: qq }).then((x) => x.body);
    let an = await ask('교체할 서버');
    assert.equal(an.topic, 'refresh');
    assert.deepEqual(an.rows.map((x) => x.name), ['erp-db', 'esx-c', 'esx-a', 'esx-b']);
    assert.deepEqual([an.total, an.rfMonths, an.rfUntil, an.rfUnknown, an.rfServices, an.rfBlocked, an.rfPast], [4, 12, r.until, 1, 1, 0, false]);
    const ra = an.rows.find((x) => x.name === 'esx-a');
    assert.deepEqual([ra.cluster.cluster, ra.cluster.status, ra.cluster.batch, ra.cluster.rounds, ra.vmsOn, ra.services.map((x) => x.name), ra.bucket], ['prod', 'some', 1, 2, 1, ['ERP'], bucketOf(q, today)]);
    assert.deepEqual([an.rows[0].cluster, an.rows[0].bucket, an.rows[0].due.days], [null, 'past', -10]);
    // 이미 지난 것만 · ESXi 만(개수) · 24개월 · 이름 조각 · 하드웨어 이상(없음)
    assert.deepEqual((await ask('보증 끝난 교체 대상 서버')).rows.map((x) => x.name), ['erp-db']);
    an = await ask('교체할 ESXi 호스트 몇 대?');
    assert.deepEqual([an.count, an.total], [true, 3]);
    assert.match(an.text, /교체 대상 물리 서버는 3대입니다/);
    assert.deepEqual([(await ask('2년 안에 교체할 서버')).rfMonths, (await ask('2년 안에 교체할 서버')).total], [24, 4]);
    assert.deepEqual((await ask('교체 계획 esx-c')).rows.map((x) => x.name), ['esx-c']);
    assert.equal((await ask('하드웨어 이상 있는 교체 대상 서버')).total, 0);
    // 범위 — 다른 법인 사람에게는 없음
    assert.equal((await ask('교체할 서버', tok.usadmin)).total, 0);
  } finally { await t.close(); }
});

test('질문 해석 — 교체 계획 주제', () => {
  const p = (qq) => parseQuestion(qq, { corps: [], dcs: [] });
  assert.deepEqual(['교체할 서버', '서버 교체 계획', '노후 서버', 'hardware refresh', '교체해야 할 호스트', '보증 끝나는 교체 대상'].map((x) => p(x).topic), Array(6).fill('refresh'));
  // 지난 일('교체한')·보증 목록은 다른 주제
  assert.notEqual(p('디스크 교체한 서버').topic, 'refresh');
  assert.equal(p('보증·EOL 임박 장비').topic, 'lifecycle');
  // 범위 — 6·12·24 중 덮는 가장 짧은 것, 기본 12, 24 넘으면 24
  assert.deepEqual(['교체할 서버', '6개월 안 교체할 서버', '3개월 안 교체할 서버', '1년 안 교체할 서버', '18개월 교체 계획', '반년 안에 교체할 서버', '36개월 교체 계획'].map((x) => p(x).rfMonths), [12, 6, 6, 12, 24, 6, 24]);
  assert.deepEqual([p('이미 지난 교체 대상').rfPast, p('교체할 서버').rfPast], [true, false]);
  assert.deepEqual([p('교체할 esxi').rfType, p('교체할 베어메탈 서버').rfType, p('교체할 서버').rfType], ['esxi_host', 'server', null]);
  // '서버' 가 장비 종류로 남지 않는다(ESXi 도 물리 서버)
  assert.deepEqual(p('교체할 서버').types, []);
});
