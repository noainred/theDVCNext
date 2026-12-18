import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Crumbs } from '../components/nav.jsx';
import { HealthBar } from '../components/health.jsx';
import { ErrorBox } from '../components/ui.jsx';

/** 법인 목록 — 타일 하나가 법인 하나. 누르면 법인 화면으로 들어간다. */
export default function CorpList() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/overview').then(setData, setError); }, []);
  return (
    <>
      <Crumbs items={[{ text: '법인' }]} />
      <ErrorBox error={error} />
      {!data ? <div className="muted">불러오는 중…</div> : (
        <div className="tiles">
          {data.corporations.length === 0 && <span className="muted">볼 수 있는 법인이 없습니다.</span>}
          {data.corporations.map((c) => <CorpTile key={c.id} c={c} />)}
        </div>
      )}
    </>
  );
}

export function CorpTile({ c }) {
  return (
    <a className="tile" href={`#/corps/${c.id}`}>
      <div className="t"><span>{c.code} · {c.name}</span>{c.status !== 'active' && <span className="badge">비활성</span>}</div>
      <div className="m">
        {c.region || '—'} · 데이터센터 {c.datacenters} · vCenter {c.byType.vcenter} · 장비 {c.devices}
      </div>
      <HealthBar counts={c.health} />
      <div className="m" style={{ marginBottom: 0 }}>
        {c.health.down ? <span className="badge bad">장애 {c.health.down}</span> : null}{' '}
        {c.health.stale ? <span className="badge warn">보고 끊김 {c.health.stale}</span> : null}{' '}
        {c.violatingDevices ? <span className="badge warn">정책 위반 {c.violatingDevices}</span> : null}{' '}
        엣지 {c.agents.online}/{c.agents.total}
      </div>
    </a>
  );
}
