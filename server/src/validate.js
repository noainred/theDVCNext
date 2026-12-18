// 입력 검증 도우미 — 알 수 없는 필드는 버리고, 문자열은 다듬어 길이를 자른다.

export class HttpError extends Error {
  constructor(status, error, message) {
    super(message || error);
    this.status = status;
    this.error = error;
  }
}

export const bad = (message) => new HttpError(400, 'bad_request', message);
export const notFound = (what = 'not_found') => new HttpError(404, 'not_found', what);
export const forbidden = (reason) => new HttpError(403, 'forbidden', reason);
export const conflict = (message) => new HttpError(409, 'conflict', message);

/** 선택 문자열: undefined 면 undefined, 아니면 trim + 길이 검사. */
export function optStr(v, max, field) {
  if (v === undefined) return undefined;
  if (v === null) return '';
  if (typeof v !== 'string' && typeof v !== 'number') throw bad(`${field} 는 문자열이어야 합니다.`);
  const s = String(v).trim();
  if (s.length > max) throw bad(`${field} 는 ${max}자 이하여야 합니다.`);
  return s;
}

export function reqStr(v, max, field) {
  const s = optStr(v, max, field);
  if (!s) throw bad(`${field} 를 입력하세요.`);
  return s;
}

export function oneOf(v, allowed, field, dflt) {
  if (v === undefined || v === null || v === '') {
    if (dflt !== undefined) return dflt;
    throw bad(`${field} 를 입력하세요.`);
  }
  if (!allowed.includes(v)) throw bad(`${field} 는 ${allowed.join(', ')} 중 하나여야 합니다.`);
  return v;
}

export function intId(v, field = 'id') {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) throw bad(`${field} 가 올바르지 않습니다.`);
  return n;
}

/** SQLite UNIQUE 위반을 409 로 바꾼다. */
export function mapUnique(e, message) {
  if (e && /UNIQUE constraint failed/.test(String(e.message))) throw conflict(message);
  throw e;
}

/** async 핸들러 오류를 오류 미들웨어로 넘긴다. */
export const wrap = (fn) => (req, res, next) => {
  try {
    const r = fn(req, res, next);
    if (r && typeof r.catch === 'function') r.catch(next);
  } catch (e) { next(e); }
};
