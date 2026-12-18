import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseCsv, toCsv, csvCell, unescapeFormula } from '../src/csv.js';

let t; let s;
before(async () => { t = await startServer(); s = await seed(t); });
after(async () => { await t.close(); });

const url = () => `/api/corps/${s.kr.id}/devices/import`;

test('CSV 파서 — 따옴표·쉼표·줄바꿈·BOM·빈 줄', () => {
  assert.deepEqual(parseCsv('\uFEFFa,b\r\n"x, y","he said ""hi"""\n\n"multi\nline",z'), [['a', 'b'], ['x, y', 'he said "hi"'], ['multi\nline', 'z']]);
  assert.throws(() => parseCsv('a,"b'));
  // 수식 주입 방지와 왕복
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(unescapeFormula("'=SUM(A1)"), '=SUM(A1)');
  assert.equal(unescapeFormula("'plain"), "'plain");
  assert.deepEqual(parseCsv(toCsv(['a'], [['-x,1']])), [['a'], ["'-x,1"]]);
});

test('미리 검사(dryRun)는 아무것도 쓰지 않고, 본 실행은 생성·수정(upsert)한다', async () => {
  const { tok } = s;
  const csv = 'datacenter,type,name,serial\nICN1,server,imp-01,S1\nPUS1,vcenter,imp-vc-01,S2\n';
  const dry = await t.call(tok.krop, 'POST', url(), { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.created, 2);
  let list = (await t.call(tok.krop, 'GET', `/api/corps/${s.kr.id}/devices?q=imp-`)).body;
  assert.equal(list.length, 0);

  const run = await t.call(tok.krop, 'POST', url(), { csv });
  assert.equal(run.status, 200);
  assert.deepEqual([run.body.created, run.body.updated], [2, 0]);

  // 같은 이름 → 수정. 머리글에 없는 열(serial)은 유지, 있는 열은 반영
  const up = await t.call(tok.krop, 'POST', url(), { csv: '데이터센터,이름,담당자\nICN1,imp-01,홍길동\n' });
  assert.deepEqual([up.body.created, up.body.updated], [0, 1]);
  list = (await t.call(tok.krop, 'GET', `/api/corps/${s.kr.id}/devices?q=imp-01`)).body;
  assert.equal(list[0].owner, '홍길동');
  assert.equal(list[0].serial, 'S1');
  assert.equal(list[0].type, 'server');
  const detail = (await t.call(tok.krop, 'GET', `/api/corps/${s.kr.id}/devices/${list[0].id}`)).body;
  assert.deepEqual(detail.history.map((h) => h.action), ['device.update', 'device.create']); // CSV 로 들어와도 장비별 기록
});

test('한 줄이라도 오류면 전부 저장하지 않는다(줄 번호와 사유 보고)', async () => {
  const { tok } = s;
  const csv = 'datacenter,type,name\nICN1,server,ok-01\nNOPE,server,bad-dc\nICN1,toaster,bad-type\nICN1,server,ok-01\nICN1,,new-no-type\n';
  const r = await t.call(tok.krop, 'POST', url(), { csv });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.errors.map((e) => e.line), [3, 4, 5, 6]);
  const list = (await t.call(tok.krop, 'GET', `/api/corps/${s.kr.id}/devices?q=ok-01`)).body;
  assert.equal(list.length, 0);
});

test('다른 법인 데이터센터 코드는 쓸 수 없다 · 강제 정책 위반 줄은 거부', async () => {
  const { tok } = s;
  assert.equal((await t.call(tok.krop, 'POST', url(), { csv: 'datacenter,type,name\nIAD1,server,x-01\n' })).status, 422);
  await t.call(tok.admin, 'POST', '/api/policies', { name: '이름 규칙', type: 'naming', enforcement: 'enforce', rules: { pattern: '^[a-z0-9-]+$' }, targetAll: false, targetCorpIds: [s.kr.id] });
  const r = await t.call(tok.krop, 'POST', url(), { csv: 'datacenter,type,name\nICN1,server,UPPER\n' });
  assert.equal(r.status, 422);
  assert.match(r.body.errors[0].message, /이름 규칙/);
});

test('가져오기 권한: 조회자·타 법인·중앙 관리자(소속 없음)는 불가', async () => {
  const { tok } = s;
  const csv = 'datacenter,type,name\nICN1,server,perm-01\n';
  assert.equal((await t.call(tok.krview, 'POST', url(), { csv })).status, 403);
  assert.equal((await t.call(tok.admin, 'POST', url(), { csv })).status, 403);
  assert.equal((await t.call(tok.usadmin, 'POST', url(), { csv })).status, 404);
});

test('내보내기 CSV 는 가져오기와 왕복된다', async () => {
  const { tok } = s;
  const res = await fetch(`${t.base}/api/corps/${s.kr.id}/devices/export.csv`, { headers: { authorization: `Bearer ${tok.krview}` } });
  assert.equal(res.status, 200);
  const text = await res.text();
  const rows = parseCsv(text);
  assert.deepEqual(rows[0], ['datacenter', 'type', 'name', 'mgmtAddress', 'vendor', 'model', 'serial', 'owner', 'status', 'tags', 'notes', 'warrantyUntil', 'eolDate', 'upstream']);
  assert.ok(rows.length > 1);
  const back = await t.call(tok.krop, 'POST', url(), { csv: text, dryRun: true });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.created, 0);
  assert.equal(back.body.updated, rows.length - 1);
});

test('대량(5,000행) 가져오기가 한 번에 처리된다', async () => {
  const { tok } = s;
  const lines = ['datacenter,type,name,serial'];
  for (let i = 0; i < 5000; i += 1) lines.push(`ICN1,server,bulk-${String(i).padStart(5, '0')},SN${i}`);
  const t0 = Date.now();
  const r = await t.call(tok.krop, 'POST', url(), { csv: lines.join('\n') });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.created, 5000);
  assert.ok(Date.now() - t0 < 15000, `너무 느림 ${Date.now() - t0}ms`);
});
