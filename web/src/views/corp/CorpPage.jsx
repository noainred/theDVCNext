import React, { useEffect, useState } from 'react';
import { get, label } from '../../api.js';
import { ErrorBox, Card, Stat } from '../../components/ui.jsx';
import { Crumbs, Tabs } from '../../components/nav.jsx';
import { HealthBar, HealthBadge, breachText } from '../../components/health.jsx';
import Table from '../../components/Table.jsx';
import { Devices, Datacenters, CorpPolicies, Members, CorpAudit } from './parts.jsx';
import Agents from './Agents.jsx';
import EdgeConfigHelper from '../../components/EdgeConfigHelper.jsx';
import Runbooks from '../Runbooks.jsx';
import Downtimes from './Downtimes.jsx';
import Schedules from './Schedules.jsx';
import OnCall from './OnCall.jsx';
import OpsCalendar from './OpsCalendar.jsx';
import { CorpCerts } from '../../components/Certs.jsx';
import { CorpConfig } from '../../components/Config.jsx';
import { SloCard } from '../SloPage.jsx';
import { CorpStorage } from '../../components/Storage.jsx';
import { CorpNetwork } from '../../components/Network.jsx';
import { CorpChecks } from '../../components/Checks.jsx';
import { CorpTransfers } from '../../components/Transfer.jsx';
import EventsTable from '../../components/EventsTable.jsx';
import { CorpMetrics } from '../../components/MetricsPanel.jsx';
import IncidentsTable from '../../components/IncidentsTable.jsx';
import Insights from '../../components/Insights.jsx';
import VmList from '../../components/VmList.jsx';

/** 법인 화면 — 탭 넷: 개요 · 장비 · 정책 · 운영(구성원·엣지·기록). */
export default function CorpPage({ corpId, tab, me, tags = '' }) {
  const [corp, setCorp] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corpId}`).then(setCorp, setError); }, [corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!corp) return <div className="muted">불러오는 중…</div>;
  const go = (k) => { window.location.hash = `#/corps/${corp.id}${k === 'overview' ? '' : `/${k}`}`; };
  const showAudit = corp.canManageCorp || me.globalRole === 'central_admin';
  return (
    <>
      <Crumbs items={[{ text: '법인', href: '#/corps' }, { text: `${corp.code} · ${corp.name}` }]} />
      <div className="head">
        <div>
          <h2>{corp.code} · {corp.name}</h2>
          <p className="sub">
            {[corp.country, corp.region].filter(Boolean).join(' · ') || '—'} · 내 권한: {corp.myRole ? label(corp.myRole) : `${label(me.globalRole)}(조회 전용)`}
          </p>
        </div>
        <a className="btn" href={`#/reports?corpId=${corp.id}`}>주간 리포트</a>
      </div>
      {!corp.canManageDevices && tab === 'devices' && (
        <div className="note">이 법인의 장비는 법인에 등록된 관리자·운영자만 등록·수정할 수 있습니다. 소속 지정은 중앙 관리에서 합니다.</div>
      )}
      <Tabs tabs={[['overview', '개요'], ['devices', '장비'], ['vms', '가상 머신'], ['policies', '정책'], ['ops', '운영']]} value={tab} onChange={go} />
      {tab === 'overview' && <CorpOverview corp={corp} />}
      {tab === 'devices' && <Devices key={tags} corp={corp} initialTags={tags} />}
      {tab === 'vms' && <VmList corpId={corp.id} />}
      {tab === 'policies' && <CorpPolicies corp={corp} />}
      {tab === 'ops' && (
        <>
          <OpsCalendar corp={corp} />
          <OnCall corp={corp} />
          <CorpTransfers corp={corp} />
          <CorpCerts corp={corp} />
          <CorpConfig corp={corp} />
          <Downtimes corp={corp} />
          <Schedules corp={corp} />
          <Runbooks corp={corp} canCreate={corp.canManageCorp} />
          <Agents corp={corp} me={me} />
          <EdgeConfigHelper corp={corp} />
          <Members corp={corp} />
          {showAudit && <CorpAudit corp={corp} />}
        </>
      )}
    </>
  );
}

const STATES = ['up', 'down', 'unknown', 'stale', 'unreported'];

/** 주의 사유 — 장애면 엣지가 보낸 내용, 임계치 초과는 값, 정책 위반은 메시지. */
function reasons(d) {
  const out = [];
  if (d.health.state === 'down') out.push(d.live?.detail || '응답 없음');
  if (d.health.state === 'stale') out.push('엣지 보고가 끊김');
  for (const b of d.health.breaches) out.push(breachText(b));
  if (d.hardware && (d.hardware.health === 'warning' || d.hardware.health === 'critical')) out.push(`하드웨어 ${d.hardware.health === 'critical' ? '심각' : '경고'}`);
  for (const v of d.violations) out.push(v.message);
  return out;
}

function CorpOverview({ corp }) {
  const [dcs, setDcs] = useState(null);
  const [devices, setDevices] = useState([]);
  const [events, setEvents] = useState([]);
  const [incidents, setIncidents] = useState([]);
  const [manage, setManage] = useState(false);
  const [error, setError] = useState(null);
  const load = () => Promise.all([get(`/api/corps/${corp.id}/datacenters`), get(`/api/corps/${corp.id}/devices`), get(`/api/corps/${corp.id}/events?limit=100`), get(`/api/corps/${corp.id}/incidents?limit=50`)])
    .then(([d, v, ev, inc]) => { setDcs(d); setDevices(v); setEvents(ev); setIncidents(inc); }, setError);
  useEffect(() => { load(); }, [corp.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <ErrorBox error={error} />;
  if (!dcs) return <div className="muted">불러오는 중…</div>;

  const counts = (list) => {
    const c = Object.fromEntries(STATES.map((k) => [k, 0]));
    for (const d of list) c[d.health.state] += 1;
    return c;
  };
  const all = counts(devices);
  const breaching = devices.filter((d) => d.health.breaches.length).length;
  const violating = devices.filter((d) => d.violations.length).length;
  const hwBad = (d) => d.hardware && (d.hardware.health === 'warning' || d.hardware.health === 'critical');
  const hardwareBad = devices.filter(hwBad).length;
  const attention = devices
    .filter((d) => d.health.state === 'down' || d.health.state === 'stale' || d.health.breaches.length || d.violations.length || hwBad(d))
    .sort((a, b) => ({ down: 0, stale: 1 }[a.health.state] ?? 2) - ({ down: 0, stale: 1 }[b.health.state] ?? 2));
  const dcCode = (id) => dcs.find((d) => d.id === id)?.code || '—';

  return (
    <>
      <div className="stats">
        <Stat label="데이터센터" value={dcs.length} />
        <Stat label="vCenter" value={devices.filter((d) => d.type === 'vcenter').length} />
        <Stat label="장비" value={devices.length} />
        <Stat label="장애" value={all.down} tone={all.down ? 'bad' : ''} />
        <Stat label="보고 끊김" value={all.stale} tone={all.stale ? 'warn' : ''} />
        <Stat label="임계치 초과" value={breaching} tone={breaching ? 'warn' : ''} />
        <Stat label="하드웨어 이상" value={hardwareBad} tone={hardwareBad ? 'bad' : ''} />
        <Stat label="정책 위반" value={violating} tone={violating ? 'warn' : ''} />
      </div>
      <Card
        title="데이터센터"
        actions={corp.canManageCorp && <button onClick={() => setManage(!manage)}>{manage ? '닫기' : '데이터센터 관리'}</button>}
      >
        {manage ? <Datacenters corp={corp} onChange={load} /> : (
          <div className="tiles">
            {dcs.length === 0 && <span className="muted">등록된 데이터센터가 없습니다.{corp.canManageCorp ? ' 데이터센터 관리에서 추가하세요.' : ''}</span>}
            {dcs.map((dc) => {
              const list = devices.filter((d) => d.datacenterId === dc.id);
              return (
                <a key={dc.id} className="tile" href={`#/corps/${corp.id}/dc/${dc.id}`}>
                  <div className="t"><span>{dc.code} · {dc.name}</span></div>
                  <div className="m">{dc.location || '—'} · vCenter {dc.vcenterCount} · 장비 {dc.deviceCount}</div>
                  <HealthBar counts={counts(list)} />
                </a>
              );
            })}
          </div>
        )}
      </Card>
      <Card title="추이 — 법인 전체">
        <CorpMetrics corpId={corp.id} />
      </Card>
      <Card title={`사건 — 진행 중 ${incidents.filter((i) => i.open).length}건`}>
        <IncidentsTable rows={incidents} limit={10} empty="기록된 사건이 없습니다." />
      </Card>
      <SloCard corpId={corp.id} />
      <CorpStorage corp={corp} />
      <CorpNetwork corp={corp} />
      <CorpChecks corp={corp} />
      <Card title="인사이트 — 이상 탐지 · 용량 예측">
        <Insights url={`/api/corps/${corp.id}/insights`} />
      </Card>
      <Card title={`이벤트 — 열림 ${events.filter((e) => e.open).length}건`}>
        <EventsTable
          rows={[...events].sort((a, b) => (a.open === b.open ? b.startedAt - a.startedAt : a.open ? -1 : 1))}
          limit={10}
          canAck={() => corp.canManageDevices}
          onChange={load}
          empty="기록된 이벤트가 없습니다."
        />
      </Card>
      <Card title={`주의가 필요한 장비 ${attention.length}대`} actions={<a className="btn" href={`#/corps/${corp.id}/devices`}>전체 장비</a>}>
        <Table
          rows={attention}
          limit={20}
          empty="장애·보고 끊김·임계치 초과·하드웨어 이상·정책 위반 장비가 없습니다."
          columns={[
            { key: 'name', title: '이름', render: (d) => <a href={`#/corps/${corp.id}/devices/${d.id}`}>{d.name}</a> },
            { key: 'type', title: '종류', render: (d) => label(d.type) },
            { key: 'dc', title: '데이터센터', sort: (d) => dcCode(d.datacenterId), render: (d) => dcCode(d.datacenterId) },
            { key: 'health', title: '상태', nosort: true, render: (d) => <HealthBadge health={d.health} /> },
            { key: 'why', title: '사유', nosort: true, render: (d) => reasons(d).join(' / ') || '—' },
          ]}
        />
      </Card>
    </>
  );
}
