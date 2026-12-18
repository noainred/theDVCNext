import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';

// 운영 일정 — 앞으로 7·14·31일 동안 예정된 점검 시간·반복 점검·당번 교대·인증서 만료·용량 예측. 날짜별로 묶어 보인다(브라우저 시간대).
const TYPES = [['downtime', '점검 시간'], ['schedule', '반복 점검'], ['oncall', '당번'], ['cert', '인증서'], ['forecast', '용량 예측'], ['lifecycle', '보증·EOL']];
const DAYS = [[7, '7일'], [14, '14일'], [31, '31일']];
const dayKey = (ts) => new Date(ts).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
const hm = (ts) => new Date(ts).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export default function OpsCalendar({ corp }) {
  const [days, setDays] = useState(14);
  const [hide, setHide] = useState([]);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let live = true;
    get(`/api/corps/${corp.id}/calendar?days=${days}`).then((r) => { if (live) { setData(r); setError(null); } }, (e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [corp.id, days]);
  const items = (data?.items || []).filter((x) => !hide.includes(x.type));
  const groups = [];
  for (const it of items) {
    const k = dayKey(it.at);
    if (!groups.length || groups[groups.length - 1].k !== k) groups.push({ k, items: [] });
    groups[groups.length - 1].items.push(it);
  }
  const count = (t) => (data?.items || []).filter((x) => x.type === t).length;
  return (
    <Card
      title={`운영 일정${data ? ` — 앞으로 ${data.days}일 ${items.length}건` : ''}`}
      actions={(
        <>
          <div className="seg" role="group" aria-label="종류">
            {TYPES.map(([k, t]) => (
              <button key={k} className={hide.includes(k) ? '' : 'on'} aria-pressed={!hide.includes(k)} onClick={() => setHide(hide.includes(k) ? hide.filter((x) => x !== k) : [...hide, k])}>
                {t}{data ? ` ${count(k)}` : ''}
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="기간">
            {DAYS.map(([n, t]) => <button key={n} className={days === n ? 'on' : ''} aria-pressed={days === n} onClick={() => setDays(n)}>{t}</button>)}
          </div>
        </>
      )}
    >
      <ErrorBox error={error} />
      {!data && !error && <div className="muted">불러오는 중…</div>}
      {data && items.length === 0 && <div className="muted">예정된 일이 없습니다.</div>}
      <div className="cal">
        {groups.map((g) => (
          <div key={g.k} className="tl-day">
            <h4 className="subh">{g.k}</h4>
            <ol className="tl">
              {g.items.map((it, i) => (
                <li key={`${it.at}-${it.type}-${i}`} className={`tl-item cal-${it.type}`}>
                  <time title={it.dateOnly ? it.detail : fmtTime(it.at)}>{it.ongoing ? '진행 중' : it.dateOnly ? '종일' : hm(it.at)}</time>
                  <div className="tl-body">
                    <div className="tl-title">
                      {it.deviceId && it.type !== 'downtime' && it.type !== 'schedule'
                        ? <b><a href={`#/corps/${corp.id}/devices/${it.deviceId}`}>{it.title}</a></b> : <b>{it.title}</b>}
                      {it.endsAt && <span className="muted"> · {hm(it.endsAt)} 까지{new Date(it.endsAt).toDateString() !== new Date(it.at).toDateString() ? `(${dayKey(it.endsAt)})` : ''}</span>}
                    </div>
                    {it.detail && !it.dateOnly && <div className="tl-detail">{it.detail}</div>}
                  </div>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
      {data?.lifecycle && (data.lifecycle.warrantyExpired + data.lifecycle.eolPassed + data.lifecycle.warrantySoon + data.lifecycle.eolSoon) > 0 && (
        <p className="note">
          수명 주기 — 보증 만료 지남 <b>{data.lifecycle.warrantyExpired}</b>대 · 90일 안 {data.lifecycle.warrantySoon}대 · EOL 지남 <b>{data.lifecycle.eolPassed}</b>대 · 180일 안 {data.lifecycle.eolSoon}대
          {data.lifecycle.warrantyUnknown > 0 && <span className="muted"> · 보증일 모름 {data.lifecycle.warrantyUnknown}대</span>}
        </p>
      )}
      {data?.truncated && <p className="muted">앞쪽 {data.items.length}건만 보입니다. 기간을 줄여 보세요.</p>}
      <p className="muted" style={{ marginBottom: 0 }}>시각은 이 브라우저의 시간대로 보입니다. 용량 예측은 지난 30일 추세를 직선으로 이은 추정입니다.</p>
    </Card>
  );
}
