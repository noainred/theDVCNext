import React, { useState } from 'react';
import { get } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';

/** 사건 회고 초안 — 서버가 사건 데이터로 채운 마크다운. 복사·.md 내려받기(브라우저 안에서 만들고 외부로 보내지 않는다). */
export default function Postmortem({ corpId, incidentId }) {
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(null);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul';
  const make = async () => {
    setBusy(true); setError(null);
    try { setD(await get(`/api/corps/${corpId}/incidents/${incidentId}/postmortem?tz=${encodeURIComponent(tz)}`)); } catch (e) { setError(e); }
    setBusy(false);
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(d.markdown); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch (e) { setError(new Error('클립보드에 쓰지 못했습니다. 글을 직접 골라 복사하세요.')); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([d.markdown], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = d.filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <Card
      title="회고 초안"
      actions={d ? (
        <>
          <button onClick={copy}>{copied ? '복사됨' : '복사'}</button>
          <button onClick={download}>.md 내려받기</button>
          <button onClick={make} disabled={busy}>다시 만들기</button>
          <button onClick={() => setD(null)}>닫기</button>
        </>
      ) : <button onClick={make} disabled={busy}>{busy ? '만드는 중…' : '초안 만들기'}</button>}
    >
      <ErrorBox error={error} />
      {!d && <p className="muted" style={{ margin: 0 }}>개요·대응 지표(MTTA·MTTR)·원인 후보·직전 변경·시간순 기록·조치 기록을 채운 마크다운 초안을 만듭니다. 시각은 {tz} 기준입니다.</p>}
      {d && <textarea className="pm-text" readOnly value={d.markdown} aria-label="회고 초안 마크다운" />}
    </Card>
  );
}
