import React, { useCallback, useEffect, useState } from 'react';
import { get, patch, del, label, fmtTime } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';
import { Crumbs } from '../../components/nav.jsx';
import { HealthBadge, pct, ago } from '../../components/health.jsx';
import { DeviceForm, deviceBody } from './parts.jsx';
import EventsTable from '../../components/EventsTable.jsx';
import { DeviceMetrics } from '../../components/MetricsPanel.jsx';
import ConnTest from './ConnTest.jsx';
import DeviceLogs from './DeviceLogs.jsx';
import { TagChips } from '../../components/Tags.jsx';
import Hardware from './Hardware.jsx';
import VmList from '../../components/VmList.jsx';
import { VcenterDatastores } from '../../components/Datastores.jsx';
import { VcenterClusters, HostCluster } from '../../components/Clusters.jsx';
import VcAlarms from '../../components/VcAlarms.jsx';
import { CertCard } from '../../components/Certs.jsx';
import { StorageCard } from '../../components/Storage.jsx';
import { SwitchCard } from '../../components/Network.jsx';
import { DeviceConfig } from '../../components/Config.jsx';
import { TransferBox } from '../../components/Transfer.jsx';
import { AnomalyTable, ForecastTable } from '../../components/Insights.jsx';
import { DeviceChecks } from '../../components/Checks.jsx';
import { DeviceTimeline } from '../../components/Timeline.jsx';

const METRICS = [['cpu', 'CPU'], ['memory', '메모리'], ['disk', '디스크']];

/** 수명 주기 날짜 — 지났으면 빨강, 90일 안이면 주황. 모르면 '—'. */
/** 상위 장비 사슬 — 가까운 것부터 '›' 로. 상위 장비가 장애인 동안 이 장비의 장애·보고 끊김·점검 실패 알림은 억제된다. */
function DepChain({ corpId, dep }) {
  if (!dep?.upstream.length) return '—';
  return (
    <span title="상위 장비가 장애·보고 끊김인 동안 이 장비에서 새로 열린 장애·보고 끊김·서비스 점검 실패는 기록만 하고 알림은 보내지 않습니다">
      {dep.upstream.map((u, i) => <React.Fragment key={u.id}>{i > 0 && ' › '}<a href={`#/corps/${corpId}/devices/${u.id}`}>{u.name}</a></React.Fragment>)}
    </span>
  );
}
function DepChildren({ corpId, dep }) {
  if (!dep?.downstreamCount) return '—';
  const shown = dep.downstream.slice(0, 8);
  return (
    <span>
      {dep.downstreamCount}대 — {shown.map((c, i) => <React.Fragment key={c.id}>{i > 0 && ', '}<a href={`#/corps/${corpId}/devices/${c.id}`}>{c.name}</a></React.Fragment>)}
      {dep.downstreamCount > shown.length && ` 외 ${dep.downstreamCount - shown.length}대`}
    </span>
  );
}

function LifeDate({ v }) {
  if (!v) return <span className="muted">—</span>;
  const days = Math.floor((Date.parse(`${v}T23:59:59`) - Date.now()) / 86400000);
  if (days < 0) return <span className="badge bad" title={`${-days}일 지남`}>{v} 지남</span>;
  if (days <= 90) return <span className="badge warn" title={`${days}일 남음`}>{v} · {days}일</span>;
  return <span>{v}</span>;
}

/** 벤더 API 로 조회한 보증 — 법인이 적은 날짜가 있으면 그것이 우선이고, 다르면 알려 준다. */
function WarrantyLookup({ w, manual }) {
  const when = new Date(w.checkedAt).toLocaleDateString('ko-KR');
  if (w.status === 'error') return <span className="muted">{w.vendor} 조회 실패({w.error}) · {when}</span>;
  if (w.status === 'notfound') return <span className="muted">{w.vendor} 에서 시리얼 ‘{w.serial}’ 을 찾지 못함 · {when}</span>;
  return (
    <span>{w.endDate}{w.serviceLevel ? ` · ${w.serviceLevel}` : ''} <span className="muted">({w.vendor} · {when} 조회)</span>
      {manual && manual !== w.endDate && <span className="warn-fact"> — 직접 적은 날짜({manual})를 씁니다</span>}</span>
  );
}

/** 장비 상세 — 등록 정보 · 최신 상태(엣지 보고) · 정책 위반 · 활동 타임라인. */
// vCenter 성능 카운터(실시간 20초 최신 표본) — 값이 있는 것만 보인다.
const PERF = [
  ['cpuReadyPct', 'CPU 준비율', '%', '호스트 준비 시간 합을 코어 수로 나눈 근사(추정) — 높으면 vCPU 가 CPU 를 기다리는 시간이 길다', 'ready'],
  ['diskLatencyMs', '디스크 최대 지연', 'ms', '호스트의 모든 디스크·데이터스토어 중 가장 큰 지연', 'latency'],
  ['netMbps', '네트워크', ' Mbps', '송수신 합'],
  ['netDropped', '패킷 드롭', '개/20초', '수신·송신 드롭 합'],
  ['memBalloonMB', '메모리 벌룬', ' MB', '게스트에서 회수 중인 메모리'],
  ['memSwapInKBps', '스왑 인', ' KB/s', '0 이 아니면 메모리 부족'],
  ['diskMBps', '디스크 처리량', ' MB/s', ''],
];

export default function DevicePage({ corpId, deviceId }) {
  const [corp, setCorp] = useState(null);
  const [d, setD] = useState(null);
  const [dcs, setDcs] = useState([]);
  const [form, setForm] = useState(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState(null);
  const load = useCallback(() => Promise.all([get(`/api/corps/${corpId}`), get(`/api/corps/${corpId}/devices/${deviceId}`), get(`/api/corps/${corpId}/datacenters`)])
    .then(([c, dev, dc]) => { setCorp(c); setD(dev); setDcs(dc); }, setError), [corpId, deviceId]);
  useEffect(() => { load(); }, [load]);
  if (error && !d) return <ErrorBox error={error} />;
  if (!corp || !d) return <div className="muted">불러오는 중…</div>;

  const save = async () => {
    setError(null);
    try {
      const body = deviceBody(form);
      await patch(`/api/corps/${corp.id}/devices/${d.id}`, body);
      setForm(null);
      load();
    } catch (e) { setError(e); }
  };
  const remove = async () => {
    if (!window.confirm(`${d.name} 을(를) 삭제할까요?`)) return;
    try { await del(`/api/corps/${corp.id}/devices/${d.id}`); window.location.hash = `#/corps/${corp.id}/devices`; } catch (e) { setError(e); }
  };
  const th = d.monitoring?.thresholds || {};
  const live = d.live;

  return (
    <>
      <Crumbs items={[
        { text: '법인', href: '#/corps' },
        { text: `${corp.code} · ${corp.name}`, href: `#/corps/${corp.id}` },
        { text: d.datacenter.code, href: `#/corps/${corp.id}/dc/${d.datacenter.id}` },
        { text: d.name },
      ]}
      />
      <div className="head">
        <div>
          <h2>{d.name}</h2>
          <p className="sub">{label(d.type)} · {d.datacenter.code} {d.datacenter.name} · 운영 상태 {label(d.status)}</p>
        </div>
        {d.canManage && !form && (
          <div className="actions">
            <button onClick={() => setForm({ ...d, datacenterId: d.datacenterId })}>수정</button>
            {!d.transfer && !moving && <button onClick={() => setMoving(true)}>다른 법인으로 이관</button>}
            <button className="danger" onClick={remove}>삭제</button>
          </div>
        )}
      </div>
      <ErrorBox error={error} />
      {d.muted && (
        <div className="note">
          무음 — {d.muted.reason || '점검 시간'}{d.muted.until ? ` · ${fmtTime(d.muted.until)} 까지` : ''}. 이 동안 이벤트는 기록만 하고 알림은 보내지 않습니다.
        </div>
      )}
      {d.vcMaintenance && d.vcMaintenance.fresh && (
        <div className={`note${d.vcMaintenance.long ? ' warn-note' : ''}`}>
          vCenter 유지보수 모드 — {d.vcMaintenance.days ? `${d.vcMaintenance.days}일째` : '오늘부터'}(포탈이 처음 본 {fmtTime(d.vcMaintenance.since)} 부터).
          {d.vcMaintenance.long ? ' 오래 유지보수 모드에 있습니다 — 끝난 작업이면 vCenter 에서 유지보수 모드를 끝내야 클러스터 여유에 다시 들어갑니다.' : ' 이 호스트는 클러스터 여유(N+1) 계산에서 빠집니다.'}
          {!d.vcMaintenance.muted && ' 알림은 보냅니다(설정에서 무음을 껐음).'}
        </div>
      )}
      {form && <DeviceForm corpId={corp.id} form={form} setForm={setForm} dcs={dcs} onSave={save} onCancel={() => setForm(null)} />}
      {!form && <TransferBox corp={corp} device={d} onChange={load} open={moving} setOpen={setMoving} />}
      <div className="grid2">
        <Card title="최신 상태">
          <dl className="kv">
            <dt>상태</dt><dd><HealthBadge health={d.health} /></dd>
            <dt>관측 시각</dt><dd>{live ? <span title={fmtTime(live.observedAt)}>{ago(live.observedAt)}</span> : '엣지 보고 없음'}</dd>
            <dt>내용</dt><dd>{live?.detail || '—'}</dd>
            {METRICS.map(([k, t]) => (
              <React.Fragment key={k}>
                <dt>{t}</dt>
                <dd>
                  {pct(live?.[k])}
                  {th[k] != null && <span className="muted"> (임계 {th[k]}%)</span>}
                  {d.health.breaches.some((b) => b.metric === k) && <span className="badge warn" style={{ marginLeft: 6 }}>초과</span>}
                </dd>
              </React.Fragment>
            ))}
            {live?.perf && PERF.filter(([k]) => live.perf[k] !== null && live.perf[k] !== undefined).map(([k, t, unit, hint, cond]) => (
              <React.Fragment key={k}>
                <dt title={hint}>{t}</dt>
                <dd>
                  {Math.round(live.perf[k] * 10) / 10}{unit}
                  {cond && th[cond] != null && <span className="muted"> (임계 {th[cond]}{unit.trim()})</span>}
                  {cond && d.health.breaches.some((b) => b.metric === cond) && <span className="badge warn" style={{ marginLeft: 6 }}>초과</span>}
                </dd>
              </React.Fragment>
            ))}
          </dl>
          {(d.monitoring.forMinutes > 0 || d.monitoring.sources.some((x) => x.tagFilter)) && (
            <p className="muted">
              {d.monitoring.forMinutes > 0 && `조건이 ${d.monitoring.forMinutes}분 이어져야 이벤트를 엽니다. `}
              {d.monitoring.sources.filter((x) => x.tagFilter).map((x) => `태그 범위 정책 ‘${x.name}’(${x.tagFilter})`).join(', ')}
              {d.monitoring.sources.some((x) => x.tagFilter) && ' 적용 중.'}
            </p>
          )}
          {d.health.state === 'stale' && <p className="muted">마지막 보고가 수집 주기의 3배보다 오래돼 정상·장애 어느 쪽으로도 세지 않습니다.</p>}
        </Card>
        <Card title="등록 정보">
          <dl className="kv">
            <dt>관리 주소</dt><dd>{d.mgmtAddress || '—'}</dd>
            <dt>제조사 · 모델</dt><dd>{[d.vendor, d.model].filter(Boolean).join(' · ') || '—'}</dd>
            <dt>시리얼</dt><dd>{d.serial || '—'}</dd>
            <dt>담당자</dt><dd>{d.owner || '—'}</dd>
            <dt>보증 만료 · EOL</dt><dd><LifeDate v={d.warrantyUntil || (d.warrantyLookup?.status === 'ok' ? d.warrantyLookup.endDate : '')} /> · <LifeDate v={d.eolDate} /></dd>
            {d.warrantyLookup && <><dt>벤더 보증 조회</dt><dd><WarrantyLookup w={d.warrantyLookup} manual={d.warrantyUntil} /></dd></>}
            <dt>상위 장비</dt><dd><DepChain corpId={corp.id} dep={d.dependency} /></dd>
            <dt>하위 장비</dt><dd><DepChildren corpId={corp.id} dep={d.dependency} /></dd>
            {d.services?.length > 0 && <><dt>걸린 서비스</dt><dd className="chips">{d.services.map((x) => <a key={x.id} className={`badge${x.via ? ' badge-indirect' : ''}`} href={`#/compute/services?svc=${x.id}`} title={x.via ? `${x.via} 를 쓰는 서비스(간접 영향)` : x.tier === 1 ? '핵심 서비스' : ''}>{x.name}{x.via && ' (간접)'}</a>)}</dd></>}
            <dt>태그</dt><dd><TagChips tags={d.tags} corpId={corp.id} /></dd>
            <dt>메모</dt><dd>{d.notes || '—'}</dd>
            <dt>등록 · 수정</dt><dd>{fmtTime(d.createdAt)} · {fmtTime(d.updatedAt)}</dd>
          </dl>
        </Card>
      </div>
      {(d.insights.anomalies.length > 0 || d.insights.forecasts.length > 0) && (
        <Card title="인사이트(추정)">
          {d.insights.anomalies.length > 0 && <><h4 className="subh">평소와 다름</h4><AnomalyTable rows={d.insights.anomalies} showDevice={false} /></>}
          {d.insights.forecasts.length > 0 && <><h4 className="subh">용량 예측</h4><ForecastTable rows={d.insights.forecasts} showDevice={false} /></>}
          <p className="muted" style={{ marginBottom: 0 }}>편차는 평소 값(같은 시각 지난 14일 중앙값)에서 벗어난 정도를 평소 흔들림(MAD 기반, 지표별 하한 있음)으로 나눈 값입니다. 4 이상이고 차이도 충분히 클 때만 이상으로 봅니다.</p>
        </Card>
      )}
      <DeviceChecks corpId={corp.id} deviceId={d.id} />
      <StorageCard storage={d.storage} threshold={d.monitoring?.thresholds?.disk ?? null} />
      <SwitchCard network={d.network} />
      <Hardware hw={d.hardware} />
      {(d.type === 'vcenter' || d.type === 'esxi_host') && <VcAlarms rows={d.vcAlarms} host={d.type === 'esxi_host'} />}
      {d.type === 'vcenter' && <VcenterClusters rows={d.clusters} warn={d.monitoring?.thresholds?.clusterN1 ?? 100} />}
      {d.type === 'vcenter' && <VcenterDatastores rows={d.datastores} warn={d.monitoring?.thresholds?.datastore ?? 85} />}
      {d.type === 'vcenter' && <VmList corpId={corp.id} vcenterId={d.id} title="이 vCenter 의 VM" hideEmpty />}
      {d.type === 'esxi_host' && <HostCluster rows={d.clusters} />}
      {d.type === 'esxi_host' && <VmList corpId={corp.id} hostId={d.id} title="이 호스트에서 도는 VM" hideEmpty />}
      <DeviceConfig config={d.config} changes={d.configChanges} corpId={corp.id} baselines={d.baselines || []} />
      <CertCard tls={d.tls} warnDays={d.monitoring?.thresholds?.certDays ?? 30} />
      <DeviceLogs corpId={corp.id} deviceId={d.id} />
      <ConnTest corpId={corp.id} deviceId={d.id} canManage={d.canManage} />
      <Card title="추이">
        <DeviceMetrics corpId={corp.id} deviceId={d.id} />
      </Card>
      <Card title={`이벤트 ${d.events.length}건`}>
        <EventsTable rows={d.events} showDevice={false} canAck={() => d.canManage} onChange={load} empty="이 장비에 기록된 이벤트가 없습니다." />
      </Card>
      <Card title={`정책 위반 ${d.violations.length}건`}>
        {d.violations.length === 0 ? <span className="muted">적용 정책을 모두 지키고 있습니다.</span> : (
          <ul>{d.violations.map((v) => <li key={v.policyId}><b>{v.policyName}</b> ({label(v.enforcement)}) — {v.message}</li>)}</ul>
        )}
      </Card>
      <DeviceTimeline corpId={corp.id} deviceId={d.id} reloadKey={d} />
    </>
  );
}
