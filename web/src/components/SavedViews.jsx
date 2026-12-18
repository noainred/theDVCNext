import React, { useState } from 'react';
import { post, del } from '../api.js';

/** 지금 화면의 이름 — 경로 표시(없으면 제목) + 열린 탭 + 필터(태그·질문). */
const pageTitle = (hash) => {
  const crumbs = [...document.querySelectorAll('main .crumbs a, main .crumbs span')].map((x) => x.textContent.trim()).filter((x) => x && x !== '›');
  const h2 = document.querySelector('main h2')?.textContent.trim();
  const parts = [crumbs.length > 1 ? crumbs.slice(1).join(' › ') : h2 || '저장한 화면'];
  const tab = document.querySelector('main .tabs button.on')?.textContent.trim();
  if (tab && !parts[0].includes(tab)) parts.push(tab);
  const q = new URLSearchParams(hash.split('?')[1] || '');
  if (q.get('tags')) parts.push(q.get('tags'));
  if (q.get('q')) parts.push(`‘${q.get('q')}’`);
  return parts.join(' · ').slice(0, 60);
};

/** 머리글 ★ — 지금 화면(경로·필터 포함)을 저장하거나 저장을 지운다. */
export function StarButton({ hash, views, onChange }) {
  const [busy, setBusy] = useState(false);
  const saved = views.find((v) => v.hash === hash);
  const click = async () => {
    setBusy(true);
    try {
      if (saved) await del(`/api/views/${saved.id}`);
      else await post('/api/views', { name: pageTitle(hash), hash });
      await onChange();
    } catch (e) { window.console.warn('[views]', e.message); } finally { setBusy(false); }
  };
  return (
    <button type="button" className={`star ${saved ? 'on' : ''}`} onClick={click} disabled={busy}
      title={saved ? `저장한 보기 ‘${saved.name}’ — 누르면 지웁니다` : '이 화면을 저장한 보기에 넣기(필터 포함)'} aria-pressed={!!saved}>
      {saved ? '★' : '☆'}
    </button>
  );
}

/** 홈 위쪽 — 저장한 보기 바로 열기. */
export function SavedViewStrip({ views, onChange }) {
  if (!views.length) return <p className="muted small saved-hint">머리글의 ☆ 로 자주 보는 화면(필터 포함)을 저장하면 여기서 바로 엽니다.</p>;
  const remove = async (v) => { try { await del(`/api/views/${v.id}`); await onChange(); } catch { /* 다음 새로고침에 맞춰진다 */ } };
  return (
    <div className="chips saved-views" aria-label="저장한 보기">
      <span className="muted small">저장한 보기</span>
      {views.map((v) => (
        <span key={v.id} className="chip saved">
          <a href={v.hash}>{v.name}</a>
          <button type="button" className="linkish" title="지우기" aria-label={`${v.name} 지우기`} onClick={() => remove(v)}>×</button>
        </span>
      ))}
    </div>
  );
}
