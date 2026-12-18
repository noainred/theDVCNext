import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, put, del, label } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const GLOBAL = ['none', 'central_viewer', 'central_admin'];
const CORP = ['corp_admin', 'corp_operator', 'corp_viewer'];
const EMPTY = { username: '', displayName: '', password: '', globalRole: 'none', memberships: [] };

/** 법인 소속 편집기 — [{corpId, role}] */
function MembershipEditor({ corps, value, onChange }) {
  const roleOf = (id) => value.find((m) => m.corpId === id)?.role || '';
  const setRole = (id, role) => {
    const rest = value.filter((m) => m.corpId !== id);
    onChange(role ? [...rest, { corpId: id, role }] : rest);
  };
  if (!corps.length) return <span className="muted">등록된 법인이 없습니다.</span>;
  return (
    <div className="checks">
      {corps.map((c) => (
        <label key={c.id}>
          {c.code}
          <select value={roleOf(c.id)} onChange={(e) => setRole(c.id, e.target.value)}>
            <option value="">소속 없음</option>
            {CORP.map((r) => <option key={r} value={r}>{label(r)}</option>)}
          </select>
        </label>
      ))}
    </div>
  );
}

export default function UsersAdmin({ corps, me }) {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [edit, setEdit] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = useCallback(() => get('/api/users').then(setRows, setError), []);
  useEffect(() => { load(); }, [load]);

  const run = async (fn, ok) => {
    setError(null); setMsg(null);
    try { await fn(); setMsg(ok); load(); return true; } catch (e) { setError(e); return false; }
  };
  const create = () => run(() => post('/api/users', form), '사용자를 만들었습니다.').then((ok) => ok && setForm(EMPTY));
  const saveEdit = () => run(async () => {
    const body = { displayName: edit.displayName, globalRole: edit.globalRole };
    if (edit.password) body.password = edit.password;
    await patch(`/api/users/${edit.id}`, body);
    await put(`/api/users/${edit.id}/memberships`, { memberships: edit.memberships.map(({ corpId, role }) => ({ corpId, role })) });
  }, '저장했습니다.').then((ok) => ok && setEdit(null));
  const toggle = (u) => run(() => patch(`/api/users/${u.id}`, { disabled: !u.disabled }), u.disabled ? '활성화했습니다.' : '비활성화했습니다(세션 종료).');
  const resetOtp = (u) => window.confirm(`${u.username} 의 OTP 를 초기화할까요? 기존 로그인 세션도 끊기고, 다음 로그인은 비밀번호만으로 됩니다.`)
    && run(() => post(`/api/users/${u.id}/otp/reset`), 'OTP 를 초기화했습니다(세션 종료).');
  const kick = (u) => window.confirm(`${u.username} 의 로그인 세션을 모두 끊을까요? 비밀번호는 그대로이고 다시 로그인하면 됩니다.`)
    && run(() => post(`/api/users/${u.id}/sessions/revoke`), '로그인 세션을 끊었습니다.');
  const remove = (u) => window.confirm(`${u.username} 을(를) 삭제할까요?`) && run(() => del(`/api/users/${u.id}`), '삭제했습니다.');

  return (
    <>
      <h2>사용자 관리</h2>
      <p className="sub">사용자 생성·권한·법인 소속 지정은 중앙에서만 합니다. 법인의 장비는 그 법인 소속 관리자·운영자만 관리할 수 있습니다.</p>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {edit ? (
        <Card title={`수정 — ${edit.username}`}>
          <div className="form">
            <Field label="이름"><input value={edit.displayName} onChange={(e) => setEdit({ ...edit, displayName: e.target.value })} /></Field>
            <Field label="중앙 역할">
              <select value={edit.globalRole} onChange={(e) => setEdit({ ...edit, globalRole: e.target.value })}>{GLOBAL.map((r) => <option key={r} value={r}>{label(r)}</option>)}</select>
            </Field>
            <Field label="새 비밀번호(바꿀 때만)"><input type="password" value={edit.password || ''} onChange={(e) => setEdit({ ...edit, password: e.target.value })} autoComplete="new-password" /></Field>
          </div>
          <Field label="법인 소속"><MembershipEditor corps={corps} value={edit.memberships} onChange={(m) => setEdit({ ...edit, memberships: m })} /></Field>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={saveEdit}>저장</button>
            <button onClick={() => setEdit(null)}>취소</button>
          </div>
        </Card>
      ) : (
        <Card title="새 사용자">
          <div className="form">
            <Field label="사용자명 *"><input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field>
            <Field label="이름"><input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></Field>
            <Field label="초기 비밀번호 * (10자 이상·영문+숫자)"><input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" /></Field>
            <Field label="중앙 역할">
              <select value={form.globalRole} onChange={(e) => setForm({ ...form, globalRole: e.target.value })}>{GLOBAL.map((r) => <option key={r} value={r}>{label(r)}</option>)}</select>
            </Field>
          </div>
          <Field label="법인 소속"><MembershipEditor corps={corps} value={form.memberships} onChange={(m) => setForm({ ...form, memberships: m })} /></Field>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={create} disabled={!form.username || !form.password}>만들기</button>
          </div>
        </Card>
      )}
      <Card title={`사용자 ${rows.length}명`}>
        <Table
          rows={rows}
          columns={[
            { key: 'username', title: '사용자' },
            { key: 'displayName', title: '이름' },
            { key: 'globalRole', title: '중앙 역할', render: (u) => label(u.globalRole) },
            {
              key: 'memberships', title: '법인 소속', sort: (u) => u.memberships.map((m) => m.corpCode).join(','),
              render: (u) => (u.memberships.length ? u.memberships.map((m) => `${m.corpCode}(${label(m.role)})`).join(', ') : '—'),
            },
            { key: 'otpEnabled', title: 'OTP', sort: (u) => (u.otpEnabled ? 1 : 0), render: (u) => (u.otpEnabled ? <span className="badge good">사용</span> : <span className="muted">—</span>) },
            { key: 'disabled', title: '상태', render: (u) => (u.disabled ? <span className="badge bad">비활성</span> : <span className="badge good">활성</span>) },
            {
              key: 'act', title: '', nosort: true,
              render: (u) => (
                <div className="actions">
                  <button onClick={() => setEdit({ ...u, password: '' })}>수정</button>
                  {u.otpEnabled && <button onClick={() => resetOtp(u)}>OTP 초기화</button>}
                  {u.id !== me.id && !u.disabled && <button onClick={() => kick(u)}>로그인 끊기</button>}
                  {u.id !== me.id && <button onClick={() => toggle(u)}>{u.disabled ? '활성화' : '비활성화'}</button>}
                  {u.id !== me.id && <button className="danger" onClick={() => remove(u)}>삭제</button>}
                </div>
              ),
            },
          ]}
        />
      </Card>
    </>
  );
}
