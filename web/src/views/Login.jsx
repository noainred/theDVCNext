import React, { useState } from 'react';
import { post } from '../api.js';
import { ErrorBox, Field } from '../components/ui.jsx';

export default function Login({ onLogin }) {
  const [username, setU] = useState('');
  const [password, setP] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await post('/api/auth/login', { username, password }); onLogin(); } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <h2>The DVC Next</h2>
        <p className="muted">법인 등록 · 중앙 관리 인프라 운영 포탈</p>
        <ErrorBox error={error} />
        <Field label="사용자명"><input value={username} onChange={(e) => setU(e.target.value)} autoComplete="username" autoFocus /></Field>
        <Field label="비밀번호"><input type="password" value={password} onChange={(e) => setP(e.target.value)} autoComplete="current-password" /></Field>
        <button className="primary" disabled={busy || !username || !password}>로그인</button>
      </form>
    </div>
  );
}
