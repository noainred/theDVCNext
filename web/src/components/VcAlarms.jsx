import React from 'react';
import { Card } from './ui.jsx';
import Table from './Table.jsx';
import { fmtTime } from '../api.js';

// vCenter 경보 — vCenter 가 직접 띄운 경보(빨강·노랑). vCenter 장비 상세에는 그 vCenter 의 전부, ESXi 장비 상세에는 그 호스트에 걸린 것.
const TYPE = { Datacenter: '데이터센터', ClusterComputeResource: '클러스터', HostSystem: '호스트', Datastore: '데이터스토어', VirtualMachine: 'VM', Folder: '폴더' };

export default function VcAlarms({ rows, host = false }) {
  if (!rows?.length) return null;
  const red = rows.filter((a) => a.status === 'red' && !a.acknowledged).length;
  return (
    <Card title={`vCenter 경보 ${rows.length}건${red ? ` · 확인 안 된 빨강 ${red}` : ''}`} actions={<span className="muted small">{fmtTime(rows[0].updatedAt)}</span>}>
      <Table rows={rows} rowKey={(a) => `${a.vcenterId}-${a.key}`} limit={20} columns={[
        { key: 'status', title: '상태', sort: (a) => (a.status === 'red' ? 0 : 1), render: (a) => <span className={`badge ${a.status === 'red' ? 'bad' : 'warn'}`}>{a.status === 'red' ? '위험' : '경고'}</span> },
        { key: 'alarm', title: '경보', render: (a) => <b>{a.alarm}</b> },
        ...(host ? [{ key: 'vcenterName', title: 'vCenter' }] : [{ key: 'entity', title: '대상', render: (a) => <>{a.entity || '—'} <span className="muted small">{TYPE[a.entityType] || a.entityType || ''}</span></> }]),
        { key: 'since', title: '시작', sort: (a) => a.since ?? a.firstSeen, render: (a) => (a.since ? fmtTime(a.since) : <span className="muted" title="vCenter 가 시각을 주지 않아 포탈이 처음 본 시각">{fmtTime(a.firstSeen)}</span>) },
        { key: 'acknowledged', title: 'vCenter 확인', sort: (a) => (a.acknowledged ? 1 : 0), render: (a) => (a.acknowledged ? <span className="muted">확인됨</span> : '—') },
      ]} />
      <p className="muted small" style={{ marginBottom: 0 }}>vCenter 에서 확인(Acknowledge)하지 않은 빨강 경보가 있으면 'vCenter 경보' 이벤트가 열립니다. 노랑·확인된 경보는 여기에만 보입니다.</p>
    </Card>
  );
}
