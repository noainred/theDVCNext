import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseQuestion } from '../src/ask/parse.js';

const ctx = { corps: [{ id: 1, code: 'KR', name: '한국 법인' }, { id: 2, code: 'US', name: '미국 법인' }], dcs: [{ id: 10, code: 'ICN1', name: '인천 1센터', corpId: 1 }] };

test('해석 — 법인·데이터센터·종류·지표 조건·개수', () => {
  const p = parseQuestion('KR ICN1 에서 CPU 80% 넘는 ESXi 몇 대?', ctx);
  assert.equal(p.topic, 'devices');
  assert.equal(p.count, true);
  assert.deepEqual([p.corpIds, p.dcIds, p.types], [[1], [10], ['esxi_host']]);
  assert.deepEqual(p.conds, [{ metric: 'cpu', op: 'ge', value: 80 }]);
  assert.deepEqual(p.unknown, []);
  assert.deepEqual(parseQuestion('cpu 80 이상 서버', ctx).types, ['server']); // '이상' 뒤 낱말을 삼키지 않는다
  assert.equal(parseQuestion('메모리가 30 미만', ctx).conds[0].op, 'le');
});

test('해석 — 주제·상태·기간·태그·이름, 못 알아들은 낱말은 그대로 돌려준다', () => {
  const at = Date.UTC(2026, 11, 18, 3, 0); // KST 12:00
  const y = parseQuestion('어제 장애 이벤트', ctx, at);
  assert.equal(y.topic, 'events');
  assert.deepEqual(y.states, ['down']);
  assert.equal(y.until, Date.UTC(2026, 11, 17, 15, 0)); // KST 자정
  assert.equal(y.until - y.since, 86400000);
  assert.equal(parseQuestion('디스크 가득 찰 장비', ctx).topic, 'forecasts');
  assert.equal(parseQuestion('평소와 다른 장비', ctx).topic, 'anomalies');
  assert.equal(parseQuestion('열린 사건', ctx).open, true);
  const t = parseQuestion('env:prod -env:dev 보고 끊긴 장비', ctx);
  assert.deepEqual([t.tags, t.states, t.unknown], [['env:prod', '-env:dev'], ['stale'], []]);
  assert.deepEqual(parseQuestion('kr-esx-001 상태', ctx).names, ['kr-esx-001']);
  assert.deepEqual(parseQuestion('메모리 상위 5', ctx).top, { n: 5, metric: 'memory' });
  assert.deepEqual(parseQuestion('바나나 cpu', ctx).unknown, ['바나나']);
  // 'kr-esx' 의 kr 은 법인 코드로 보지 않는다
  assert.deepEqual(parseQuestion('kr-esx-001', ctx).corpIds, []);
});

test('해석 — 긴 입력도 선형 시간', () => {
  const s = Date.now();
  parseQuestion('cpu 1 '.repeat(5000) + 'a'.repeat(5000), ctx);
  assert.ok(Date.now() - s < 500);
});

let t; let s; let token;
before(async () => {
  t = await startServer(); s = await seed(t);
  const add = (corp, dc, tok, name, type, tags = '') => t.call(tok, 'POST', `/api/corps/${corp}/devices`, { datacenterId: dc, type, name, tags });
  await add(s.kr.id, s.krDc1.id, s.tok.kradmin, 'kr-esx-1', 'esxi_host', 'env:prod');
  await add(s.kr.id, s.krDc1.id, s.tok.kradmin, 'kr-esx-2', 'esxi_host', 'env:dev');
  await add(s.kr.id, s.krDc2.id, s.tok.kradmin, 'kr-esx-3', 'esxi_host');
  await add(s.us.id, s.usDc1.id, s.tok.usadmin, 'us-esx-1', 'esxi_host');
  token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
  const usTok = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.us.id}/agents`, { name: 'e' })).body.token;
  const rep = (tk, devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${tk}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) });
  await rep(token, [{ name: 'kr-esx-1', state: 'up', cpu: 91 }, { name: 'kr-esx-2', state: 'up', cpu: 40 }, { name: 'kr-esx-3', state: 'down', cpu: null }]);
  await rep(usTok, [{ name: 'us-esx-1', state: 'up', cpu: 95 }]);
});
after(async () => { await t.close(); });

const ask = (tok, q) => t.call(tok, 'POST', '/api/ask', { q });

test('API — 조건·개수·정렬, 범위 밖 법인은 보이지 않는다', async () => {
  let r = await ask(s.tok.admin, 'CPU 80% 넘는 ESXi 몇 대?');
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 2); // kr-esx-1, us-esx-1
  assert.match(r.body.text, /2대/);
  r = await ask(s.tok.kradmin, 'CPU 80% 넘는 ESXi 몇 대?');
  assert.equal(r.body.total, 1); // 법인 사용자는 자기 법인만
  r = await ask(s.tok.kradmin, 'US 장비');
  assert.ok(r.body.rows.every((x) => x.corpCode === 'KR'));
  assert.ok(r.body.unknown.includes('us')); // 볼 수 없는 법인 코드는 알아듣지 않는다
  r = await ask(s.tok.admin, 'ICN1 장비');
  assert.deepEqual(r.body.rows.map((x) => x.name).sort(), ['kr-esx-1', 'kr-esx-2']);
  r = await ask(s.tok.admin, 'cpu 상위 2');
  assert.deepEqual(r.body.rows.map((x) => x.name), ['us-esx-1', 'kr-esx-1']);
  r = await ask(s.tok.admin, 'env:prod 장비');
  assert.deepEqual(r.body.rows.map((x) => x.name), ['kr-esx-1']);
  r = await ask(s.tok.admin, '장애 장비');
  assert.deepEqual(r.body.rows.map((x) => x.name), ['kr-esx-3']);
  r = await ask(s.tok.admin, 'cpu 10 이하'); // 못 읽은 값(null)은 0 이 아니다 — kr-esx-3 은 나오지 않는다
  assert.equal(r.body.total, 0);
  r = await ask(s.tok.admin, '열린 장애 이벤트');
  assert.equal(r.body.topic, 'events');
  assert.deepEqual(r.body.rows.map((x) => x.deviceName), ['kr-esx-3']);
  assert.equal((await ask(s.tok.admin, '')).status, 400);
  assert.equal((await ask(s.tok.admin, 'x'.repeat(301))).status, 400);
});

test('문장 — 받침에 맞는 조사', async () => {
  const { josa } = await import('../src/ask/routes.js');
  assert.equal(josa('장비', '은', '는'), '는');
  assert.equal(josa('사건', '은', '는'), '은');
  assert.equal(josa('대', '을', '를'), '를');
  assert.equal(josa('건', '을', '를'), '을');
  const r = await ask(s.tok.admin, 'CPU 80% 넘는 ESXi 몇 대?');
  assert.equal(r.body.text, '조건에 맞는 장비는 2대입니다.');
});

test('질문 — 인증서·구성 변경·SLO 주제', () => {
  const sc = { corps: [{ id: 1, code: 'KR' }], dcs: [], devices: [] };
  const at = Date.now();
  let p = parseQuestion('KR 인증서 만료 임박', sc, at);
  assert.equal(p.topic, 'certs'); assert.deepEqual(p.corpIds, [1]); assert.deepEqual(p.unknown, []);
  p = parseQuestion('최근 7일 펌웨어 변경', sc, at);
  assert.equal(p.topic, 'changes'); assert.ok(p.since > at - 8 * 86400000);
  assert.equal(parseQuestion('SLO 어때', sc, at).topic, 'slos');
  assert.equal(parseQuestion('오류 예산 남은 것', sc, at).topic, 'slos');
  assert.deepEqual(parseQuestion('정상 tls 인증서', sc, at).states, ['up']);
});
