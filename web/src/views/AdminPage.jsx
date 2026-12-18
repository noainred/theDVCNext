import React from 'react';
import { Crumbs, Tabs } from '../components/nav.jsx';
import CorpsAdmin from './CorpsAdmin.jsx';
import UsersAdmin from './UsersAdmin.jsx';
import AuditLog from './AuditLog.jsx';
import SecurityAdmin from './SecurityAdmin.jsx';
import WarrantyAdmin from './WarrantyAdmin.jsx';
import BackupAdmin from './BackupAdmin.jsx';
import ApiKeysAdmin from './ApiKeysAdmin.jsx';

/** 중앙 관리 — 사용자 · 법인 · 보안 · 보증 조회 · 백업 · API 키 · 감사 로그를 한 메뉴 아래 탭으로. */
export default function AdminPage({ tab, corps, me, onCorpsChange }) {
  const go = (k) => { window.location.hash = `#/admin/${k}`; };
  return (
    <>
      <Crumbs items={[{ text: '관리' }]} />
      <Tabs tabs={[['users', '사용자'], ['corps', '법인'], ['security', '보안'], ['warranty', '보증 조회'], ['backup', '백업'], ['apikeys', 'API 키'], ['audit', '감사 로그']]} value={tab} onChange={go} />
      {tab === 'users' && <UsersAdmin corps={corps} me={me} />}
      {tab === 'corps' && <CorpsAdmin onChange={onCorpsChange} />}
      {tab === 'security' && <SecurityAdmin />}
      {tab === 'warranty' && <WarrantyAdmin />}
      {tab === 'backup' && <BackupAdmin />}
      {tab === 'apikeys' && <ApiKeysAdmin corps={corps} />}
      {tab === 'audit' && <AuditLog corps={corps} />}
    </>
  );
}
