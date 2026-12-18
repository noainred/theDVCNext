import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Card, ErrorBox } from '../components/ui.jsx';
import Table from '../components/Table.jsx';
import { HotClusters, OvercommitClusters, ImbalancedClusters, ClusterTable } from '../components/Clusters.jsx';
import { HotDatastores, DatastoreTable } from '../components/Datastores.jsx';
import { ForecastTable } from '../components/Insights.jsx';
import { MaintHosts } from '../components/MaintHosts.jsx';
import { RightsizeCard } from '../components/Rightsize.jsx';
import { HeadroomFinder } from '../components/Headroom.jsx';

// 용량 한눈에 — 법인별로 클러스터 N+1 · 데이터스토어 · 곧 가득 찰 것 · 스토리지를 모아 본다. 법인을 누르면 아래 목록이 그 법인만.
const BASIS = { peak7d: '7일 최대', mixed: '7일 최대·지금 섞임', now: '지금 값' };
const gbText = (gb) => (gb >= 1024 ? `${Math.round(gb / 102.4) / 10}TB` : `${gb}GB`);
const pairText = (a, b) => (a == null ? '—' : `${a}% → ${b}%`);
const qs = (o) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined)); return p.toString() ? `?${p}` : ''; };

/** 여유 호스트가 있는 클러스터 표 — 용량 화면·질문이 함께 쓴다. */
export function SpareClusters({ rows }) {
  return (
    <Table rows={rows} rowKey={(c) => `${c.vcenterId}|${c.cluster}`} empty="여유 호스트가 있는 클러스터가 없습니다." columns={[
      { key: 'cluster', title: '클러스터', render: (c) => <a href={`#/compute/virtual${qs({ corpId: c.corpId, vc: c.vcenterId })}`}>{c.corpCode} · {c.vcenter} › {c.cluster}</a> },
      { key: 'working', title: '일하는 호스트', render: (c) => `${c.working}대` },
      { key: 'spare', title: '뺄 수 있음', render: (c) => <span title={c.spareHosts.join(', ')}><b>{c.spare}대</b> <span className="muted small">{c.spareHosts.slice(0, 3).join(', ')}{c.spareHosts.length > 3 ? ' …' : ''}</span></span> },
      { key: 'memN1Now', title: '메모리 N+1 지금 → 뺀 뒤', render: (c) => pairText(c.memN1Now, c.memN1After) },
      { key: 'cpuN1Now', title: 'CPU N+1 지금 → 뺀 뒤', render: (c) => pairText(c.cpuN1Now, c.cpuN1After) },
      { key: 'basis', title: '사용량 기준', render: (c) => <span className="muted small">{BASIS[c.basis]}</span> },
    ]} />
  );
}

/** 줄일 수 있는 것(추정) — 서버 capacity/reclaim.js. 클러스터 여유 호스트 · 오래 꺼진 VM · 오래된 스냅숏. */
function ReclaimCard({ corpId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { setD(null); get(`/api/capacity/reclaim${qs({ corpId })}`).then(setD, setError); }, [corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!d) return null;
  const spare = d.clusters.reduce((a, c) => a + c.spare, 0);
  const off = d.vms.offLong;
  if (!spare && !off.count && !d.vms.snapshots) return null;
  return (
    <Card title="줄일 수 있는 것 (추정)">
      <div className="reclaim-kpis">
        <div><span className="muted small">빼도 되는 호스트</span><b>{spare}대</b><span className="muted small">클러스터 {d.clusters.length}곳 · N+1 {d.target}% 이하 유지</span></div>
        <div><span className="muted small">{d.offDays}일 넘게 꺼진 VM</span><b><a href={`#/compute/vms${qs({ corpId, flag: 'offLong' })}`}>{off.count}대</a></b><span className="muted small">저장 {gbText(off.committedGb)} · vCPU {off.vcpu} · 메모리 {off.memGb}GB</span></div>
        <div><span className="muted small">스냅숏 {d.snapshotDays}일 넘음</span><b><a href={`#/compute/vms${qs({ corpId, flag: 'snapshot' })}`}>{d.vms.snapshots}대</a></b><span className="muted small">VMware KB 318825 — 72시간 넘게 두지 말 것</span></div>
      </div>
      {d.clusters.length > 0 && (
        <>
          <h4 className="sub-h">여유 호스트가 있는 클러스터</h4>
          <SpareClusters rows={d.clusters} />
        </>
      )}
      {off.top.length > 0 && (
        <>
          <h4 className="sub-h">오래 꺼진 VM — 저장을 많이 차지한 순 {off.top.length}대{off.count > off.top.length ? ` (전체 ${off.count}대)` : ''}</h4>
          <Table rows={off.top} rowKey={(v) => `${v.vcenterId}|${v.key}`} columns={[
            { key: 'name', title: 'VM', render: (v) => <a href={`#/compute/vm${qs({ vc: v.vcenterId, key: v.key })}`}>{v.name}</a> },
            { key: 'corpCode', title: '법인' },
            { key: 'offDays', title: '꺼진 지', render: (v) => `${v.offDays}일+` },
            { key: 'committedGb', title: '저장', render: (v) => (v.committedGb == null ? '—' : gbText(Math.round(v.committedGb))) },
            { key: 'cpu', title: 'vCPU', render: (v) => v.cpu ?? '—' },
            { key: 'memGb', title: '메모리', render: (v) => (v.memGb == null ? '—' : `${v.memGb}GB`) },
          ]} />
        </>
      )}
      <p className="muted small" style={{ marginBottom: 0 }}>
        여유 호스트는 호스트마다 지난 7일 1시간 최대 사용률(없으면 지금 값)을 더해, 작은 호스트부터 빼도 N+1 사용률이 {d.target}% 이하인지 본 추정입니다. HA 예약·DRS 규칙·라이선스·vSAN 용량은 보지 않으니 빼기 전에 확인하세요.
        {d.unknownClusters > 0 && ` 메모리 값을 못 읽어 판단하지 않은 클러스터 ${d.unknownClusters}곳.`} ‘꺼진 지’ 는 포탈이 꺼진 것을 본 때부터 셉니다(실제로는 더 오래일 수 있음).
      </p>
    </Card>
  );
}

const n = (v, tone) => (v ? <b className={tone}>{v}</b> : <span className="muted">0</span>);

export function capacityChips(t, soonDays, longDays) {
  return [
    ['클러스터 N+1 부족', t.clusters.over, 'bad'], ['빠듯함', t.clusters.tight, 'warn'], ['1대만 일함', t.clusters.single, 'warn'], ['HA 꺼짐', t.clusters.haOff, 'warn'], ['클러스터 과할당', t.clusters.overcommit || 0, 'warn'], ['클러스터 쏠림', t.clusters.imbalanced || 0, 'warn'],
    ['데이터스토어 85% 이상', t.datastores.hot, 'warn'], ['데이터스토어 접근 불가', t.datastores.inaccessible, 'bad'],
    [`${soonDays}일 안 1대 장애 시 100% — 클러스터`, t.clusters.soon || 0, 'warn'], [`${soonDays}일 안 가득 참 — 데이터스토어`, t.datastores.soon, 'warn'], [`${soonDays}일 안 가득 참 — 장비`, t.forecasts.soon, 'warn'], ['스토리지 기준 넘음', t.storage.over, 'warn'],
    [`유지보수 모드 ${longDays}일 넘음`, t.maint.long, 'warn'],
  ];
}

export default function CapacityPage({ corpId = '' }) {
  const [sum, setSum] = useState(null);
  const [soon, setSoon] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/capacity/summary').then(setSum, setError); }, []);
  useEffect(() => { setSoon(null); get(`/api/capacity/soon${corpId ? `?corpId=${corpId}` : ''}`).then(setSoon, setError); }, [corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!sum) return <div className="muted">불러오는 중…</div>;
  const corp = corpId ? sum.corps.find((c) => String(c.corpId) === String(corpId)) : null;
  return (
    <>
      <div className="head">
        <div>
          <h2>용량{corp ? ` — ${corp.code}` : ''}</h2>
          <p className="sub">클러스터 N+1 · 데이터스토어 · {sum.soonDays}일 안에 가득 찰 것 · 스토리지 · 클러스터 과할당·쏠림 · 유지보수 모드 호스트 · VM 놓을 곳 · 줄일 수 있는 것 · VM 크기 맞추기를 법인별로 모았습니다. 판정은 각 화면과 같습니다.</p>
        </div>
        <div className="actions">{corp && <a className="btn" href="#/capacity">전체 법인 보기</a>}<a className="btn" href="#/">현황으로</a></div>
      </div>
      <div className="chips" style={{ marginBottom: 12 }}>
        {capacityChips(corp || sum.totals, sum.soonDays, sum.maintLongDays).map(([label, v, tone]) => <span key={label} className={`badge ${v ? tone : ''}`}>{label} {v}</span>)}
      </div>
      {!corp && (
        <Card title="법인별">
          <Table rows={sum.corps} rowKey={(c) => c.corpId} columns={[
            { key: 'code', title: '법인', render: (c) => <a href={`#/capacity?corpId=${c.corpId}`}>{c.code} · {c.name}</a> },
            { key: 'cl', title: '클러스터 부족 · 빠듯 · 1대만', sort: (c) => c.clusters.over * 1000 + c.clusters.tight * 10 + c.clusters.single, render: (c) => (c.clusters.total ? <>{n(c.clusters.over, 'bad-text')} · {n(c.clusters.tight, 'warn-text-inline')} · {n(c.clusters.single, 'warn-text-inline')} <span className="muted small">/ {c.clusters.total}곳</span></> : <span className="muted">—</span>) },
            { key: 'ha', title: 'HA 꺼짐', sort: (c) => c.clusters.haOff, render: (c) => (c.clusters.total ? n(c.clusters.haOff, 'warn-text-inline') : <span className="muted">—</span>) },
            { key: 'oc', title: '과할당', sort: (c) => c.clusters.overcommit, render: (c) => (c.clusters.total ? n(c.clusters.overcommit, 'warn-text-inline') : <span className="muted">—</span>) },
            { key: 'tilt', title: '쏠림', sort: (c) => c.clusters.imbalanced, render: (c) => (c.clusters.total ? n(c.clusters.imbalanced, 'warn-text-inline') : <span className="muted">—</span>) },
            { key: 'ds', title: `데이터스토어 ${sum.datastorePct}%+ · 접근 불가`, sort: (c) => c.datastores.inaccessible * 1000 + c.datastores.hot, render: (c) => (c.datastores.total ? <>{n(c.datastores.hot, 'warn-text-inline')} · {n(c.datastores.inaccessible, 'bad-text')} <span className="muted small">/ {c.datastores.total}곳</span></> : <span className="muted">—</span>) },
            { key: 'soon', title: `${sum.soonDays}일 안 (클러스터 N+1 · 데이터스토어 · 장비)`, sort: (c) => (c.clusters.soon || 0) + c.datastores.soon + c.forecasts.soon, render: (c) => <>{n(c.clusters.soon || 0, 'warn-text-inline')} · {n(c.datastores.soon, 'warn-text-inline')} · {n(c.forecasts.soon, 'warn-text-inline')}</> },
            { key: 'st', title: '스토리지 기준 넘음', sort: (c) => c.storage.over, render: (c) => (c.storage.total ? <>{n(c.storage.over, 'warn-text-inline')} <span className="muted small">/ {c.storage.total}대</span></> : <span className="muted">—</span>) },
            { key: 'mm', title: `유지보수 모드 (${sum.maintLongDays}일 넘음)`, sort: (c) => c.maint.long * 1000 + c.maint.hosts, render: (c) => (c.maint.hosts ? <>{c.maint.hosts} <span className="muted small">(</span>{n(c.maint.long, 'warn-text-inline')}<span className="muted small">)</span></> : <span className="muted">0</span>) },
          ]} />
          <p className="muted small" style={{ marginBottom: 0 }}>법인을 누르면 아래 목록이 그 법인만 보입니다. '—' 는 그 법인에 해당 정보를 보낸 장비가 없다는 뜻입니다.</p>
        </Card>
      )}
      <HotClusters corpId={corpId} />
      <OvercommitClusters corpId={corpId} />
      <ImbalancedClusters corpId={corpId} />
      <MaintHosts corpId={corpId} />
      <HotDatastores corpId={corpId} />
      <HeadroomFinder corpId={corpId} />
      <ReclaimCard corpId={corpId} />
      <RightsizeCard corpId={corpId} />
      <Card title={`${sum.soonDays}일 안에 가득 찰 것 · 여유가 바닥날 클러스터`}>
        {!soon ? <div className="muted">불러오는 중…</div> : (
          <>
            {soon.clusters?.length > 0 && <><h4 className="sub-h">클러스터 {soon.clusters.length}곳 — 호스트 1대 장애 시 100% 에 닿을 때</h4><ClusterTable rows={soon.clusters} showVcenter /></>}
            {soon.datastores.length > 0 && <><h4 className="sub-h">데이터스토어 {soon.datastores.length}곳</h4><DatastoreTable rows={soon.datastores} showVcenter /></>}
            <h4 className="sub-h">장비 디스크·메모리 {soon.devices.length}건</h4>
            <ForecastTable rows={soon.devices} showCorp limit={20} />
            <p className="muted small" style={{ marginBottom: 0 }}>최근 30일 하루 값을 직선으로 이은 추정입니다(꾸준히 늘 때만). 정리·이관 같은 계단식 변화는 맞추지 못합니다.</p>
          </>
        )}
      </Card>
    </>
  );
}
