import React, { useCallback, useEffect, useState } from 'react';
import { get, put, post, fmtTime, label } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';
import { Crumbs } from '../../components/nav.jsx';
import EventsTable from '../../components/EventsTable.jsx';
import Table from '../../components/Table.jsx';
import { CONF } from '../../components/IncidentsTable.jsx';
import Postmortem from '../../components/Postmortem.jsx';
import IncidentMetrics from '../../components/IncidentMetrics.jsx';
import IncidentTimeline from '../../components/IncidentTimeline.jsx';

/** 사건 첫 이벤트 기준 상대 시각 — '35분 전' · '3분 뒤' */
const rel = (ms) => { const m = Math.round(Math.abs(ms) / 60000); return m === 0 ? '거의 같은 때' : ms < 0 ? `${m}분 전` : `${m}분 뒤`; };

/** 사건 상세 — 요약 · 원인 후보(규칙·통계 추정과 근거) · 타임라인(사건 메모) · 영향 장비 · 전후 지표 · 직전 변경 · 이벤트 순서 · 회고 초안. */
export default function IncidentPage({ corpId, incidentId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => get(`/api/corps/${corpId}/incidents/${incidentId}`).then(setD, setError), [corpId, incidentId]);
  useEffect(() => { load(); }, [load]);
  if (error && !d) return <ErrorBox error={error} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const assign = async (v) => {
    setError(null);
    try { await put(`/api/corps/${corpId}/incidents/${incidentId}/assignee`, { userId: v ? Number(v) : null }); load(); } catch (e) { setError(e); }
  };
  const ackAll = async () => {
    setError(null);
    try { await post(`/api/corps/${corpId}/incidents/${incidentId}/ack`); load(); } catch (e) { setError(e); }
  };
  const unacked = d.events.filter((e) => e.open && !e.ackedAt).length;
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
        <div className="actions">
          <button onClick={() => document.getElementById('postmortem')?.scrollIntoView({ behavior: 'smooth' })}>회고 초안</button>
          <button onClick={load}>새로고침</button>
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="inc-bar">
        <span><span className="muted">담당자</span> <b>{d.assignee ? d.assignee.username : '없음'}</b>{d.assignee?.at && <span className="muted small"> · {fmtTime(d.assignee.at)} 지정</span>}</span>
        {d.canManage && (
          <select aria-label="담당자 지정" value={d.assignee?.id ?? ''} onChange={(e) => assign(e.target.value)}>
            <option value="">담당자 없음</option>
            {d.assignable.map((u) => <option key={u.id} value={u.id}>{u.username}{u.displayName ? ` (${u.displayName})` : ''}</option>)}
          </select>
        )}
        <span><span className="muted">미확인 열린 이벤트</span> <b className={unacked ? 'bad-text' : ''}>{unacked}건</b></span>
        {d.services?.length > 0 && (
          <span className="inc-svcs"><span className="muted">영향 서비스</span> {d.services.map((x) => <a key={x.id} className={`badge ${x.via ? 'badge-indirect' : x.tier === 1 ? 'bad' : ''}`} href={`#/compute/services?svc=${x.id}`} title={x.via ? `${x.via} 를 쓰는 서비스(간접 영향)` : ''}>{x.name}{x.via && ' (간접)'}</a>)}</span>
        )}
        {d.canManage && unacked > 0 && <button className="primary" onClick={ackAll}>사건 전체 확인</button>}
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
      <IncidentTimeline corpId={d.corpId} incidentId={d.id} timeline={d.timeline} canNote={d.canManage} onChange={load} />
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
      <IncidentMetrics corpId={d.corpId} incidentId={d.id} />
      {d.recentChanges?.length > 0 && (
        <Card title={`사건 직전 변경 ${d.recentChanges.length}건`}>
          <p className="muted">사건의 첫 이벤트 2시간 전부터 10분 뒤까지, 영향 장비와 같은 데이터센터 장비에서 관측된 구성 변경과 포탈에서 한 변경입니다. 원인을 단정하지는 않습니다.</p>
          <Table
            rows={d.recentChanges}
            rowKey={(c) => `${c.ts}-${c.deviceId}-${c.source}-${c.title}`}
            columns={[
              { key: 'ts', title: '시각', render: (c) => <>{fmtTime(c.ts)} <span className="muted">({rel(c.offsetMs)})</span></> },
              { key: 'deviceName', title: '장비', render: (c) => <><a href={`#/corps/${d.corpId}/devices/${c.deviceId}`}>{c.deviceName}</a>{c.affected && <span className="badge warn" style={{ marginLeft: 6 }}>영향 장비</span>}</> },
              { key: 'title', title: '변경', render: (c) => <>{c.title}{c.detail && <span className="muted"> · {c.detail}</span>}</> },
              { key: 'user', title: '누가', render: (c) => c.user || <span className="muted">관측</span> },
            ]}
          />
        </Card>
      )}
      <Card title={`이벤트 순서 ${d.events.length}건`}>
        <EventsTable rows={d.events} limit={50} canAck={() => d.canManage} onChange={load} />
      </Card>
      <div id="postmortem"><Postmortem corpId={d.corpId} incidentId={d.id} /></div>
    </>
  );
}
