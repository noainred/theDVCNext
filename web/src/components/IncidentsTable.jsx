import React from 'react';
import { fmtTime } from '../api.js';
import Table from './Table.jsx';
import { ago } from './health.jsx';

export const CONF = { high: ['확신 높음', 'bad'], medium: ['확신 보통', 'warn'], low: ['확신 낮음', ''] };

/** 사건 표 — 열린 사건이 위. 원인 후보 첫째를 함께 보인다(추정). */
export default function IncidentsTable({ rows, showCorp = false, limit = 0, empty = '사건이 없습니다.' }) {
  return (
    <Table
      rows={rows}
      limit={limit}
      empty={empty}
      columns={[
        { key: 'id', title: '사건', render: (r) => <a href={`#/corps/${r.corpId}/incidents/${r.id}`}>#{r.id}</a> },
        ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (r) => <a href={`#/corps/${r.corpId}`}>{r.corpCode}</a> }] : []),
        { key: 'datacenterCode', title: '데이터센터', render: (r) => r.datacenterCode || '—' },
        { key: 'open', title: '상태', sort: (r) => (r.open ? 0 : 1), render: (r) => (r.open ? <span className="badge bad">진행 중</span> : <span className="badge good">복구</span>) },
        { key: 'openedAt', title: '시작', render: (r) => <span title={fmtTime(r.openedAt)}>{ago(r.openedAt)}</span> },
        { key: 'eventCount', title: '이벤트', render: (r) => `${r.eventCount}건${r.open && r.openEvents !== r.eventCount ? ` (열림 ${r.openEvents})` : ''}` },
        { key: 'deviceCount', title: '장비', render: (r) => `${r.deviceCount}대` },
        { key: 'assignee', title: '담당자', sort: (r) => r.assignee?.username ?? null, render: (r) => r.assignee?.username || '—' },
        {
          key: 'headline', title: '원인 후보(추정)', sort: (r) => r.headline?.title || '',
          render: (r) => (r.headline ? <>{r.headline.title} <span className={`badge ${CONF[r.headline.confidence][1]}`}>{CONF[r.headline.confidence][0]}</span></> : <span className="muted">{r.open ? '—' : '상세에서 확인'}</span>),
        },
        { key: 'm', title: '', nosort: true, render: (r) => (r.allMuted ? <span className="badge">무음</span> : null) },
      ]}
    />
  );
}
