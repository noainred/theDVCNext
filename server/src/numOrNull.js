// '못 읽은 값' 은 0 이 아니다 — Number('') === 0 · Number(null) === 0 함정을 막는다.
// 유한한 수이거나 숫자 문자열이면 수, 그 밖(빈 문자열·null·undefined·NaN·불리언·객체)은 null.
export function numOrNull(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && v.length <= 32) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 0~100(%) 범위의 수 또는 null. 범위 밖은 null(잘못 읽은 값으로 본다). */
export function pctOrNull(v) {
  const n = numOrNull(v);
  return n === null || n < 0 || n > 100 ? null : n;
}
