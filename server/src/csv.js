// CSV 읽기·쓰기 — RFC 4180(따옴표·이스케이프 "" · CRLF/LF). 한 글자씩 한 번만 훑는다(선형).

/** CSV 문자열 → 행 배열(각 행은 문자열 배열). 맨 앞 BOM 은 버린다. */
export function parseCsv(text) {
  const s = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error('닫히지 않은 따옴표가 있습니다.');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  // 완전히 빈 줄은 버린다.
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

// 스프레드시트 수식 주입 방지: = + - @ 탭 CR 로 시작하는 값은 앞에 ' 를 붙여 내보내고, 가져올 때 되돌린다.
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function unescapeFormula(s) {
  return s.length > 1 && s[0] === "'" && FORMULA_START.test(s.slice(1)) ? s.slice(1) : s;
}

export function toCsv(header, rows) {
  return `\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
