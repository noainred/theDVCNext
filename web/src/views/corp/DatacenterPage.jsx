import React, { useEffect, useState } from 'react';
import { get } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';
import { CorpMetrics } from '../../components/MetricsPanel.jsx';
import { Crumbs } from '../../components/nav.jsx';
import { Devices } from './parts.jsx';
import DepTree from '../../components/DepTree.jsx';

/** 데이터센터 화면 — 그 데이터센터의 장비만. */
export default function DatacenterPage({ corpId, dcId }) {
  const [corp, setCorp] = useState(null);
  const [dc, setDc] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    Promise.all([get(`/api/corps/${corpId}`), get(`/api/corps/${corpId}/datacenters`)]).then(([c, dcs]) => {
      setCorp(c);
      const found = dcs.find((d) => d.id === dcId);
      if (!found) setError({ status: 404, message: '' });
      else setDc(found);
    }, setError);
  }, [corpId, dcId]);
  if (error) return <ErrorBox error={error} />;
  if (!corp || !dc) return <div className="muted">불러오는 중…</div>;
  return (
    <>
      <Crumbs items={[{ text: '법인', href: '#/corps' }, { text: `${corp.code} · ${corp.name}`, href: `#/corps/${corp.id}` }, { text: `${dc.code} · ${dc.name}` }]} />
      <div className="head">
        <div>
          <h2>{dc.code} · {dc.name}</h2>
          <p className="sub">{dc.location || '위치 미입력'} · vCenter {dc.vcenterCount} · 장비 {dc.deviceCount}</p>
        </div>
      </div>
      <Card title={`추이 — ${dc.code}`}>
        <CorpMetrics corpId={corp.id} datacenterId={dc.id} />
      </Card>
      <DepTree corpId={corp.id} dcId={dc.id} />
      <Devices corp={corp} fixedDc={dc.id} />
    </>
  );
}
