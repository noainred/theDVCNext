import React, { useEffect, useState } from 'react';
import { get } from '../api.js';

/** 태그 칩 — corpId 를 주면 누르면 그 태그로 거른 장비 목록으로 간다. */
export function TagChips({ tags, corpId }) {
  if (!tags?.length) return <span className="muted">—</span>;
  return (
    <span className="chips">
      {tags.map((t) => (corpId
        ? <a key={t} className="chip" href={`#/corps/${corpId}/devices?tags=${encodeURIComponent(t)}`}>{t}</a>
        : <span key={t} className="chip">{t}</span>))}
    </span>
  );
}

/** 태그 필터 입력 — 법인 태그 목록을 제안으로 붙인다. 문법: env:prod · role:* · -env:dev(제외), 공백으로 여러 개(모두 만족). */
export function TagFilter({ corpId, value, onChange, placeholder = '태그 필터 (env:prod role:* -env:dev)' }) {
  const [tags, setTags] = useState([]);
  const [text, setText] = useState(value);
  useEffect(() => { get(`/api/corps/${corpId}/tags`).then(setTags, () => setTags([])); }, [corpId]);
  useEffect(() => { setText(value); }, [value]);
  // 타이핑마다 조회하지 않고 멈춘 뒤 0.4초에 반영한다.
  useEffect(() => {
    if (text === value) return undefined;
    const h = setTimeout(() => onChange(text.trim()), 400);
    return () => clearTimeout(h);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  const id = `tags-${corpId}`;
  const keys = [...new Set(tags.map((t) => t.key))];
  return (
    <>
      <input className="tagfilter" list={id} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label="태그 필터" />
      <datalist id={id}>
        {tags.map((t) => <option key={t.tag} value={t.tag}>{`장비 ${t.count}대`}</option>)}
        {keys.map((k) => <option key={`${k}:*`} value={`${k}:*`}>키가 {k} 인 모든 태그</option>)}
      </datalist>
    </>
  );
}
