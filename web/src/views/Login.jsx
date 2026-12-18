import React, { useState } from 'react';
import { post } from '../api.js';
import { ErrorBox, Field } from '../components/ui.jsx';

/** 로그인 — OTP 를 쓰는 계정은 비밀번호가 맞으면 두 번째 단계(6자리 코드) 칸이 열린다. */
export default function Login({ onLogin }) {
  const [username, setU] = useState('');
  const [password, setP] = useState('');
  const [otp, setOtp] = useState('');
  const [needOtp, setNeedOtp] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await post('/api/auth/login', needOtp ? { username, password, otp } : { username, password });
      onLogin();
    } catch (err) {
      if (err.body?.error === 'otp_required') setNeedOtp(true);
      else { setError(err); if (needOtp) setOtp(''); }
    } finally { setBusy(false); }
  };
  const back = () => { setNeedOtp(false); setOtp(''); setP(''); setError(null); };
  return (
    <div className="login">
      <form className="card" onSubmit={submit}>
        <h2>The DVC Next</h2>
        <p className="muted">법인 등록 · 중앙 관리 인프라 운영 포탈</p>
        <ErrorBox error={error} />
        {needOtp ? (
          <>
            <p>{username} 계정은 2단계 인증을 씁니다. 인증 앱에 표시된 6자리 코드를 입력하세요.</p>
            <Field label="OTP 코드">
              <input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" autoFocus placeholder="000000" />
            </Field>
            <div className="actions">
              <button className="primary" disabled={busy || otp.length !== 6}>확인</button>
              <button type="button" onClick={back}>처음으로</button>
            </div>
            <p className="muted small">인증 앱을 잃었으면 중앙 관리자에게 OTP 초기화를 요청하세요.</p>
          </>
        ) : (
          <>
            <Field label="사용자명"><input value={username} onChange={(e) => setU(e.target.value)} autoComplete="username" autoFocus /></Field>
            <Field label="비밀번호"><input type="password" value={password} onChange={(e) => setP(e.target.value)} autoComplete="current-password" /></Field>
            <button className="primary" disabled={busy || !username || !password}>로그인</button>
          </>
        )}
      </form>
    </div>
  );
}
