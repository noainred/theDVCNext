import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Stat } from '../components/ui.jsx';

export default function Overview({ me }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = () => get('/api/overview').then(setData, setError);
  useEffect(() => { load(); }, []);
  const central = me.globalRole !== 'none';
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="muted">불러오는 중…</div>;
  const t = data.totals;
  return (
    <>
      <h2>{central ? '글로벌 현황' : '내 법인 현황'}</h2>
      <p className="sub">{central ? '전 법인의 등록 현황과 정책 준수 상태입니다.' : '소속 법인의 현황입니다.'} 기준 {fmtTime(data.generatedAt)}</p>
      <div className="stats">
        <Stat label="법인" value={t.corporations} />
        <Stat label="데이터센터" value={t.datacenters} />
        <Stat label="vCenter" value={t.vcenters} />
        <Stat label="장비" value={t.devices} />
        <Stat label="정책 위반 장비" value={t.violatingDevices} tone={t.violatingDevices ? 'warn' : ''} />
        <Stat label="미확인 정책(법인×정책)" value={t.pendingAcks} tone={t.pendingAcks ? 'warn' : ''} />
      </div>
      <Card title="법인별 현황" actions={<button onClick={load}>새로고침</button>}>
        <Table
          rows={data.corporations}
          columns={[
            { key: 'code', title: '법인', render: (c) => <a href={`#/corp/${c.id}`}>{c.code}</a> },
            { key: 'name', title: '이름' },
            { key: 'region', title: '지역' },
            { key: 'status', title: '상태', render: (c) => <span className={`badge ${c.status === 'active' ? 'good' : ''}`}>{c.status === 'active' ? '운영' : '비활성'}</span> },
            { key: 'datacenters', title: '데이터센터' },
            { key: 'vcenters', title: 'vCenter', sort: (c) => c.byType.vcenter, render: (c) => c.byType.vcenter },
            { key: 'servers', title: '서버·호스트', sort: (c) => c.byType.server + c.byType.esxi_host, render: (c) => c.byType.server + c.byType.esxi_host },
            { key: 'storage', title: '스토리지', sort: (c) => c.byType.storage, render: (c) => c.byType.storage },
            { key: 'net', title: '네트워크·SAN', sort: (c) => c.byType.network + c.byType.san_switch, render: (c) => c.byType.network + c.byType.san_switch },
            { key: 'devices', title: '장비 합계' },
            { key: 'appliedPolicies', title: '적용 정책' },
            { key: 'violatingDevices', title: '위반 장비', render: (c) => <span className={`badge ${c.violatingDevices ? 'warn' : 'good'}`}>{c.violatingDevices}</span> },
            { key: 'pendingAcks', title: '미확인 정책', render: (c) => <span className={`badge ${c.pendingAcks ? 'warn' : 'good'}`}>{c.pendingAcks}</span> },
          ]}
        />
      </Card>
    </>
  );
}
