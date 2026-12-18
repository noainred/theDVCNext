import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { ErrorBox, Card, Stat } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';
import { ago } from '../components/health.jsx';
import Table from '../components/Table.jsx';

/** 엣지 현황(볼 수 있는 법인 전부) — 연결 · 버전 · 마지막 보고. 끊긴 엣지를 먼저 보인다. */
export default function EdgesPage() {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/agents').then(setD, setError); }, []);
  if (!d) return <><Crumbs items={[{ text: '현황', href: '#/' }, { text: '엣지' }]} /><ErrorBox error={error} />{!error && <div className="muted">불러오는 중…</div>}</>;
  const offline = d.rows.filter((a) => a.lastSeenAt && !a.online).length;
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '엣지' }]} />
      <div className="head"><div><h2>엣지 현황</h2>
        <p className="sub muted">법인 엣지의 중앙 접속 상태와 버전입니다. ‘최신’ 은 지금 접속하는 엣지가 보고한 버전 중 가장 높은 것입니다(중앙이 따로 정한 기준이 아님).</p></div></div>
      <div className="stats">
        <Stat label="엣지" value={d.total} />
        <Stat label="접속 중" value={d.online} />
        <Stat label="끊김" value={offline} tone={offline ? 'bad' : ''} />
        <Stat label="접속한 적 없음" value={d.neverSeen} tone={d.neverSeen ? 'warn' : ''} />
        <Stat label="뒤처진 버전" value={d.outdated} tone={d.outdated ? 'warn' : ''} />
      </div>
      {Object.keys(d.versions).length > 0 && (
        <div className="chips" style={{ margin: '0 0 12px' }}>
          {Object.entries(d.versions).sort((a, b) => b[1] - a[1]).map(([v, n]) => <span key={v} className={`chip ${v === d.latest ? 'good-text' : ''}`}>{v} · {n}대{v === d.latest ? ' (최신)' : ''}</span>)}
        </div>
      )}
      <Card title={`엣지 ${d.total}대`}>
        <Table rows={d.rows} empty="등록된 엣지가 없습니다."
          columns={[
            { key: 'online', title: '상태', sort: (a) => (a.online ? 2 : a.lastSeenAt ? 0 : 1),
              render: (a) => (a.online ? <span className="badge good">접속 중</span> : a.lastSeenAt ? <span className="badge bad">끊김</span> : <span className="badge">접속한 적 없음</span>) },
            { key: 'corpCode', title: '법인', render: (a) => <a href={`#/corps/${a.corpId}/ops`}>{a.corpCode}</a> },
            { key: 'name', title: '엣지' },
            { key: 'lastVersion', title: '버전', render: (a) => (a.lastVersion ? <span className={a.outdated ? 'warn-fact' : ''}>{a.lastVersion}{a.outdated ? ' (뒤처짐)' : ''}</span> : '—') },
            { key: 'lastSeenAt', title: '마지막 접속', render: (a) => (a.lastSeenAt ? ago(a.lastSeenAt) : '—') },
            { key: 'lastReportAt', title: '마지막 보고', render: (a) => (a.lastReportAt ? ago(a.lastReportAt) : '—') },
            { key: 'lastIp', title: '주소', render: (a) => a.lastIp || '—' },
          ]} />
      </Card>
    </>
  );
}
