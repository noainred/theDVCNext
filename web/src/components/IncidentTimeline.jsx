import React, { useState } from 'react';
import { post, del, fmtTime } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';

// 사건 타임라인 — 사건 열림·복구 · 이벤트 발생·확인·복구 · 조치 기록 · 사건 메모 · 담당자 지정을 시각순으로(오래된 것 위).
// 사건 메모는 이 법인 관리자·운영자가 남기고, 쓴 사람이나 법인 관리자가 지운다. 지운 사실은 타임라인에 남는다.
const PEOPLE = new Set(['incident', 'note', 'enote', 'action']);
const DOT = { incident: 'tl-ev tl-inc', event: 'tl-ev', note: 'tl-inote', enote: 'tl-note', action: 'tl-chg' };

function dur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}시간 ${m % 60}분` : `${Math.floor(h / 24)}일 ${h % 24}시간`;
}
const dayKey = (ts) => new Date(ts).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
const hm = (ts) => new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export default function IncidentTimeline({ corpId, incidentId, timeline, canNote, onChange }) {
  const [only, setOnly] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corpId}/incidents/${incidentId}/notes`;
  const save = async () => {
    setBusy(true); setError(null);
    try { await post(base, { text }); setText(''); await onChange(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const remove = async (it) => {
    if (!window.confirm('이 메모를 지울까요? 지운 사실은 타임라인에 남습니다.')) return;
    setError(null);
    try { await del(`${base}/${it.noteId}`); await onChange(); } catch (e) { setError(e); }
  };

  const items = only ? timeline.items.filter((x) => PEOPLE.has(x.type)) : timeline.items;
  const groups = [];
  for (const it of items) {
    const k = dayKey(it.ts);
    if (!groups.length || groups[groups.length - 1].k !== k) groups.push({ k, items: [] });
    groups[groups.length - 1].items.push(it);
  }
  const notes = timeline.items.filter((x) => x.type === 'note').length;
  return (
    <Card
      title={`타임라인 ${timeline.items.length}건${notes ? ` · 메모 ${notes}` : ''}`}
      actions={(
        <div className="seg" role="group" aria-label="보기">
          <button className={only ? '' : 'on'} aria-pressed={!only} onClick={() => setOnly(false)}>모두</button>
          <button className={only ? 'on' : ''} aria-pressed={only} onClick={() => setOnly(true)}>메모·조치만</button>
        </div>
      )}
    >
      <ErrorBox error={error} />
      {canNote ? (
        <div className="subform" style={{ marginBottom: 12 }}>
          <textarea rows={2} maxLength={2000} value={text} onChange={(x) => setText(x.target.value)} aria-label="사건 메모"
            placeholder="지금 무엇을 확인했고 다음에 무엇을 할지 — 함께 대응하는 사람과 회고 초안에 보입니다."
          />
          <div><button className="primary" disabled={busy || !text.trim()} onClick={save}>메모 남기기</button></div>
        </div>
      ) : <p className="muted small" style={{ marginTop: 0 }}>사건 메모는 이 법인 관리자·운영자가 남깁니다.</p>}
      {items.length === 0 && <div className="muted">아직 메모·조치 기록이 없습니다.</div>}
      {groups.map((g) => (
        <div key={g.k} className="tl-day">
          <h4 className="subh">{g.k}</h4>
          <ol className="tl">
            {g.items.map((it, i) => (
              <li key={`${it.ts}-${it.type}-${it.noteId ?? it.eventId ?? i}-${i}`} className={`tl-item ${DOT[it.type]}${it.phase ? ` tl-${it.phase}` : ''}`}>
                <time title={fmtTime(it.ts)}>{hm(it.ts)}</time>
                <div className="tl-body">
                  <div className="tl-title">
                    <b>{it.title}</b>
                    {it.durationMs != null && <span className="muted"> · {dur(it.durationMs)} 만에</span>}
                    {it.muted && <span className="badge" style={{ marginLeft: 6 }}>무음</span>}
                    {it.suppressed && <span className="badge" style={{ marginLeft: 6 }}>상위 장애로 억제</span>}
                    {it.eventId && it.type !== 'note' && <> · <a href={`#/corps/${corpId}/events/${it.eventId}`} style={{ whiteSpace: 'nowrap' }}>가이드</a></>}
                    {it.user && <span className="muted"> · {it.user}</span>}
                    {it.canDelete && <> · <button type="button" className="linkish" onClick={() => remove(it)}>지우기</button></>}
                  </div>
                  {it.detail && <div className="tl-detail">{it.detail}</div>}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {timeline.omitted > 0 && !only && <p className="muted">이벤트 기록이 많아 앞쪽만 보입니다(생략 {timeline.omitted}건). 전체 이벤트는 아래 이벤트 순서 표에 있습니다.</p>}
    </Card>
  );
}
