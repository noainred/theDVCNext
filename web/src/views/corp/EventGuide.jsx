import React, { useCallback, useEffect, useState } from 'react';
import { get, post, fmtTime, label, eventValueText } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';
import { Crumbs } from '../../components/nav.jsx';
import { ago } from '../../components/health.jsx';

const dur = (from, to) => {
  const m = Math.max(0, Math.round(((to || Date.now()) - from) / 60000));
  return m < 60 ? `${m}분` : m < 1440 ? `${Math.round(m / 6) / 10}시간` : `${Math.round(m / 144) / 10}일`;
};

/** 장애 대응 가이드 — 이벤트 하나에 대해 상황 사실 · 운영 가이드 · 기본 점검 순서 · 조치 기록을 한 화면에. */
export default function EventGuide({ corpId, eventId }) {
  const [d, setD] = useState(null);
  const [corp, setCorp] = useState(null);
  const [error, setError] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get(`/api/corps/${corpId}/events/${eventId}/guide`).then(setD, setError), [corpId, eventId]);
  useEffect(() => { load(); get(`/api/corps/${corpId}`).then(setCorp, () => {}); }, [load, corpId]);
  if (!d) return <ErrorBox error={error} />;
  const e = d.event;
  const save = async () => {
    setBusy(true); setError(null);
    try { await post(`/api/corps/${corpId}/events/${eventId}/notes`, { text }); setText(''); await load(); } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <>
      <Crumbs items={[{ text: '법인', href: '#/corps' }, { text: corp ? `${corp.code} · ${corp.name}` : e.corpCode, href: `#/corps/${corpId}` }, { text: e.deviceName, href: `#/corps/${corpId}/devices/${e.deviceId}` }, { text: `이벤트 #${e.id} 대응 가이드` }]} />
      <div className="head">
        <div>
          <h2><span className={`badge ${e.kind === 'down' ? 'bad' : 'warn'}`}>{e.kindLabel}</span> {e.deviceName}</h2>
          <p className="sub muted">
            {label(e.deviceType)} · 발생 {fmtTime(e.startedAt)} ({ago(e.startedAt)}) · {e.open ? <b>{dur(e.startedAt)}째 진행 중</b> : `복구 ${fmtTime(e.endedAt)} (${dur(e.startedAt, e.endedAt)})`}
            {e.value != null && ` · 값 ${eventValueText(e)}`}
            {e.detail && ` · ${e.detail}`}
          </p>
        </div>
      </div>
      <ErrorBox error={error} />
      <Card title="지금 상황">
        <ul className="facts">
          {d.facts.map((f, i) => <li key={i} className={f.tone === 'warn' ? 'warn-fact' : ''}>{f.href ? <a href={f.href}>{f.text}</a> : f.text}</li>)}
        </ul>
        {d.busyVms && (
          <div className="busy-vms">
            <h4 className="sub-h">이 호스트에서 가장 많이 쓰는 VM <span className="muted small">— 마지막 사용률 표본(이벤트 때 값이 아님)</span></h4>
            {d.busyVms.length ? (
              <ol>
                {d.busyVms.map((v) => (
                  <li key={`${v.vcenterId}|${v.key}`}>
                    <a href={`#/compute/vm?vc=${v.vcenterId}&key=${encodeURIComponent(v.key)}`}>{v.name}</a> <b>{v.pct}%</b> <span className="muted small">약 {v.used} {v.unit} · {ago(v.at)}</span>
                  </li>
                ))}
              </ol>
            ) : <p className="muted small" style={{ margin: 0 }}>이 호스트의 켜진 VM 에 사용률 표본이 없습니다 — 엣지 0.10.0 이상이 VM 목록과 함께 보냅니다.</p>}
            <p className="muted small" style={{ margin: '4px 0 0' }}>호스트에서 쓰는 양(사용률 × vCPU, 메모리는 × 설정 메모리) 큰 순. <a href={`#/compute/virtual`}>가상화</a>에서 ‘VM 색: CPU·메모리’ 로 호스트 전체를 볼 수 있습니다.</p>
          </div>
        )}
        {d.hwLogs && (
          <div className="busy-vms">
            <h4 className="sub-h">BMC 하드웨어 기록 <span className="muted small">— 이벤트 로그의 경고·위험, 새것부터(마지막 수집 {fmtTime(d.hwLogs.observedAt)})</span></h4>
            {d.hwLogs.logs.length ? (
              <ul className="srv-events">
                {d.hwLogs.logs.map((l, i) => {
                  const near = l.at !== null && l.at >= e.startedAt - 86400000 && l.at <= (e.endedAt || Date.now());
                  return (
                    <li key={`${l.at}|${i}`}>
                      <span className={`badge ${l.severity === 'critical' ? 'bad' : 'warn'}`}>{l.severity === 'critical' ? '위험' : '경고'}</span>
                      <span>{l.isNew && <span className="badge bad" title="처음 본 지 24시간 안의 위험 기록" style={{ marginRight: 6 }}>새 기록</span>}{near ? <b>{l.message || '(내용 없음)'}</b> : l.message || <span className="muted">(내용 없음)</span>}</span>
                      <span className="muted small">{l.at !== null ? fmtTime(l.at) : '시각 모름'}{near ? ' · 이벤트 무렵' : ''}{l.msgId ? ` · ${l.msgId}` : ''}{l.source ? ` · ${l.source}` : ''}</span>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="muted small" style={{ margin: 0 }}>BMC 이벤트 로그에 경고·위험 기록이 없습니다.</p>}
            <p className="muted small" style={{ margin: '4px 0 0' }}>굵은 줄은 이벤트 하루 전부터 복구(진행 중이면 지금)까지의 기록입니다. <a href={`#/compute/server?id=${e.deviceId}`}>물리 서버 화면</a>에서 부품 상태와 함께 볼 수 있습니다.</p>
          </div>
        )}
      </Card>
      {d.runbooks.map((r) => (
        <Card key={`rb${r.id}`} title={`${r.corpId ? `${r.corpCode} 법인 가이드` : '전사 가이드'} — ${r.title}`}>
          <ol className="steps">{r.steps.map((x, i) => <li key={i}>{x}</li>)}</ol>
          <div className="muted small">작성 {r.updatedBy} · {fmtTime(r.updatedAt)}</div>
        </Card>
      ))}
      {d.builtin.map((g) => (
        <Card key={g.title} title={`기본 점검 순서 — ${g.title}`}>
          <ol className="steps">{g.steps.map((x, i) => <li key={i}>{x}</li>)}</ol>
          <div className="muted small">일반적인 첫 확인 순서입니다. 사내 절차가 있으면 정책 › 대응 가이드(전사) 또는 법인 › 운영(법인)에 등록하면 이 위에 함께 보입니다.</div>
        </Card>
      ))}
      <Card title={`조치 기록 ${d.notes.length}건`}>
        {d.notes.length === 0 && <div className="muted">아직 기록이 없습니다.</div>}
        <ul className="notes">{d.notes.map((n) => <li key={n.id}><div>{n.text}</div><div className="muted small">{n.by} · {fmtTime(n.at)}</div></li>)}</ul>
        {d.canNote ? (
          <div className="subform">
            <textarea rows={3} maxLength={2000} value={text} onChange={(x) => setText(x.target.value)} placeholder="무엇을 확인했고 무엇이 원인이었는지, 어떻게 복구했는지 — 다음 같은 이벤트의 가이드에 보입니다." aria-label="조치 기록" />
            <div><button className="primary" disabled={busy || !text.trim()} onClick={save}>기록 남기기</button></div>
          </div>
        ) : <div className="muted small">조치 기록은 이 법인 관리자·운영자가 남깁니다.</div>}
      </Card>
      <Card title={`비슷한 과거 조치 ${d.similar.length}건`}>
        {d.similar.length === 0 ? <div className="muted">같은 종류 장비의 같은 이벤트에 남긴 기록이 없습니다.</div> : (
          <ul className="notes">{d.similar.map((n) => (
            <li key={n.id}>
              <div>{n.text}</div>
              <div className="muted small">{n.deviceId === e.deviceId ? '이 장비' : n.deviceName} · {n.by} · {fmtTime(n.at)}{n.eventId && n.deviceId ? <> · <a href={`#/corps/${n.corpId}/events/${n.eventId}`}>이벤트 #{n.eventId}</a></> : null}</div>
            </li>
          ))}</ul>
        )}
      </Card>
    </>
  );
}
