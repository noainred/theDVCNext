import React, { useCallback, useEffect, useState } from 'react';
import { get, post, del, fmtTime } from '../api.js';
import Table from './Table.jsx';
import { ErrorBox, Card } from './ui.jsx';
import { ago } from './health.jsx';

/** 내 로그인 세션 — 언제·어디서·마지막 사용. 모르는 세션은 바로 끊는다. */
export default function MySessions({ onLoggedOut }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => get('/api/auth/sessions').then(setRows, setError), []);
  useEffect(() => { load(); }, [load]);
  const revoke = async (s) => {
    if (s.current && !window.confirm('지금 쓰는 세션입니다. 끊으면 바로 로그아웃됩니다.')) return;
    try {
      await del(`/api/auth/sessions/${s.id}`);
      if (s.current) { onLoggedOut?.(); return; }
      setMsg('세션을 끊었습니다.'); load();
    } catch (e) { setError(e); }
  };
  const others = async () => {
    try { const r = await post('/api/auth/sessions/revoke-others'); setMsg(`다른 세션 ${r.revoked}개를 끊었습니다.`); load(); } catch (e) { setError(e); }
  };
  const count = rows ? rows.filter((r) => !r.current).length : 0;
  return (
    <Card title="로그인 세션" actions={count > 0 && <button className="danger" onClick={others}>이 세션만 남기고 모두 끊기</button>}>
      <p className="muted" style={{ marginTop: 0 }}>이 계정으로 로그인된 곳입니다. 모르는 곳이 있으면 끊고 비밀번호를 바꾸세요. 마지막 사용은 1분 단위로 기록됩니다.</p>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {rows && (
        <Table
          rows={rows}
          empty="세션이 없습니다."
          columns={[
            { key: 'client', title: '기기', render: (s) => <>{s.client}{s.current && <span className="badge good" style={{ marginLeft: 6 }}>지금 이 세션</span>}</> },
            { key: 'ip', title: '접속 주소', render: (s) => s.ip || '—' },
            { key: 'createdAt', title: '로그인', render: (s) => fmtTime(s.createdAt) },
            { key: 'lastSeenAt', title: '마지막 사용', render: (s) => ago(s.lastSeenAt) },
            { key: 'expiresAt', title: '만료', render: (s) => fmtTime(s.expiresAt) },
            { key: 'act', title: '', nosort: true, render: (s) => <button onClick={() => revoke(s)}>{s.current ? '로그아웃' : '끊기'}</button> },
          ]}
        />
      )}
    </Card>
  );
}
