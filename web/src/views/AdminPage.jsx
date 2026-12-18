import React from 'react';
import { Crumbs, Tabs } from '../components/nav.jsx';
import CorpsAdmin from './CorpsAdmin.jsx';
import UsersAdmin from './UsersAdmin.jsx';
import AuditLog from './AuditLog.jsx';

/** 중앙 관리 — 사용자 · 법인 · 감사 로그를 한 메뉴 아래 탭으로. */
export default function AdminPage({ tab, corps, me, onCorpsChange }) {
  const go = (k) => { window.location.hash = `#/admin/${k}`; };
  return (
    <>
      <Crumbs items={[{ text: '관리' }]} />
      <Tabs tabs={[['users', '사용자'], ['corps', '법인'], ['audit', '감사 로그']]} value={tab} onChange={go} />
      {tab === 'users' && <UsersAdmin corps={corps} me={me} />}
      {tab === 'corps' && <CorpsAdmin onChange={onCorpsChange} />}
      {tab === 'audit' && <AuditLog corps={corps} />}
    </>
  );
}
