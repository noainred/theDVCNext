import React, { useEffect, useRef, useState } from 'react';
import { get, fmtTime, actionLabel } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';

// 장비 활동 타임라인 — 이벤트·구성 변경·조치 기록·사람의 변경을 시각순으로. 날짜별로 묶는다.
const TYPES = [['event', '이벤트'], ['config', '구성 변경'], ['note', '조치 기록'], ['change', '변경 작업']];
const DAYS = [[7, '7일'], [30, '30일'], [90, '90일']];
const DOT = { event: 'tl-ev', config: 'tl-cfg', note: 'tl-note', change: 'tl-chg' };

function dur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}시간 ${m % 60}분` : `${Math.floor(h / 24)}일 ${h % 24}시간`;
}
const dayKey = (ts) => new Date(ts).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
const hm = (ts) => new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function DeviceTimeline({ corpId, deviceId, reloadKey }) {
  const [days, setDays] = useState(30);
  const [types, setTypes] = useState(TYPES.map(([k]) => k));
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setError(null);
    get(`/api/corps/${corpId}/devices/${deviceId}/timeline?days=${days}&types=${types.join(',')}`)
      .then((r) => { if (my === seq.current) setData(r); }, (e) => { if (my === seq.current) setError(e); });
  }, [corpId, deviceId, days, types, reloadKey]);
  const toggle = (k) => setTypes((cur) => (cur.includes(k) ? (cur.length > 1 ? cur.filter((x) => x !== k) : cur) : [...cur, k]));

  const groups = [];
  for (const it of data?.items || []) {
    const k = dayKey(it.ts);
    if (!groups.length || groups[groups.length - 1].k !== k) groups.push({ k, items: [] });
    groups[groups.length - 1].items.push(it);
  }
  return (
    <Card
      title={`활동 타임라인${data ? ` ${data.items.length}건` : ''}`}
      actions={(
        <>
          <div className="seg" role="group" aria-label="종류">
            {TYPES.map(([k, t]) => <button key={k} className={types.includes(k) ? 'on' : ''} aria-pressed={types.includes(k)} onClick={() => toggle(k)}>{t}</button>)}
          </div>
          <div className="seg" role="group" aria-label="기간">
            {DAYS.map(([n, t]) => <button key={n} className={days === n ? 'on' : ''} aria-pressed={days === n} onClick={() => setDays(n)}>{t}</button>)}
          </div>
        </>
      )}
    >
      <ErrorBox error={error} />
      {!data && !error && <div className="muted">불러오는 중…</div>}
      {data && data.items.length === 0 && <div className="muted">지난 {data.days}일 동안 고른 종류의 기록이 없습니다.</div>}
      {groups.map((g) => (
        <div key={g.k} className="tl-day">
          <h4 className="subh">{g.k}</h4>
          <ol className="tl">
            {g.items.map((it, i) => (
              <li key={`${it.ts}-${it.type}-${i}`} className={`tl-item ${DOT[it.type]}${it.phase ? ` tl-${it.phase}` : ''}`}>
                <time title={fmtTime(it.ts)}>{hm(it.ts)}</time>
                <div className="tl-body">
                  <div className="tl-title">
                    <b>{it.type === 'change' ? actionLabel(it.action) : it.title}</b>
                    {it.durationMs != null && <span className="muted"> · {dur(it.durationMs)} 만에</span>}
                    {it.muted && <span className="badge" style={{ marginLeft: 6 }}>무음</span>}
                    {it.incidentId && <> · <a href={`#/corps/${corpId}/incidents/${it.incidentId}`}>사건 #{it.incidentId}</a></>}
                    {it.user && <span className="muted"> · {it.user}</span>}
                  </div>
                  {it.detail && <div className="tl-detail">{it.detail}</div>}
                </div>
              </li>
            ))}
          </ol>
        </div>
      ))}
      {data?.truncated && <p className="muted">최근 {data.items.length}건만 보입니다. 기간을 줄이거나 종류를 골라 보세요.</p>}
      <p className="muted" style={{ marginBottom: 0 }}>변경 작업은 이 법인의 감사 기록 중 이 장비 이름으로 남은 것입니다. 이름을 바꾸기 전 기록과 다른 법인에 있던 때의 기록은 보이지 않습니다.</p>
    </Card>
  );
}
