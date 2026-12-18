import React, { useCallback, useEffect, useState } from 'react';
import { get, fmtTime, actionLabel, ACTIONS } from '../api.js';
import Table from './Table.jsx';
import { ErrorBox } from './ui.jsx';

// 동작 분류 — 'device.create' 의 앞부분. 화면에 보이는 이름.
const GROUP = { auth: '로그인·계정', user: '사용자', corp: '법인', datacenter: '데이터센터', device: '장비', policy: '정책', agent: '엣지', event: '이벤트', incident: '사건',
  oncall: '당번', transfer: '이관', check: '서비스 점검', runbook: '대응 가이드', downtime: '점검 시간', notify: '알림', slo: 'SLO', settings: '설정', monitor: '모니터' };
const GROUPS = [...new Set(Object.keys(ACTIONS).map((a) => a.split('.')[0]))].sort((a, b) => (GROUP[a] || a).localeCompare(GROUP[b] || b));
/** 'YYYY-MM-DD'(브라우저 시간대의 그날 0시) → epoch ms. to 는 그다음 날 0시(그날 포함). */
const dayMs = (s, next = false) => { if (!s) return ''; const [y, m, d] = s.split('-').map(Number); return String(new Date(y, m - 1, d + (next ? 1 : 0)).getTime()); };
const EMPTY = { q: '', user: '', action: '', from: '', to: '' };

/**
 * 감사 로그 검색 — base: '/api/audit'(전 법인) 또는 '/api/corps/:id/audit'. 검색어·사용자·동작·기간으로 거르고,
 * 200건씩 '더 보기', 같은 조건으로 CSV 내보내기(최대 5만 건, 시각은 UTC).
 */
export default function AuditSearch({ base, showCorp = false }) {
  const [f, setF] = useState(EMPTY);
  const [applied, setApplied] = useState(EMPTY);
  const [rows, setRows] = useState([]);
  const [next, setNext] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const qs = (a, before) => {
    const p = new URLSearchParams();
    if (a.q.trim()) p.set('q', a.q.trim());
    if (a.user.trim()) p.set('user', a.user.trim());
    if (a.action) p.set('action', a.action);
    if (a.from) p.set('from', dayMs(a.from));
    if (a.to) p.set('to', dayMs(a.to, true));
    if (before) p.set('before', before);
    return p.toString();
  };
  const load = useCallback((a, before = null) => {
    setBusy(true); setError(null);
    get(`${base}?${qs(a, before)}`).then((r) => { setRows((prev) => (before ? [...prev, ...r.rows] : r.rows)); setNext(r.nextBefore); }, setError).finally(() => setBusy(false));
  }, [base]);
  useEffect(() => { load(EMPTY); }, [load]);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const apply = (e) => { e?.preventDefault(); setApplied(f); load(f); };
  const reset = () => { setF(EMPTY); setApplied(EMPTY); load(EMPTY); };
  const csv = `${base}/export.csv?${qs(applied)}`;
  return (
    <>
      <form className="filters audit-filters" onSubmit={apply}>
        <input value={f.q} onChange={set('q')} placeholder="검색어(대상·내용·사용자)" />
        <input value={f.user} onChange={set('user')} placeholder="사용자 이름" />
        <select value={f.action} onChange={set('action')} aria-label="동작">
          <option value="">모든 동작</option>
          {GROUPS.map((g) => (
            <optgroup key={g} label={GROUP[g] || g}>
              <option value={`${g}.`}>{GROUP[g] || g} 전체</option>
              {Object.keys(ACTIONS).filter((a) => a.startsWith(`${g}.`)).map((a) => <option key={a} value={a}>{actionLabel(a)}</option>)}
            </optgroup>
          ))}
        </select>
        <label className="small">부터 <input type="date" value={f.from} onChange={set('from')} /></label>
        <label className="small">까지 <input type="date" value={f.to} onChange={set('to')} /></label>
        <button className="primary" type="submit" disabled={busy}>검색</button>
        <button type="button" onClick={reset} disabled={busy}>초기화</button>
        <a className="btn" href={csv} download>CSV 내보내기</a>
      </form>
      <ErrorBox error={error} />
      <Table
        rows={rows}
        columns={[
          { key: 'ts', title: '시각', render: (r) => fmtTime(r.ts) },
          { key: 'username', title: '사용자' },
          ...(showCorp ? [{ key: 'corp_code', title: '법인', render: (r) => r.corp_code || '—' }] : []),
          { key: 'action', title: '동작', render: (r) => actionLabel(r.action) },
          { key: 'target', title: '대상' },
          { key: 'detail', title: '내용', render: (r) => <span className="muted" title={r.detail}>{r.detail.slice(0, 120) || '—'}</span> },
        ]}
      />
      <div className="actions" style={{ marginTop: 8 }}>
        <span className="muted small">{rows.length}건 표시{next ? '' : ' · 끝'}</span>
        {next && <button onClick={() => load(applied, next)} disabled={busy}>{busy ? '불러오는 중…' : '더 보기'}</button>}
      </div>
    </>
  );
}
