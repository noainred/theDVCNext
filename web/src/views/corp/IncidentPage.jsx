import React, { useCallback, useEffect, useState } from 'react';
import { get, fmtTime, label } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';
import { Crumbs } from '../../components/nav.jsx';
import EventsTable from '../../components/EventsTable.jsx';
import Table from '../../components/Table.jsx';
import { CONF } from '../../components/IncidentsTable.jsx';

/** 사건 상세 — 요약 · 원인 후보(규칙·통계 추정과 근거) · 영향 장비 · 이벤트 순서. */
export default function IncidentPage({ corpId, incidentId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => get(`/api/corps/${corpId}/incidents/${incidentId}`).then(setD, setError), [corpId, incidentId]);
  useEffect(() => { load(); }, [load]);
  if (error && !d) return <ErrorBox error={error} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const kindsOf = (dev) => dev.kinds.map((k) => d.byKind.find((x) => x.kind === k)?.label || k).join(', ');
  return (
    <>
      <Crumbs items={[
        { text: '법인', href: '#/corps' },
        { text: `${d.corpCode} · ${d.corpName}`, href: `#/corps/${d.corpId}` },
        ...(d.datacenter ? [{ text: d.datacenter.code, href: `#/corps/${d.corpId}/dc/${d.datacenter.id}` }] : []),
        { text: `사건 #${d.id}` },
      ]}
      />
      <div className="head">
        <div>
          <h2>사건 #{d.id} {d.open ? <span className="badge bad">진행 중</span> : <span className="badge good">복구</span>}</h2>
          <p className="sub">시작 {fmtTime(d.openedAt)}{d.closedAt ? ` · 복구 ${fmtTime(d.closedAt)}` : ''} · {d.byKind.map((k) => `${k.label} ${k.count}`).join(' · ')}</p>
        </div>
        <button onClick={load}>새로고침</button>
      </div>
      <Card title="요약">
        <p style={{ margin: 0, lineHeight: 1.6 }}>{d.summary}</p>
      </Card>
      <Card title={`원인 후보 ${d.hypotheses.length}개`}>
        <p className="muted" style={{ marginTop: 0 }}>함께 열린 이벤트의 순서·장비 종류·태그·관리망 대역을 규칙과 통계로 비교한 <b>추정</b>입니다. 근거를 보고 판단하세요.</p>
        {d.hypotheses.length === 0 && <span className="muted">뚜렷한 공통 원인을 찾지 못했습니다.</span>}
        <div className="hyps">
          {d.hypotheses.map((h, i) => (
            <div key={i} className="hyp">
              <div className="hyp-t"><b>{i + 1}. {h.title}</b> <span className={`badge ${CONF[h.confidence][1]}`}>{CONF[h.confidence][0]}</span></div>
              <ul>{h.evidence.map((e, j) => <li key={j}>{e}</li>)}</ul>
            </div>
          ))}
        </div>
      </Card>
      <Card title={`영향 장비 ${d.devices.length}대`}>
        <Table
          rows={d.devices}
          limit={20}
          columns={[
            { key: 'name', title: '장비', render: (x) => <a href={`#/corps/${d.corpId}/devices/${x.id}`}>{x.name}</a> },
            { key: 'type', title: '종류', render: (x) => label(x.type) },
            { key: 'kinds', title: '이벤트', sort: (x) => kindsOf(x), render: (x) => kindsOf(x) },
            { key: 'firstAt', title: '처음', render: (x) => fmtTime(x.firstAt) },
          ]}
        />
      </Card>
      <Card title={`이벤트 순서 ${d.events.length}건`}>
        <EventsTable rows={d.events} limit={50} canAck={() => d.canManage} onChange={load} />
      </Card>
    </>
  );
}
