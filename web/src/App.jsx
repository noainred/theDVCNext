import React, { useCallback, useEffect, useState } from 'react';
import { get, post, label } from './api.js';
import Login from './views/Login.jsx';
import Overview from './views/Overview.jsx';
import CorpWorkspace from './views/CorpWorkspace.jsx';
import CorpsAdmin from './views/CorpsAdmin.jsx';
import UsersAdmin from './views/UsersAdmin.jsx';
import PoliciesAdmin from './views/PoliciesAdmin.jsx';
import AuditLog from './views/AuditLog.jsx';

const useHash = () => {
  const [hash, setHash] = useState(window.location.hash || '#/overview');
  useEffect(() => {
    const on = () => setHash(window.location.hash || '#/overview');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
};

export default function App() {
  const [me, setMe] = useState(undefined);
  const [corps, setCorps] = useState([]);
  const hash = useHash();

  const loadMe = useCallback(async () => {
    try {
      const u = await get('/api/auth/me');
      setMe(u);
      setCorps(await get('/api/corps'));
    } catch { setMe(null); }
  }, []);
  useEffect(() => { loadMe(); }, [loadMe]);

  if (me === undefined) return <div className="main muted">불러오는 중…</div>;
  if (!me) return <Login onLogin={loadMe} />;

  const central = me.globalRole === 'central_admin' || me.globalRole === 'central_viewer';
  const centralAdmin = me.globalRole === 'central_admin';
  const logout = async () => { await post('/api/auth/logout'); setMe(null); };
  const link = (to, text) => <a key={to} href={to} className={hash === to ? 'on' : ''}>{text}</a>;

  let view;
  const m = hash.match(/^#\/corp\/(\d+)/);
  if (m) view = <CorpWorkspace key={m[1]} corpId={Number(m[1])} me={me} />;
  else if (hash === '#/admin/corps' && centralAdmin) view = <CorpsAdmin onChange={loadMe} />;
  else if (hash === '#/admin/users' && centralAdmin) view = <UsersAdmin corps={corps} me={me} />;
  else if (hash === '#/admin/policies' && central) view = <PoliciesAdmin corps={corps} canEdit={centralAdmin} />;
  else if (hash === '#/admin/audit' && centralAdmin) view = <AuditLog corps={corps} />;
  else view = <Overview me={me} />;

  return (
    <div className="layout">
      <nav className="side">
        <div className="brand">The DVC Next</div>
        <div className="who">{me.displayName || me.username} · {label(me.globalRole)}</div>
        {link('#/overview', central ? '글로벌 현황' : '내 법인 현황')}
        <div className="group">법인</div>
        {corps.length === 0 && <span className="muted">소속 법인이 없습니다</span>}
        {corps.map((c) => link(`#/corp/${c.id}`, `${c.code} · ${c.name}${c.myRole ? '' : ' (조회)'}`))}
        {central && <div className="group">중앙 관리</div>}
        {centralAdmin && link('#/admin/corps', '법인 등록')}
        {centralAdmin && link('#/admin/users', '사용자 관리')}
        {central && link('#/admin/policies', '정책 관리')}
        {centralAdmin && link('#/admin/audit', '감사 로그')}
        <div className="spacer" />
        <a href="#/overview" onClick={(e) => { e.preventDefault(); logout(); }}>로그아웃</a>
      </nav>
      <main className="main">{view}</main>
    </div>
  );
}
