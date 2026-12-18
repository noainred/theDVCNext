// Excel(.xlsx) 가져오기 — openpyxl 로 만든 실제 파일(fixtures/devices.xlsx)과, 시험용으로 짠 ZIP(압축 폭탄·잘못된 경로)으로 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { startServer, seed } from './_helpers.js';
import { readXlsx, colIndex, unxml, XlsxError } from '../src/xlsx.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = fs.readFileSync(path.join(here, 'fixtures/devices.xlsx'));

/** 시험용 ZIP — files: { 이름: 문자열|Buffer }, deflate 여부. */
function zip(files, { deflate = true } = {}) {
  const locals = []; const central = []; let off = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const comp = deflate ? zlib.deflateRawSync(data) : data;
    const nb = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, comp); central.push(ch, nb);
    off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const WB = '<workbook><sheets><sheet name="a" sheetId="1" r:id="rId1"/></sheets></workbook>';
const rels = (target) => `<Relationships><Relationship Id="rId1" Type="x" Target="${target}"/></Relationships>`;

test('첫 시트 · 공유 문자열(한글·특수문자) · 숫자 · 빈 칸 · 빈 행 · 수식(저장값 없음 → 빈 칸)', () => {
  const rows = readXlsx(fixture);
  assert.equal(rows.length, 4); // 빈 행·두 번째 시트는 빠진다
  assert.deepEqual(rows[1].slice(0, 7), ['ICN1', 'server', 'kr-xl-01', '10.1.1.21', 'Dell', 'PowerEdge R760', '12345']);
  assert.equal(rows[1][10], '메모 & <특수>');
  assert.equal(rows[2][3], ''); assert.equal(rows[2][7], '김철수');
  assert.equal(rows[3][10] ?? '', '');
  assert.deepEqual(rows.lines, [1, 2, 3, 5]); // 빈 4행을 버려도 Excel 행 번호는 그대로
});

test('인라인 문자열 · 서식 조각 · 발음 표기 제외 · 열 건너뜀 · 참조 없는 셀', () => {
  const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>가</t></r><r><t xml:space="preserve"> 나</t></r><rPh><t>カ</t></rPh></is></c>'
    + '<c r="C1" t="b"><v>1</v></c><c><v>7</v></c></row></sheetData></worksheet>';
  const buf = zip({ 'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': rels('worksheets/s.xml'), 'xl/worksheets/s.xml': sheet }, { deflate: false });
  assert.deepEqual(readXlsx(buf), [['가 나', '', 'TRUE', '7']]);
  assert.equal(colIndex('AB12'), 27); assert.equal(colIndex('?'), -1);
  assert.equal(unxml('&lt;&#x41;&#66;&amp;&#0;'), '<AB&');
});

test('거부 — ZIP 아님 · 시트 경로 밖 · 압축 폭탄', () => {
  assert.throws(() => readXlsx(Buffer.from('a,b,c\n1,2,3\n'.repeat(5))), XlsxError);
  const evil = zip({ 'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': rels('../../etc/passwd'), 'xl/worksheets/sheet1.xml': '<worksheet/>' });
  assert.throws(() => readXlsx(evil), /시트 경로/);
  const bomb = zip({ 'xl/workbook.xml': WB, 'xl/_rels/workbook.xml.rels': rels('worksheets/sheet1.xml'), 'xl/worksheets/sheet1.xml': Buffer.alloc(40 * 1024 * 1024, 0x20) });
  assert.ok(bomb.length < 200000);
  assert.throws(() => readXlsx(bomb), /너무 큽니다/);
});

test('API — xlsx 로 미리 검사·가져오기, 권한·크기 검증은 CSV 와 같다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const b64 = fixture.toString('base64');
    const url = `/api/corps/${s.kr.id}/devices/import`;
    assert.equal((await t.call(s.tok.krview, 'POST', url, { xlsx: b64, dryRun: true })).status, 403);
    const dry = await t.call(s.tok.krop, 'POST', url, { xlsx: b64, dryRun: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.body)); assert.equal(dry.body.created, 3);
    const real = await t.call(s.tok.krop, 'POST', url, { xlsx: b64 });
    assert.equal(real.status, 200);
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const d1 = list.find((d) => d.name === 'kr-xl-01');
    assert.equal(d1.serial, '12345'); assert.deepEqual(d1.tags, ['env:prod', 'role:esxi']); assert.equal(d1.notes, '메모 & <특수>');
    assert.equal((await t.call(s.tok.krop, 'POST', url, { xlsx: 'not base64!' })).status, 400);
    assert.match((await t.call(s.tok.krop, 'POST', url, { xlsx: Buffer.from('hello').toString('base64') })).body.message, /Excel 파일 오류/);
  } finally { await t.close(); }
});
