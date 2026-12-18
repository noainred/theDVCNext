// QR 코드 생성기 — 바이트 모드 · 오류 정정 M · 버전 1~10(최대 213바이트). 의존성 없음, 브라우저 안에서만 돈다(OTP 비밀을 밖으로 보내지 않는다).
// ISO/IEC 18004 절차: 데이터 비트열 → 블록별 Reed–Solomon(GF(256), 0x11D) → 교차 배치 → 기능 패턴 → 지그재그 배치 → 마스크 8종 중 벌점 최소.
// 좌표는 (x = 열, y = 행), 행렬은 m[y][x] (true = 검은 칸).

// 버전별 [블록당 EC 코드워드 수, [블록 수, 블록당 데이터 코드워드 수], ...] — 오류 정정 M.
const EC_M = [null,
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
  [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]],
];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const FORMAT_M = 0; // 오류 정정 레벨 M 의 형식 비트(00)

const dataCodewords = (v) => EC_M[v].slice(1).reduce((a, [n, k]) => a + n * k, 0);
const ccBits = (v) => (v < 10 ? 8 : 16);

export function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
}
export function rsDivisor(degree) {
  const d = new Array(degree).fill(0); d[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) { d[j] = gfMul(d[j], root); if (j + 1 < degree) d[j] ^= d[j + 1]; }
    root = gfMul(root, 2);
  }
  return d;
}
export function rsRemainder(data, divisor) {
  const r = new Array(divisor.length).fill(0);
  for (const b of data) {
    const f = b ^ r.shift(); r.push(0);
    for (let i = 0; i < r.length; i++) r[i] ^= gfMul(divisor[i], f);
  }
  return r;
}

/** UTF-8 바이트 → 가장 작은 버전. 너무 길면 null. */
export function pickVersion(len) {
  for (let v = 1; v <= 10; v++) if (4 + ccBits(v) + 8 * len <= dataCodewords(v) * 8) return v;
  return null;
}

function encodeData(bytes, v) {
  const bits = [];
  const put = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4); put(bytes.length, ccBits(v));
  for (const b of bytes) put(b, 8);
  const cap = dataCodewords(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let p = 0xec; out.length < cap / 8; p ^= 0xec ^ 0x11) out.push(p);
  return out;
}

/** 데이터 코드워드 → 블록 나눔 + EC + 교차 배치한 최종 코드워드. */
export function interleave(data, v) {
  const [ecLen, ...groups] = EC_M[v];
  const div = rsDivisor(ecLen);
  const blocks = []; let k = 0;
  for (const [n, len] of groups) for (let i = 0; i < n; i++) { const d = data.slice(k, k + len); k += len; blocks.push({ d, ec: rsRemainder(d, div) }); }
  const out = [];
  const maxD = Math.max(...blocks.map((b) => b.d.length));
  for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ec[i]);
  return out;
}

export const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

export function formatBits(mask) {
  const data = (FORMAT_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function build(v, codewords, mask) {
  const size = v * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx; const y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  }
  const al = ALIGN[v];
  for (let i = 0; i < al.length; i++) for (let j = 0; j < al.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const fb = formatBits(mask);
  const bit = (x, i) => ((x >>> i) & 1) !== 0;
  for (let i = 0; i <= 5; i++) set(8, i, bit(fb, i));
  set(8, 7, bit(fb, 6)); set(8, 8, bit(fb, 7)); set(7, 8, bit(fb, 8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(fb, i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(fb, i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(fb, i));
  set(8, size - 8, true); // 늘 검은 칸
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vb = (v << 12) | rem;
    for (let i = 0; i < 18; i++) { const a = size - 11 + (i % 3); const b = Math.floor(i / 3); set(a, b, bit(vb, i)); set(b, a, bit(vb, i)); }
  }
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (fn[y][x] || k >= codewords.length * 8) continue;
        m[y][x] = bit(codewords[k >>> 3], 7 - (k & 7));
        k += 1;
      }
    }
  }
  const mf = MASKS[mask];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && mf(x, y)) m[y][x] = !m[y][x];
  return { m, fn };
}

/** 스캔 품질 벌점(ISO 규칙 1~4). 어느 마스크든 올바른 QR 이고, 벌점은 읽기 쉬운 것을 고르는 데만 쓴다. */
export function penalty(m) {
  const n = m.length; let p = 0;
  const lines = [];
  for (let i = 0; i < n; i++) { lines.push(m[i]); lines.push(m.map((r) => r[i])); }
  const F1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]; const F2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= n; i++) {
      if (i < n && line[i] === line[i - 1]) run += 1;
      else { if (run >= 5) p += run - 2; run = 1; }
    }
    for (let i = 0; i + 11 <= n; i++) {
      if (F1.every((b, j) => !!line[i + j] === !!b) || F2.every((b, j) => !!line[i + j] === !!b)) p += 40;
    }
  }
  for (let y = 0; y < n - 1; y++) for (let x = 0; x < n - 1; x++) {
    const c = m[y][x];
    if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3;
  }
  const dark = m.reduce((a, r) => a + r.filter(Boolean).length, 0);
  p += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  return p;
}

/** 문자열 → { size, version, mask, modules(boolean[][]) }. 213바이트를 넘으면 null. */
export function makeQr(text, { mask: forced } = {}) {
  const bytes = [...new TextEncoder().encode(String(text))];
  const v = pickVersion(bytes.length);
  if (!v) return null;
  const cw = interleave(encodeData(bytes, v), v);
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    if (forced !== undefined && mask !== forced) continue;
    const { m } = build(v, cw, mask);
    const score = penalty(m);
    if (!best || score < best.score) best = { score, m, mask };
  }
  return { size: best.m.length, version: v, mask: best.mask, modules: best.m };
}

/** 검사용 — 같은 버전·마스크로 만든 기능 칸 표(데이터 칸을 거꾸로 읽을 때 쓴다). */
export function functionMap(v) { return build(v, new Array(dataCodewords(v) + EC_M[v][0] * EC_M[v].slice(1).reduce((a, [n]) => a + n, 0)).fill(0), 0).fn; }
export const _internal = { EC_M, dataCodewords };
