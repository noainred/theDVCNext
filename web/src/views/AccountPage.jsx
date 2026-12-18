import React, { useCallback, useEffect, useState } from 'react';
import { get, post, label } from '../api.js';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import MySessions from '../components/Sessions.jsx';
import QrCode from '../components/QrCode.jsx';
import { Crumbs } from '../components/nav.jsx';

const group4 = (s) => s.replace(/(.{4})/g, '$1 ').trim();
const digits = (v) => v.replace(/\D/g, '').slice(0, 6);

/** 내 계정 — 비밀번호 변경과 2단계 인증(OTP). 사용자 생성·권한은 중앙 관리자 화면에 있다. */
export default function AccountPage({ me, onLoggedOut, onChanged = () => {} }) {
  const [otp, setOtp] = useState(null);
  const [setup, setSetup] = useState(null);
  const [form, setForm] = useState({ password: '', code: '' });
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = useCallback(() => get('/api/auth/otp').then(setOtp, setError), []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, ok) => {
    setError(null); setMsg(null);
    try { await fn(); setMsg(ok); return true; } catch (e) { setError(e); return false; }
  };
  const start = () => run(async () => setSetup(await post('/api/auth/otp/setup')), null);
  const enable = () => run(() => post('/api/auth/otp/enable', form), 'OTP 를 켰습니다. 다음 로그인부터 코드를 함께 입력합니다.')
    .then((ok) => { if (ok) { setSetup(null); setForm({ password: '', code: '' }); load(); onChanged(); } });
  const disable = () => run(() => post('/api/auth/otp/disable', form), 'OTP 를 껐습니다.')
    .then((ok) => { if (ok) { setForm({ password: '', code: '' }); load(); } });
  const changePw = () => {
    if (pw.newPassword !== pw.confirm) { setError(new Error('새 비밀번호 두 칸이 다릅니다.')); return; }
    run(() => post('/api/auth/password', { currentPassword: pw.currentPassword, newPassword: pw.newPassword }), null)
      .then((ok) => ok && onLoggedOut());
  };
  const copy = (t) => navigator.clipboard?.writeText(t).then(() => setMsg('복사했습니다.'), () => {});

  const codeFields = (
    <div className="form">
      <Field label="현재 비밀번호"><input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="current-password" /></Field>
      <Field label="인증 앱 6자리 코드"><input value={form.code} onChange={(e) => setForm({ ...form, code: digits(e.target.value) })} inputMode="numeric" autoComplete="one-time-code" placeholder="000000" /></Field>
    </div>
  );

  return (
    <>
      <Crumbs items={[{ text: '내 계정' }]} />
      <h2>내 계정</h2>
      <p className="sub">{me.username}{me.displayName ? ` (${me.displayName})` : ''} · {label(me.globalRole)}
        {me.memberships.length > 0 && ` · ${me.memberships.map((m) => `${m.corpCode} ${label(m.role)}`).join(', ')}`}</p>
      {me.otpEnrollmentRequired && (
        <div className="warn-box">이 계정의 역할은 2단계 인증(OTP)이 의무입니다. 아래에서 등록을 마치면 포탈의 다른 화면을 쓸 수 있습니다.</div>
      )}
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}

      <Card title="2단계 인증(OTP)">
        {!otp ? <p className="muted">불러오는 중…</p> : otp.enabled ? (
          <>
            <p><span className="badge good">사용 중</span> 로그인할 때 비밀번호와 인증 앱 코드를 함께 확인합니다.</p>
            <p className="muted">끄려면 비밀번호와 지금 코드를 입력하세요. 인증 앱을 잃었으면 중앙 관리자에게 초기화를 요청하세요.</p>
            {codeFields}
            <div className="actions" style={{ marginTop: 8 }}><button className="danger" onClick={disable} disabled={!form.password || form.code.length !== 6}>OTP 끄기</button></div>
          </>
        ) : setup ? (
          <>
            <ol className="steps">
              <li>인증 앱(Google Authenticator · Microsoft Authenticator · 1Password 등)으로 아래 <b>QR 코드를 스캔</b>합니다. 스캔할 수 없으면 <b>설정 키 입력</b>을 고르고 키를 넣습니다(종류는 <b>시간 기준</b>).</li>
              <li>앱에 나온 6자리 코드와 현재 비밀번호를 입력해 확인합니다. 확인 전까지는 로그인 방식이 바뀌지 않습니다.</li>
            </ol>
            <QrCode text={setup.uri} size={184} title="OTP 등록 QR 코드" />
            <div className="secret-box">
              <code className="secret">{group4(setup.secret)}</code>
              <button onClick={() => copy(setup.secret)}>키 복사</button>
              <button onClick={() => copy(setup.uri)}>otpauth 주소 복사</button>
            </div>
            <p className="muted small">QR 코드는 이 브라우저 안에서 그렸습니다(외부로 보내지 않음). 이 키는 지금 한 번만 보입니다. 화면을 닫으면 다시 ‘등록 시작’ 으로 새 키를 받으세요.</p>
            {codeFields}
            <div className="actions" style={{ marginTop: 8 }}>
              <button className="primary" onClick={enable} disabled={!form.password || form.code.length !== 6}>확인하고 켜기</button>
              <button onClick={() => { setSetup(null); setForm({ password: '', code: '' }); }}>취소</button>
            </div>
          </>
        ) : (
          <>
            <p><span className="badge">꺼짐</span> 비밀번호만으로 로그인합니다. 관리자·운영자 계정은 켜 두기를 권합니다.</p>
            <div className="actions"><button className="primary" onClick={start}>등록 시작</button></div>
          </>
        )}
      </Card>

      <Card title="비밀번호 변경">
        <div className="form">
          <Field label="현재 비밀번호"><input type="password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} autoComplete="current-password" /></Field>
          <Field label="새 비밀번호 (10자 이상·영문+숫자)"><input type="password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} autoComplete="new-password" /></Field>
          <Field label="새 비밀번호 확인"><input type="password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} autoComplete="new-password" /></Field>
        </div>
        <p className="muted small">바꾸면 모든 세션이 끊기고 다시 로그인합니다.</p>
        <div className="actions"><button className="primary" onClick={changePw} disabled={!pw.currentPassword || !pw.newPassword}>변경</button></div>
      </Card>
      {!me.otpEnrollmentRequired && <MySessions onLoggedOut={onLoggedOut} />}
    </>
  );
}
