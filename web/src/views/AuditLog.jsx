import React, { useEffect, useState } from 'react';
import { get, fmtTime, actionLabel } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card } from '../components/ui.jsx';

export default function AuditLog({ corps }) {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/audit?limit=500').then(setRows, setError); }, []);
  const corpCode = (id) => corps.find((c) => c.id === id)?.code || '—';
  return (
    <>
      <h2>감사 로그</h2>
      <p className="sub">중앙·법인의 모든 변경 기록(최근 500건)입니다.</p>
      <ErrorBox error={error} />
      <Card>
        <Table
          rows={rows}
          columns={[
            { key: 'ts', title: '시각', render: (r) => fmtTime(r.ts) },
            { key: 'username', title: '사용자' },
            { key: 'corp', title: '법인', sort: (r) => corpCode(r.corp_id), render: (r) => corpCode(r.corp_id) },
            { key: 'action', title: '동작', render: (r) => actionLabel(r.action) },
            { key: 'target', title: '대상' },
            { key: 'detail', title: '내용', render: (r) => <span className="muted">{r.detail.slice(0, 120) || '—'}</span> },
          ]}
        />
      </Card>
    </>
  );
}
