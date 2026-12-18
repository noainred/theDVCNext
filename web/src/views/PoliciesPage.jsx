import React from 'react';
import { Crumbs, Tabs } from '../components/nav.jsx';
import PoliciesAdmin from './PoliciesAdmin.jsx';
import NotifyAdmin from './NotifyAdmin.jsx';
import Runbooks from './Runbooks.jsx';
import BaselinesAdmin from './BaselinesAdmin.jsx';
import GroupMonitors from './GroupMonitors.jsx';

/** 정책 — 중앙이 법인에 내리는 것: 정책(등록 규칙·감시 설정)·묶음 감시·알림·전사 대응 가이드·버전 기준. */
export default function PoliciesPage({ tab, corps, canEdit }) {
  const go = (k) => { window.location.hash = k === 'rules' ? '#/policies' : `#/policies/${k}`; };
  return (
    <>
      <Crumbs items={[{ text: '정책' }]} />
      <Tabs tabs={[['rules', '정책'], ['group', '묶음 감시'], ['notify', '알림'], ['runbooks', '대응 가이드'], ['baselines', '버전 기준']]} value={tab} onChange={go} />
      {tab === 'group' ? <GroupMonitors corps={corps} /> : tab === 'notify' ? <NotifyAdmin corps={corps} canEdit={canEdit} /> : tab === 'runbooks' ? <Runbooks canCreate={canEdit} /> : tab === 'baselines' ? <BaselinesAdmin canEdit={canEdit} /> : <PoliciesAdmin corps={corps} canEdit={canEdit} />}
    </>
  );
}
