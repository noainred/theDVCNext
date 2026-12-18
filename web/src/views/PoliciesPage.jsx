import React from 'react';
import { Crumbs, Tabs } from '../components/nav.jsx';
import PoliciesAdmin from './PoliciesAdmin.jsx';
import NotifyAdmin from './NotifyAdmin.jsx';

/** 정책 — 중앙이 법인에 내리는 것: 정책(등록 규칙·감시 설정)과 알림. */
export default function PoliciesPage({ tab, corps, canEdit }) {
  const go = (k) => { window.location.hash = k === 'rules' ? '#/policies' : `#/policies/${k}`; };
  return (
    <>
      <Crumbs items={[{ text: '정책' }]} />
      <Tabs tabs={[['rules', '정책'], ['notify', '알림']]} value={tab} onChange={go} />
      {tab === 'notify' ? <NotifyAdmin corps={corps} canEdit={canEdit} /> : <PoliciesAdmin corps={corps} canEdit={canEdit} />}
    </>
  );
}
