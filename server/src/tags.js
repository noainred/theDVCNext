// 장비 태그 — 'key:value' 또는 'key'. 소문자로 맞추고 정렬·중복 제거해 devices.tags 에 공백으로 이어 저장한다.
//
// 필터 문법(쉼표·공백으로 여러 개, 모두 만족 — AND)
//   env:prod     정확히 그 태그
//   env:*        키가 env 인 태그가 하나라도 있음
//   -env:dev     그 태그가 없음(제외) · -env:* 도 된다
export const MAX_TAGS = 20;
export const MAX_TAG_LEN = 64;
const TAG_RE = /^[a-z0-9][a-z0-9_.\-/]*(?::[a-z0-9_.\-/]+)?$/;
const SPLIT = /[\s,;]+/;

/** 입력(배열 또는 문자열) → 정규화된 태그 배열. 형식 오류는 { error }. */
export function normalizeTags(input) {
  if (input === undefined || input === null || input === '') return { tags: [] };
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.slice(0, 4000).split(SPLIT) : null;
  if (!raw) return { error: 'tags 는 배열이나 문자열이어야 합니다.' };
  const out = new Set();
  for (const x of raw) {
    if (typeof x !== 'string') return { error: '태그는 문자열이어야 합니다.' };
    const t = x.trim().toLowerCase();
    if (!t) continue;
    if (t.length > MAX_TAG_LEN || !TAG_RE.test(t)) {
      return { error: `태그 '${t.slice(0, MAX_TAG_LEN)}' 형식이 올바르지 않습니다 — 영문 소문자·숫자·_ . - / 와 key:value 형식만 씁니다.` };
    }
    out.add(t);
  }
  if (out.size > MAX_TAGS) return { error: `태그는 장비당 ${MAX_TAGS}개까지입니다.` };
  return { tags: [...out].sort() };
}

export const tagsToCol = (tags) => tags.join(' ');
export const colToTags = (col) => (col ? col.split(' ') : []);
export const tagKey = (t) => { const i = t.indexOf(':'); return i < 0 ? t : t.slice(0, i); };

/** 필터 문자열 → 조건 목록. 형식 오류는 { error }. */
export function parseTagFilter(q) {
  if (q === undefined || q === null || q === '') return { terms: [] };
  if (typeof q !== 'string') return { error: 'tags 필터는 문자열입니다.' };
  const terms = [];
  for (const w of q.slice(0, 2000).split(SPLIT)) {
    if (!w) continue;
    const neg = w.startsWith('-');
    const body = (neg ? w.slice(1) : w).toLowerCase();
    if (body.endsWith(':*')) {
      const key = body.slice(0, -2);
      if (!TAG_RE.test(key) || key.includes(':')) return { error: `필터 '${w.slice(0, 70)}' 형식이 올바르지 않습니다.` };
      terms.push({ neg, key });
    } else {
      if (!TAG_RE.test(body) || body.length > MAX_TAG_LEN) return { error: `필터 '${w.slice(0, 70)}' 형식이 올바르지 않습니다.` };
      terms.push({ neg, tag: body });
    }
    if (terms.length > 20) return { error: '필터 조건은 20개까지입니다.' };
  }
  return { terms };
}

/** 태그 배열이 조건을 모두 만족하는가. */
export function matchTags(tags, terms) {
  for (const t of terms) {
    const has = t.tag !== undefined ? tags.includes(t.tag) : tags.some((x) => tagKey(x) === t.key);
    if (has === t.neg) return false;
  }
  return true;
}
