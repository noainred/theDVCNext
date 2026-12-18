import React, { useCallback, useEffect, useState } from 'react';
import { get, put, label } from '../api.js';
import { ErrorBox, Card } from '../components/ui.jsx';

/** 보안 설정 — 역할별 OTP 의무화. 대상 사용자는 등록하기 전까지 '내 계정' 말고는 쓸 수 없다. */
export default function SecurityAdmin() {
  const [v, setV] = useState(null);
  const [roles, setRoles] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = useCallback(() => get('/api/settings/security').then((x) => { setV(x); setRoles(x.otpRequiredRoles); }, setError), []);
  useEffect(() => { load(); }, [load]);
  const toggle = (r) => setRoles(roles.includes(r) ? roles.filter((x) => x !== r) : [...roles, r]);
  const save = async () => {
    setError(null); setMsg(null);
    try { await put('/api/settings/security', { otpRequiredRoles: roles }); setMsg('저장했습니다. 대상 사용자는 다음 요청부터 OTP 등록을 요구받습니다.'); load(); } catch (e) { setError(e); }
  };
  if (!v) return <ErrorBox error={error} />;
  const changed = [...roles].sort().join() !== [...v.otpRequiredRoles].sort().join();
  return (
    <>
      <h2>보안 설정</h2>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      <Card title="2단계 인증(OTP) 의무 역할">
        <p className="muted">고른 역할을 하나라도 가진 사용자(중앙 역할 또는 어느 법인의 역할)는 OTP 를 등록하기 전까지 내 계정 화면만 쓸 수 있고, 등록한 뒤에는 스스로 끌 수 없습니다.
          인증 앱을 잃으면 사용자 관리에서 ‘OTP 초기화’ 를 하면 다시 등록 화면으로 안내됩니다.</p>
        <div className="checks" style={{ margin: '10px 0' }}>
          {v.roles.map((r) => (
            <label key={r}><input type="checkbox" checked={roles.includes(r)} onChange={() => toggle(r)} /> {label(r)}</label>
          ))}
        </div>
        <p className="small">현재 저장값 기준 대상 {v.coveredUsers}명 · 그중 아직 등록하지 않은 사용자 <b>{v.notEnrolled}명</b></p>
        <div className="actions"><button className="primary" onClick={save} disabled={!changed}>저장</button></div>
      </Card>
    </>
  );
}
