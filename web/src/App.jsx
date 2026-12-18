import React, { useCallback, useEffect, useState } from 'react';
import { get, post, label } from './api.js';
import Login from './views/Login.jsx';
import Home from './views/Home.jsx';
import CorpList from './views/CorpList.jsx';
import CorpPage from './views/corp/CorpPage.jsx';
import DatacenterPage from './views/corp/DatacenterPage.jsx';
import DevicePage from './views/corp/DevicePage.jsx';
import PoliciesPage from './views/PoliciesPage.jsx';
import AdminPage from './views/AdminPage.jsx';
import EdgesPage from './views/EdgesPage.jsx';
import IncidentPage from './views/corp/IncidentPage.jsx';
import EventGuide from './views/corp/EventGuide.jsx';
import ReportPage from './views/ReportPage.jsx';
import AskPage, { AskBox } from './views/AskPage.jsx';
import AccountPage from './views/AccountPage.jsx';
import SloPage, { SloDetail } from './views/SloPage.jsx';
import { StarButton } from './components/SavedViews.jsx';
import DashboardsPage, { DashboardView } from './views/DashboardsPage.jsx';
import HostMap from './views/HostMap.jsx';
import VmsPage from './views/VmsPage.jsx';
import CapacityPage from './views/CapacityPage.jsx';
import ExplorePage from './views/ExplorePage.jsx';
import EventExplorer from './views/EventExplorer.jsx';
import ComputePage from './views/ComputePage.jsx';

const useHash = () => {
  const read = () => window.location.hash.replace(/^#/, '') || '/';
  const [hash, setHash] = useState(read);
  useEffect(() => {
    const on = () => { setHash(read()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
};

/**
 * 메뉴는 넷뿐이다 — 현황 · 법인 · 정책(중앙) · 관리(중앙 관리자).
 * 깊이는 눌러 들어가며 준다: 현황 → 법인 → 데이터센터 → 장비. 어디에 있는지는 위쪽 경로가 보여 준다.
 */
export default function App() {
  const [me, setMe] = useState(undefined);
  const [corps, setCorps] = useState([]);
  const [views, setViews] = useState([]);
  const loadViews = useCallback(() => get('/api/views').then(setViews, () => setViews([])), []);
  const full = useHash();
  const [path, queryStr = ''] = full.split('?');
  const query = new URLSearchParams(queryStr);

  const loadMe = useCallback(async () => {
    let m;
    try { m = await get('/api/auth/me'); } catch { setMe(null); return; }
    // OTP 등록 전에는 법인 목록이 403 이므로 부르지 않는다
    if (!m.otpEnrollmentRequired) { try { setCorps(await get('/api/corps')); } catch { setCorps([]); } loadViews(); }
    setMe(m);
  }, [loadViews]);
  useEffect(() => { loadMe(); }, [loadMe]);

  if (me === undefined) return <div className="page muted">불러오는 중…</div>;
  if (!me) return <Login onLogin={loadMe} />;

  // OTP 의무 대상인데 아직 등록하지 않았으면 등록 화면만 보여 준다(서버도 다른 API 를 403 으로 막는다).
  if (me.otpEnrollmentRequired) {
    return (
      <div className="shell">
        <header className="top">
          <span className="brand">The DVC Next</span>
          <span className="grow" />
          <span className="me"><span>{me.username}</span><a href="#/" onClick={(e) => { e.preventDefault(); post('/api/auth/logout').then(() => setMe(null)); }}>로그아웃</a></span>
        </header>
        <main className="page"><AccountPage me={me} onLoggedOut={() => setMe(null)} onChanged={loadMe} /></main>
      </div>
    );
  }

  const central = me.globalRole === 'central_admin' || me.globalRole === 'central_viewer';
  const centralAdmin = me.globalRole === 'central_admin';
  const logout = async () => { await post('/api/auth/logout'); setMe(null); };
  const seg = path.split('/').filter(Boolean);

  let view;
  let section = 'home';
  if (seg[0] === 'corps' && seg[1]) {
    section = 'corps';
    const corpId = Number(seg[1]);
    if (seg[2] === 'dc' && seg[3]) view = <DatacenterPage key={path} corpId={corpId} dcId={Number(seg[3])} me={me} />;
    else if (seg[2] === 'events' && seg[3]) view = <EventGuide key={path} corpId={corpId} eventId={Number(seg[3])} />;
    else if (seg[2] === 'incidents' && seg[3]) view = <IncidentPage key={path} corpId={corpId} incidentId={Number(seg[3])} />;
    else if (seg[2] === 'devices' && seg[3]) view = <DevicePage key={path} corpId={corpId} deviceId={Number(seg[3])} me={me} />;
    else view = <CorpPage key={corpId} corpId={corpId} tab={seg[2] || 'overview'} me={me} tags={query.get('tags') || ''} />;
  } else if (seg[0] === 'corps') {
    section = 'corps';
    view = <CorpList corps={corps} />;
  } else if (seg[0] === 'policies' && central) {
    section = 'policies';
    view = <PoliciesPage tab={seg[1] || 'rules'} corps={corps} canEdit={centralAdmin} />;
  } else if (seg[0] === 'admin' && centralAdmin) {
    section = 'admin';
    view = <AdminPage tab={seg[1] || 'users'} corps={corps} me={me} onCorpsChange={loadMe} />;
  } else if (seg[0] === 'reports') {
    section = 'home';
    view = <ReportPage week={query.get('week') || ''} corpId={query.get('corpId') || ''} />;
  } else if (seg[0] === 'slos') {
    section = 'home';
    view = seg[1] ? <SloDetail key={full} id={Number(seg[1])} corpId={query.get('corpId') || ''} /> : <SloPage me={me} />;
  } else if (seg[0] === 'events') {
    section = 'home';
    view = <EventExplorer corps={corps} me={me} query={query} />;
  } else if (seg[0] === 'compute') {
    section = 'compute';
    view = <ComputePage key={seg[1] === 'vm' || seg[1] === 'server' ? full : 'compute'} tab={['services', 'virtual', 'servers', 'vms', 'vm', 'server'].includes(seg[1]) ? seg[1] : 'services'} corps={corps} query={query} />;
  } else if (seg[0] === 'vms') {
    section = 'compute';
    view = <VmsPage corps={corps} query={query} />;
  } else if (seg[0] === 'capacity') {
    section = 'home';
    view = <CapacityPage key={full} corpId={query.get('corpId') || ''} />;
  } else if (seg[0] === 'explore') {
    section = 'home';
    view = <ExplorePage corps={corps} query={query} />;
  } else if (seg[0] === 'hostmap') {
    section = 'home';
    view = <HostMap query={query} />;
  } else if (seg[0] === 'dashboards') {
    section = 'home';
    view = seg[1] ? <DashboardView key={seg[1]} id={Number(seg[1])} corps={corps} edit={query.get('edit') === '1'} /> : <DashboardsPage />;
  } else if (seg[0] === 'edges') {
    section = 'home';
    view = <EdgesPage />;
  } else if (seg[0] === 'account') {
    section = 'account';
    view = <AccountPage me={me} onLoggedOut={() => setMe(null)} />;
  } else if (seg[0] === 'ask') {
    section = 'ask';
    view = <AskPage q={query.get('q') || ''} />;
  } else {
    view = <Home me={me} corps={corps} views={views} onViewsChange={loadViews} />;
  }

  const menu = (key, href, text) => <a key={key} className={`menu ${section === key ? 'on' : ''}`} href={href}>{text}</a>;
  return (
    <div className="shell">
      <header className="top">
        <span className="brand">The DVC Next</span>
        {menu('home', '#/', '현황')}
        {menu('compute', '#/compute', '컴퓨팅')}
        {menu('corps', corps.length === 1 && !central ? `#/corps/${corps[0].id}` : '#/corps', '법인')}
        {central && menu('policies', '#/policies', '정책')}
        {centralAdmin && menu('admin', '#/admin/users', '관리')}
        <span className="grow" />
        <StarButton hash={`#${full}`} views={views} onChange={loadViews} />
        {section !== 'ask' && <AskBox />}
        <span className="me">
          <a href="#/account" title="내 계정 — 비밀번호·2단계 인증">{me.username} · {label(me.globalRole)}</a>
          <a href="#/" onClick={(e) => { e.preventDefault(); logout(); }}>로그아웃</a>
        </span>
      </header>
      <main className="page">{view}</main>
    </div>
  );
}
