// QR 생성기(web/src/qr.js) — 행렬을 거꾸로 읽어(마스크 해제 → 지그재그 → 블록 풀기) RS 검사·내용이 맞는지 본다.
// 독립 디코더(jsQR)로는 개발 중에 버전 1~10 × 마스크 8종 72건을 따로 확인했다(의존성으로 두지는 않음).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeQr, functionMap, MASKS, formatBits, rsDivisor, rsRemainder, gfMul, _internal } from '../../web/src/qr.js';

function readBack(q) {
  const { modules: m, size, version: v, mask } = q;
  const fn = functionMap(v);
  const bits = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j; const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fn[y][x]) bits.push(m[y][x] !== MASKS[mask](x, y) ? 1 : 0);
    }
  }
  const [ecLen, ...groups] = _internal.EC_M[v];
  const lens = groups.flatMap(([n, k]) => Array(n).fill(k));
  const total = lens.reduce((a, b) => a + b, 0) + ecLen * lens.length;
  const cw = [];
  for (let i = 0; i < total; i++) cw.push(bits.slice(i * 8, i * 8 + 8).reduce((a, b) => (a << 1) | b, 0));
  const blocks = lens.map((len) => ({ d: [], ec: [], len }));
  let k = 0;
  for (let i = 0; i < Math.max(...lens); i++) for (const b of blocks) if (i < b.len) b.d.push(cw[k++]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) b.ec.push(cw[k++]);
  return { blocks, ecLen, data: blocks.flatMap((b) => b.d) };
}

test('GF(256) 곱 · RS 나눗수 — 알려진 값', () => {
  assert.equal(gfMul(2, 0x80), 0x1d); // x^8 = x^4+x^3+x^2+1
  assert.deepEqual(rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], rsDivisor(10)),
    [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]); // ISO 18004 부록 예('01234567', 1-M)
});

test('형식 비트 — BCH(15,5) 표준 값', () => {
  assert.equal(formatBits(0), 0b101010000010010); // M, 마스크 0
  assert.equal(formatBits(5), 0b100000011001110);
  assert.equal(formatBits(7), 0b100101010100000);
});

for (const text of ['A', 'otpauth://totp/The%20DVC%20Next:kr.admin?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=The%20DVC%20Next', '한글 계정 ' + 'z'.repeat(180)]) {
  test(`되읽기 — ${text.slice(0, 20)}…`, () => {
    for (let mask = 0; mask < 8; mask++) {
      const q = makeQr(text, { mask });
      assert.equal(q.size, q.version * 4 + 17);
      const { blocks, ecLen, data } = readBack(q);
      for (const b of blocks) assert.deepEqual(rsRemainder(b.d, rsDivisor(ecLen)), b.ec);
      assert.equal(data[0] >> 4, 4); // 바이트 모드
      const bytes = new TextEncoder().encode(text);
      const cc = q.version < 10 ? 8 : 16;
      const bitStr = data.map((x) => x.toString(2).padStart(8, '0')).join('');
      assert.equal(parseInt(bitStr.slice(4, 4 + cc), 2), bytes.length);
      const out = [];
      for (let i = 0; i < bytes.length; i++) out.push(parseInt(bitStr.slice(4 + cc + i * 8, 12 + cc + i * 8), 2));
      assert.equal(new TextDecoder().decode(new Uint8Array(out)), text);
    }
  });
}

test('너무 길면 null(버전 10-M 상한 213바이트)', () => {
  assert.equal(makeQr('a'.repeat(213)).version, 10);
  assert.equal(makeQr('a'.repeat(214)), null);
});
