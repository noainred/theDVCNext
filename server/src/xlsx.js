// Excel(.xlsx) 첫 시트 읽기 — 의존성 없이 ZIP(중앙 디렉터리) + 필요한 XML 세 개만 푼다. 값은 셀에 저장된 결과값(<v>)을 쓰고 수식은 계산하지 않는다.
// 외부 입력이므로: 항목 수·압축 해제 크기 상한(압축 폭탄), 경로는 알려진 이름만, 정규식은 한 번 훑는 단순 형태만 쓴다.
import zlib from 'node:zlib';

export const MAX_ENTRIES = 2000;
export const MAX_UNCOMPRESSED = 32 * 1024 * 1024; // 항목 하나 · 전체 합 모두
const MAX_COLS = 64;

export class XlsxError extends Error {}

/** ZIP 중앙 디렉터리 → Map(이름 → { method, csize, usize, offset }) */
export function zipEntries(buf) {
  const min = Math.max(0, buf.length - 65557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new XlsxError('ZIP 파일이 아닙니다(.xlsx 인지 확인하세요).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES) throw new XlsxError('파일 안 항목이 너무 많습니다.');
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new XlsxError('ZIP 목록이 손상됐습니다.');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    out.set(name, { method, csize, usize, offset });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

function readEntry(buf, e, budget) {
  if (e.offset + 30 > buf.length || buf.readUInt32LE(e.offset) !== 0x04034b50) throw new XlsxError('ZIP 항목이 손상됐습니다.');
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  if (start + e.csize > buf.length) throw new XlsxError('ZIP 항목이 잘렸습니다.');
  const raw = buf.subarray(start, start + e.csize);
  const cap = Math.min(MAX_UNCOMPRESSED, budget.left);
  let data;
  if (e.method === 0) data = raw;
  else if (e.method === 8) {
    try { data = zlib.inflateRawSync(raw, { maxOutputLength: cap + 1 }); } catch (err) {
      throw new XlsxError(err.code === 'ERR_BUFFER_TOO_LARGE' || /larger than/.test(err.message) ? '압축을 푼 크기가 너무 큽니다.' : '압축을 풀지 못했습니다.');
    }
  } else throw new XlsxError(`지원하지 않는 압축 방식(${e.method})입니다.`);
  if (data.length > cap) throw new XlsxError('압축을 푼 크기가 너무 큽니다.');
  budget.left -= data.length;
  return data.toString('utf8');
}

const ENT = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
export function unxml(s) {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (m, e) => {
    if (e[0] !== '#') return ENT[e];
    const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
  });
}
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? unxml(m[1]) : null; };
/** <si>·<is> 안의 글자 — 서식 조각(<r><t>)을 이어 붙이고 발음 표기(<rPh>)는 뺀다. */
const textOf = (xml) => {
  const noPh = xml.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/g, '');
  let s = '';
  for (const m of noPh.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>|<t\s*\/>/g)) s += m[1] ? unxml(m[1]) : '';
  return s;
};
/** 'BC' → 54(0부터) */
export function colIndex(ref) {
  const m = /^([A-Z]{1,3})/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** .xlsx 바이트 → 첫 시트의 행 배열(각 행은 문자열 배열, 빈 행은 버림). rows.lines[i] = 그 행의 Excel 행 번호. */
export function readXlsx(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new XlsxError('파일이 비어 있습니다.');
  const entries = zipEntries(buf);
  const budget = { left: MAX_UNCOMPRESSED };
  const get = (name) => { const e = entries.get(name); return e ? readEntry(buf, e, budget) : null; };
  const wb = get('xl/workbook.xml');
  if (!wb) throw new XlsxError('Excel 통합 문서(xl/workbook.xml)가 없습니다.');
  const firstSheet = /<sheet\b[^>]*>/.exec(wb);
  if (!firstSheet) throw new XlsxError('시트가 없습니다.');
  const rid = attr(firstSheet[0], 'r:id');
  const rels = get('xl/_rels/workbook.xml.rels') || '';
  let target = null;
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) if (attr(m[0], 'Id') === rid) target = attr(m[0], 'Target');
  if (!target) target = 'worksheets/sheet1.xml';
  const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  if (!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path)) throw new XlsxError('시트 경로가 올바르지 않습니다.');
  const sheet = get(path);
  if (!sheet) throw new XlsxError('첫 시트를 찾지 못했습니다.');
  const ssXml = get('xl/sharedStrings.xml');
  const shared = ssXml ? [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => (m[1] ? textOf(m[1]) : '')) : [];

  const rows = [];
  const lines = []; // Excel 행 번호(빈 행을 버려도 오류 줄 번호가 Excel 과 맞게)
  let rowSeq = 0;
  for (const rm of sheet.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rAttr = Number(attr(`<row${rm[1]}>`, 'r'));
    rowSeq = Number.isInteger(rAttr) && rAttr > 0 ? rAttr : rowSeq + 1;
    if (!rm[2]) continue;
    const row = [];
    let seq = 0;
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const head = `<c${cm[1]}>`;
      const ref = attr(head, 'r');
      const col = ref ? colIndex(ref) : seq;
      seq = col + 1;
      if (col < 0 || col >= MAX_COLS) continue;
      const body = cm[2] || '';
      const t = attr(head, 't');
      const v = /<v>([^<]*)<\/v>/.exec(body);
      let val = '';
      if (t === 's') val = v ? shared[Number(v[1])] ?? '' : '';
      else if (t === 'inlineStr') val = textOf(body);
      else if (t === 'b') val = v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : '';
      else val = v ? unxml(v[1]) : '';
      while (row.length < col) row.push('');
      row[col] = val;
    }
    if (row.some((c) => String(c).trim() !== '')) { rows.push(row.map((c) => String(c))); lines.push(rowSeq); }
  }
  Object.defineProperty(rows, 'lines', { value: lines });
  return rows;
}
