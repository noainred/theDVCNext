import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { CertSummary } from '../components/Certs.jsx';
import { InfraSummary } from '../components/Storage.jsx';
import { SloCard } from './SloPage.jsx';
import { ErrorBox, Card, Stat } from '../components/ui.jsx';
import { HealthBar, ago } from '../components/health.jsx';
import EventsTable from '../components/EventsTable.jsx';
import IncidentsTable from '../components/IncidentsTable.jsx';
import Insights from '../components/Insights.jsx';
import { SavedViewStrip } from '../components/SavedViews.jsx';
import { capacityChips } from './CapacityPage.jsx';
import { GroupAlertsCard } from './GroupMonitors.jsx';

const n = (v, tone) => (v ? <span className={`badge ${tone}`}>{v}</span> : <span className="muted">0</span>);

/** 현황 — 중앙은 전 법인, 법인 사용자는 소속 법인. 숫자 하나하나가 법인 화면으로 이어진다. */
export default function Home({ me, views = [], onViewsChange = () => {} }) {
  const [data, setData] = useState(null);
  const [events, setEvents] = useState([]);
  const [incidents, setIncidents] = useState([]);
  const [error, setError] = useState(null);
  const load = () => Promise.all([get('/api/overview'), get('/api/events?open=1&limit=200'), get('/api/incidents?open=1&limit=100')])
    .then(([d, ev, inc]) => { setData(d); setEvents(ev); setIncidents(inc); setError(null); }, setError);
  useEffect(() => { load(); }, []);
  const central = me.globalRole !== 'none';
  if (error) return <ErrorBox error={error} />;
  if (!data) return <div className="muted">불러오는 중…</div>;
  const t = data.totals;
  return (
    <>
      <div className="head">
        <div>
          <h2>{central ? '글로벌 현황' : '내 법인 현황'}</h2>
          <p className="sub">기준 {fmtTime(data.generatedAt)} · 상태는 각 법인 엣지가 보낸 최신 보고입니다.</p>
        </div>
        <div className="actions"><a className="btn" href="#/hostmap">상태 지도</a><a className="btn" href="#/events">이벤트 찾기</a><a className="btn" href="#/capacity">용량</a><a className="btn" href="#/explore">지표 탐색</a><a className="btn" href="#/dashboards">대시보드</a><a className="btn" href="#/slos">SLO</a><a className="btn" href="#/reports">주간 리포트</a><button onClick={load}>새로고침</button></div>
      </div>
      <SavedViewStrip views={views} onChange={onViewsChange} />
      <div className="stats">
        <Stat label="법인" value={t.corporations} />
        <Stat label="데이터센터" value={t.datacenters} />
        <Stat label="vCenter" value={t.vcenters} />
        <Stat label="장비" value={t.devices} />
        <Stat label="열린 이벤트" value={t.openEvents} tone={t.openEvents ? 'bad' : ''} />
        <Stat label="장애" value={t.down} tone={t.down ? 'bad' : ''} />
        <Stat label="보고 끊김" value={t.stale} tone={t.stale ? 'warn' : ''} />
        <Stat label="임계치 초과" value={t.breaching} tone={t.breaching ? 'warn' : ''} />
        <Stat label="정책 위반 장비" value={t.violatingDevices} tone={t.violatingDevices ? 'warn' : ''} />
        <a className="stat-link" href="#/edges" title="엣지 현황"><Stat label="엣지 온라인 ›" value={`${t.agentsOnline}/${t.agents}`} tone={t.agentsOnline < t.agents ? 'warn' : ''} /></a>
      </div>
      {central && <NotifyWarning />}
      {incidents.length > 0 && (
        <Card title={`진행 중인 사건 ${incidents.length}건${incidents.some((i) => i.assignee?.id === me.id) ? ` · 내가 담당 ${incidents.filter((i) => i.assignee?.id === me.id).length}건` : ''}`}>
          <IncidentsTable rows={[...incidents].sort((a, b) => (b.assignee?.id === me.id) - (a.assignee?.id === me.id))} showCorp limit={20} />
        </Card>
      )}
      {events.length > 0 && (
        <Card title={`열린 이벤트 ${events.length}건`}>
          <EventsTable rows={events} showCorp limit={20} canAck={(e) => me.memberships.some((m) => m.corpId === e.corpId && m.role !== 'corp_viewer')} onChange={load} />
        </Card>
      )}
      <GroupAlertsCard />
      <SloCard />
      <CertSummary />
      <BaselineSummary />
      <ServicesCard />
      <CapacityCard />
      <VmHygiene />
      <InfraSummary />
      <Card title="인사이트 — 이상 탐지 · 용량 예측">
        <Insights url="/api/insights" showCorp />
      </Card>
      <Card title="법인별 상태">
        <Table
          rows={data.corporations}
          columns={[
            { key: 'code', title: '법인', render: (c) => <a href={`#/corps/${c.id}`}>{c.code} · {c.name}</a> },
            { key: 'region', title: '지역' },
            { key: 'datacenters', title: '데이터센터' },
            { key: 'vc', title: 'vCenter', sort: (c) => c.byType.vcenter, render: (c) => c.byType.vcenter },
            { key: 'devices', title: '장비' },
            { key: 'bar', title: '상태 분포', nosort: true, render: (c) => <HealthBar counts={c.health} /> },
            { key: 'down', title: '장애', sort: (c) => c.health.down, render: (c) => n(c.health.down, 'bad') },
            { key: 'stale', title: '보고 끊김', sort: (c) => c.health.stale, render: (c) => n(c.health.stale, 'warn') },
            { key: 'breaching', title: '임계 초과', sort: (c) => c.health.breaching, render: (c) => n(c.health.breaching, 'warn') },
            { key: 'violatingDevices', title: '정책 위반', render: (c) => n(c.violatingDevices, 'warn') },
            { key: 'pendingAcks', title: '미확인 정책', render: (c) => n(c.pendingAcks, 'warn') },
            {
              key: 'oncall', title: '지금 당번', sort: (c) => c.oncall?.username || null,
              render: (c) => (c.oncall ? (
                <span title={`${c.oncall.source === 'override' ? '대신 서기' : '순번'} · ${fmtTime(c.oncall.until)} 까지`}>
                  {c.oncall.displayName || c.oncall.username}{!c.oncall.valid && <span className="badge warn" style={{ marginLeft: 4 }}>후보 아님</span>}
                </span>
              ) : <span className="muted">—</span>),
            },
            {
              key: 'agents', title: '엣지', sort: (c) => c.agents.lastSeenAt || 0,
              render: (c) => (c.agents.total ? <span title={`마지막 접속 ${fmtTime(c.agents.lastSeenAt)}`}>{c.agents.online}/{c.agents.total} · {ago(c.agents.lastSeenAt)}</span> : <span className="muted">없음</span>),
            },
          ]}
        />
      </Card>
    </>
  );
}

/** 버전 기준 미달 — 기준선이 있고 미달 장비가 있는 법인만 한 줄씩. 기준선이 없거나 모두 맞으면 그리지 않는다. */
function BaselineSummary() {
  const [d, setD] = useState(null);
  useEffect(() => { get('/api/baselines/summary').then(setD, () => setD(null)); }, []);
  if (!d?.baselines.length) return null;
  const rows = d.corps.map((c) => ({ ...c, below: c.items.reduce((a, x) => a + x.below, 0), worst: c.items.map((x, i) => ({ ...x, name: d.baselines[i].name })).filter((x) => x.below).sort((a, b) => b.below - a.below) }))
    .filter((c) => c.below > 0);
  if (!rows.length) return null;
  return (
    <Card title={`버전 기준 미달 ${rows.reduce((a, c) => a + c.below, 0)}건`} actions={<a className="btn" href="#/ask?q=%EB%B2%84%EC%A0%84%20%EA%B8%B0%EC%A4%80%20%EB%AF%B8%EB%8B%AC">장비 목록</a>}>
      <div className="chips">
        {rows.map((c) => (
          <a key={c.corpId} className="badge warn" href={`#/corps/${c.corpId}/ops`} title={c.worst.map((x) => `${x.name}: ${x.below}대`).join('\n')}>{c.corpCode} {c.below}건</a>
        ))}
      </div>
      <p className="muted small" style={{ margin: '6px 0 0' }}>중앙이 정한 최소 버전·펌웨어보다 낮은 장비(기준선마다 셈 — 한 장비가 두 기준에 미달이면 2건). 법인을 누르면 미달 장비가 보입니다.</p>
    </Card>
  );
}

/** 서비스 — 문제·주의 서비스를 먼저(나쁜 순으로 6개까지). 서비스가 하나도 없으면 숨긴다. 자세한 것은 #/compute/services. */
function ServicesCard() {
  const [d, setD] = useState(null);
  useEffect(() => { get('/api/services').then(setD, () => setD(null)); }, []);
  if (!d?.totals.services) return null;
  const t = d.totals;
  const hot = d.services.filter((s) => s.status !== 'ok').slice(0, 6);
  const title = t.bad || t.warn ? `서비스 ${t.services}개 — ${[t.bad && `문제 ${t.bad}`, t.warn && `주의 ${t.warn}`].filter(Boolean).join(' · ')}` : `서비스 ${t.services}개 — 모두 정상`;
  return (
    <Card title={title} actions={<a className="btn" href="#/compute/services">서비스 보기</a>}>
      {hot.length > 0 && (
        <div className="chips">
          {hot.map((s) => (
            <a key={s.id} className={`badge badge-link ${s.status === 'bad' ? 'bad' : 'warn'}`} href={`#/compute/services?svc=${s.id}`} title={s.topInsight?.text || ''}>
              {s.corpCode} · {s.name}
            </a>
          ))}
          {t.bad + t.warn > hot.length && <span className="muted small">외 {t.bad + t.warn - hot.length}개</span>}
        </div>
      )}
      <p className="muted small" style={{ margin: hot.length ? '6px 0 0' : 0 }}>
        VM {t.vmsAssigned.toLocaleString()}/{t.vms.toLocaleString()}대가 서비스에 속합니다{t.vms - t.vmsAssigned > 0 ? ` — 미지정 ${(t.vms - t.vmsAssigned).toLocaleString()}대는 '서비스 보기' 에서 묶을 수 있습니다` : ''}. 칩에 마우스를 올리면 가장 급한 사유가 보입니다.
      </p>
    </Card>
  );
}

/** 용량 — 클러스터 N+1·데이터스토어·곧 가득 찰 것·스토리지 수. 볼 정보가 하나도 없으면 숨긴다. 자세한 것은 #/capacity. */
function CapacityCard() {
  const [d, setD] = useState(null);
  useEffect(() => { get('/api/capacity/summary').then(setD, () => setD(null)); }, []);
  if (!d) return null;
  const t = d.totals;
  if (!t.clusters.total && !t.datastores.total && !t.storage.total && !t.forecasts.soon && !t.maint.hosts) return null;
  const chips = capacityChips(t, d.soonDays, d.maintLongDays);
  const bad = chips.filter(([, v]) => v);
  return (
    <Card title={bad.length ? `용량 — 살펴볼 것 ${bad.reduce((a, [, v]) => a + v, 0)}건` : '용량 — 문제 없음'} actions={<a className="btn" href="#/capacity">용량 보기</a>}>
      <div className="chips">
        {(bad.length ? bad : chips.slice(0, 1)).map(([label, v, tone]) => <a key={label} className={`badge badge-link ${v ? tone : ''}`} href="#/capacity">{label} {v}</a>)}
      </div>
      <p className="muted small" style={{ margin: '6px 0 0' }}>클러스터 {t.clusters.total}곳 · 데이터스토어 {t.datastores.total}곳 · 스토리지 {t.storage.total}대 기준. 법인별 표와 목록은 '용량 보기' 에서 봅니다.</p>
    </Card>
  );
}

/** VM 점검 — 볼 수 있는 법인의 VM 중 점검 항목에 걸린 수. VM 목록이 없으면 숨긴다. */
function VmHygiene() {
  const [d, setD] = useState(null);
  useEffect(() => { get('/api/vms?limit=1').then(setD, () => setD(null)); }, []);
  if (!d?.summary.total) return null;
  const s = d.summary;
  return (
    <Card title={`가상 머신 ${s.total.toLocaleString()}대`} actions={<a className="btn" href="#/vms">VM 목록</a>}>
      <div className="chips">
        <span className="badge good">켜짐 {s.on}</span>
        <span className="badge">꺼짐 {s.off}</span>
        {Object.entries(d.flags).map(([k, label]) => (
          <a key={k} className={`badge ${s[k] ? 'warn' : ''}`} href={`#/vms?flag=${k}`}>{label} {s[k]}</a>
        ))}
      </div>
      <p className="muted small" style={{ margin: '6px 0 0' }}>항목을 누르면 해당 VM 목록이 보입니다. 기준: 스냅숏 {d.snapshotDays}일 · 꺼짐 {d.offDays}일(포탈이 본 때부터) · Tools·경보는 vCenter 판정.</p>
    </Card>
  );
}

/** 알림 채널이 전송에 실패하고 있으면 맨 위에 경고 — 알림이 안 나가는 것은 알림으로 알릴 수 없다. 중앙 역할만. */
function NotifyWarning() {
  const [h, setH] = useState(null);
  useEffect(() => { get('/api/notify/health').then(setH, () => setH(null)); }, []);
  if (!h?.failing.length) return null;
  return (
    <div className="note bad-note">
      알림 채널 {h.failing.length}개가 전송에 실패하고 있습니다 — {h.failing.map((c) => `${c.name}(${c.retrying ? '재시도 중' : c.lastError || '실패'})`).join(', ')}.
      {' '}이 채널로는 장애 알림이 가지 않습니다. <a href="#/policies/notify">알림 설정에서 확인</a>
    </div>
  );
}
