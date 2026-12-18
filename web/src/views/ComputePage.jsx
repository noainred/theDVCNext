import React, { useEffect, useMemo, useState } from 'react';
import { fmtTime, eventValueText } from '../api.js';
import { TONE_LABEL, STATE_LABEL, n0, pctText, gb, useLoad, q, useReveal } from './computeShared.js';
import ServicesTab from './ServicesTab.jsx';
import { ErrorBox } from '../components/ui.jsx';
import Table from '../components/Table.jsx';
import VmList, { TOOLS_RUN, TOOLS_VER, SOFT_FLAGS, osLifeText } from '../components/VmList.jsx';
import VmChangesView, { ChangeList } from '../components/VmChanges.jsx';
import InfraChanges from '../components/InfraChanges.jsx';
import { VmUsage } from '../components/Rightsize.jsx';
import { runway } from '../components/Clusters.jsx';
import { DeviceMetrics } from '../components/MetricsPanel.jsx';
import TrendChart from '../components/TrendChart.jsx';
import { HeadroomFinder } from '../components/Headroom.jsx';
import RefreshPlan from '../components/RefreshPlan.jsx';

// 컴퓨팅 — 서비스 · vCenter · 클러스터 · 호스트 · VM 과 물리 서버를 한 메뉴에서. 탭: 서비스 · 가상화 · 물리 서버 · VM.
// 가상화는 vCenter 를 고르면 클러스터 → 호스트 → VM 칸(한 칸 = VM 한 대)이 펼쳐진다. 물리 서버는 데이터센터별 칸에 하드웨어 다섯 부분.
// 판정은 서버(compute.js)가 각 모듈 결과로 낸 것을 그대로 보인다.

const mbText = (mb) => (mb >= 1024 ? `${Math.round(mb / 102.4) / 10}GB` : `${mb}MB`);
const FLAG_LABEL = { snapshot: '오래된 스냅숏', tools: 'Tools 꺼짐·없음', toolsOld: 'Tools 업그레이드 필요', offLong: '오래 꺼짐', alarm: 'vCenter 경보', memReclaim: '메모리 회수 중', consolidate: '디스크 통합 필요', conn: '관리 연결 이상', limit: '자원 제한', osEol: '지원 끝난 OS', osEolSoon: 'OS 지원 곧 끝남' };
const PART_LABEL = [['psu', '전원'], ['temp', '온도'], ['fan', '팬'], ['disk', '디스크'], ['memory', 'DIMM']];
const DAY = 86400000;
// 'VM 색: 서비스' — 칸은 어느 색끼리도 이웃하므로(모든 쌍 비교) 색맹 구분이 보장되는 앞 세 자리만 쓴다(데이터 시각화 기준 팔레트 1~3).
// 넷째 서비스부터는 '다른 서비스' 회색 — 범례 칩을 누르면 어느 서비스든 그것만 밝게 본다(색에만 기대지 않음).
const SVC_COLORS = ['#257de0', '#f47230', '#00b894'];
const SVC_OTHER = '#667085';
const SVC_NONE = '#e4e7ec';
// 'VM 색: CPU·메모리' — 마지막 사용률 표본(엣지 0.10.0+)을 한 색(파랑) 밝음→짙음 다섯 칸으로. 칸이 작은 표시라 가장 옅은 칸도 바탕과 구분되는
// 단계(250)부터 쓴다. 표본 없음(꺼짐·옛 엣지)은 회색 — 범례 칩으로 칸마다 골라 볼 수 있다(색에만 기대지 않음).
const USE_BUCKETS = [[0, 20, '#84b9f3', '20% 미만'], [20, 40, '#519ced', '20~40%'], [40, 60, '#257de0', '40~60%'], [60, 80, '#1b64be', '60~80%'], [80, Infinity, '#0e3d7e', '80% 이상']];
const USE_NONE = '#e4e7ec';
const useOf = (m, mode) => (mode === 'cpu' ? m.cpuPct : m.memPct);
const bucketOf = (v) => (v === null || v === undefined ? 'none' : USE_BUCKETS.findIndex(([a, b]) => v >= a && v < b));
const useColor = (v) => { const b = bucketOf(v); return b === 'none' ? USE_NONE : USE_BUCKETS[b][2]; };
const isUse = (mode) => mode === 'cpu' || mode === 'mem';
const svcColor = (services, sid) => {
  if (sid === null || sid === undefined) return SVC_NONE;
  const i = services.findIndex((x) => x.id === sid);
  return i >= 0 && i < SVC_COLORS.length ? SVC_COLORS[i] : SVC_OTHER;
};

export default function ComputePage({ tab, corps, query }) {
  const corpId = query.get('corpId') || '';
  const [sum, , reloadSum] = useLoad(`/api/compute/summary${q({ corpId })}`);
  const go = (t, extra = {}) => { window.location.hash = `#/compute/${t}${q({ corpId, ...extra })}`; };
  const hostsHref = (col) => `#/compute/servers${q({ corpId, view: 'hosts', col })}`;
  const clustersHref = (col) => `#/compute/virtual${q({ corpId, view: 'clusters', col })}`;
  const setCorp = (v) => { window.location.hash = `#/compute/${tab}${q({ corpId: v })}`; };
  const TABS = [
    ['services', '서비스', sum ? n0(sum.services) : ''],
    ['virtual', '가상화', sum ? `vCenter ${n0(sum.vcenters)} · 호스트 ${n0(sum.hosts)}` : ''],
    ['servers', '물리 서버', sum ? n0(sum.servers) : ''],
    ['vms', 'VM', sum ? n0(sum.vms) : ''],
  ];
  return (
    <>
      <div className="head">
        <div>
          <h2>컴퓨팅</h2>
          <p className="sub">서비스 · vCenter · 클러스터 · 호스트 · VM · 물리 서버를 한 곳에서 봅니다. 칸 하나가 VM 한 대 · 서버 한 대입니다.</p>
        </div>
        <div className="actions">
          {corps.length > 1 && corps.length <= 6 ? (
            <div className="seg cmp-scope" role="group" aria-label="법인">
              <button type="button" className={corpId ? '' : 'on'} aria-pressed={!corpId} onClick={() => setCorp('')}>전체 법인</button>
              {corps.map((c) => <button type="button" key={c.id} className={String(c.id) === corpId ? 'on' : ''} aria-pressed={String(c.id) === corpId} onClick={() => setCorp(String(c.id))}>{c.code}</button>)}
            </div>
          ) : corps.length > 6 && (
            <select value={corpId} onChange={(e) => setCorp(e.target.value)} aria-label="법인">
              <option value="">모든 법인</option>
              {corps.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
            </select>
          )}
        </div>
      </div>
      <div className="tabs" role="tablist">
        {TABS.map(([k, t, n]) => { const on = tab === k || (tab === 'vm' && k === 'vms') || (tab === 'server' && k === 'servers'); return <button key={k} type="button" role="tab" aria-selected={on} className={on ? 'on' : ''} onClick={() => go(k)}>{t}{n && <span className="count">{n}</span>}</button>; })}
      </div>
      {sum && (
        <div className="stats cmp-stats">
          <div className="stat"><div className="l">vCenter</div><div className="v">{n0(sum.vcenters)}
            {sum.vcApplianceIssues > 0 && <small className="warn-text-inline" title="어플라이언스 상태(저장소·메모리·DB 등)가 주황·빨강인 vCenter"> 어플라이언스 {sum.vcApplianceIssues}</small>}
            {sum.vcBackupIssues > 0 && <small className="warn-text-inline" title="파일 백업이 실패했거나 7일 넘게 성공하지 못한 vCenter"> 백업 {sum.vcBackupIssues}</small>}</div></div>
          <div className={`stat ${sum.clusterIssues || sum.clusterImbalanced || sum.netDrift ? 'warn' : ''}`}><div className="l">클러스터</div><div className="v">{n0(sum.clusters)}{sum.clusterIssues > 0 && <small> <a className="warn-text-inline" href={clustersHref('n1')} title="호스트 1대 장애 시 남은 호스트가 받지 못하거나(100% 넘음) 빠듯한 클러스터·일하는 호스트 1대뿐 — 누르면 클러스터 점검표">N+1 문제 {sum.clusterIssues}</a></small>}
            {sum.clusterImbalanced > 0 && <small> <a className="warn-text-inline" href={clustersHref('balance')} title="호스트 간 사용률 차이가 큰 클러스터 — 누르면 클러스터 점검표">쏠림 {sum.clusterImbalanced}</a></small>}
            {sum.netDrift > 0 && <small> <a className="warn-text-inline" href={clustersHref('net')} title="같은 클러스터 호스트끼리 포트그룹·VLAN·분산 스위치 연결이 달라 VM 을 옮기거나 HA 로 다시 켤 때 실패할 수 있는 클러스터 — 누르면 클러스터 점검표">네트워크 구성 {sum.netDrift}</a></small>}</div></div>
          <div className="stat"><div className="l">ESXi 호스트</div><div className="v">{n0(sum.hosts)}{sum.maintHosts > 0 && <small className="warn-text-inline"> 유지보수 {sum.maintHosts}</small>}
            {sum.secureWarn > 0 && <small> <a className="warn-text-inline" href={hostsHref('sec')} title="SSH·ESXi Shell 이 오래 켜져 있거나 NTP 가 없는·멈춘 호스트 — 누르면 ESXi 점검표">보안 구성 {sum.secureWarn}</a></small>}
            {sum.nicIssues > 0 && <small> <a className="warn-text-inline" href={hostsHref('nic')} title="물리 NIC 업링크가 끊겼거나(모두·이중화·일부) 속도가 다른 호스트 — 누르면 ESXi 점검표">업링크 {sum.nicIssues}</a></small>}
            {sum.sensorIssues > 0 && <small> <a className="warn-text-inline" href={hostsHref('sensor')} title="vCenter 하드웨어 센서(전원·팬·온도·메모리 등)가 노랑·빨강인 호스트(엣지 0.21.0+) — 누르면 ESXi 점검표">센서 {sum.sensorIssues}</a></small>}
            {sum.pathIssues > 0 && <small> <a className="warn-text-inline" href={hostsHref('path')} title="스토리지 경로(멀티패스)가 끊긴 호스트 — 모든 경로가 끊긴 LUN 이 있거나 경로 일부가 끊김(엣지 0.20.0+). 누르면 ESXi 점검표">스토리지 경로 {sum.pathIssues}</a></small>}
            {sum.rebootNeeded > 0 && <small> <a href={hostsHref('boot')} title="설치한 패치·구성이 재부팅 뒤에 적용되는 호스트 — 누르면 ESXi 점검표">재부팅 필요 {sum.rebootNeeded}</a></small>}</div></div>
          <div className="stat"><div className="l">VM</div><div className="v">{n0(sum.vms)}<small> 켜짐 {n0(sum.vmsOn)}</small>
            {sum.vmConnBad > 0 && <small> <a className="bad-text" href={`#/compute/vms${q({ corpId, flag: 'conn' })}`} title="vCenter 관리 연결이 고아·접근 불가·잘못됨인 VM(엣지 0.19.0+)">연결 이상 {sum.vmConnBad}</a></small>}
            {sum.vmMemReclaim > 0 && <small> <a className="warn-text-inline" href={`#/compute/vms${q({ corpId, flag: 'memReclaim' })}`} title="호스트가 메모리를 회수 중(벌룬·호스트 스왑)인 켜진 VM(엣지 0.19.0+)">메모리 회수 {sum.vmMemReclaim}</a></small>}
            {sum.vmOsEol > 0 && <small> <a className="warn-text-inline" href={`#/compute/vms${q({ corpId, flag: 'osEol' })}`} title="벤더 무상 보안 업데이트가 끝난 게스트 OS(VM 설정 이름 기준)">지원 끝난 OS {sum.vmOsEol}</a></small>}</div></div>
          <div className={`stat ${sum.hwIssues ? 'warn' : ''}`}><div className="l">물리 서버</div><div className="v">{n0(sum.servers)}{sum.hwIssues > 0 && <small> <a className="warn-text-inline" href={`#/compute/servers${q({ corpId, view: 'hw' })}`} title="BMC(Redfish)가 경고·위험으로 보고한 물리 서버 — 누르면 하드웨어 점검표">하드웨어 {sum.hwIssues}</a></small>}</div></div>
        </div>
      )}
      {tab === 'vm' ? <VmPage vcId={query.get('vc') || ''} vmKey={query.get('key') || ''} />
        : tab === 'server' ? <ServerPage id={query.get('id') || ''} />
        : tab === 'servers' ? <ServersTab key={corpId} corpId={corpId} filter={query.get('f') || 'all'} onFilter={(f) => go('servers', { f: f === 'all' ? '' : f })}
          view={query.get('view') || ''} col={query.get('col') || ''} onView={(v, c) => go('servers', { view: v, col: c })} />
        : tab === 'vms' ? (
          <>
            <div className="seg cmp-vmview" role="group" aria-label="보기">
              <button type="button" className={query.get('view') === 'changes' ? '' : 'on'} aria-pressed={query.get('view') !== 'changes'} onClick={() => go('vms')}>목록</button>
              <button type="button" className={query.get('view') === 'changes' ? 'on' : ''} aria-pressed={query.get('view') === 'changes'} onClick={() => go('vms', { view: 'changes' })}>최근 변경</button>
            </div>
            {query.get('view') === 'changes' ? <VmChangesView key={corpId} corpId={corpId} corps={corps} />
              : <VmList key={`${corpId}-${query.get('q') || ''}-${query.get('flag') || ''}-${query.get('net') || ''}-${query.get('vlan') || ''}`} corpId={corpId} showCorp={!corpId} initialQ={query.get('q') || ''} initialFlag={query.get('flag') || ''} initialNet={query.get('net') || ''} initialVlan={query.get('vlan') || ''} />}
          </>
        )
          : tab === 'virtual' ? (
            <>
              <span className="seg cmp-mode srv-view" role="group" aria-label="보기">
                {VIRT_VIEWS.map(([k, l]) => <button key={k || 'one'} type="button" className={(query.get('view') || '') === k ? 'on' : ''} aria-pressed={(query.get('view') || '') === k} onClick={() => go('virtual', { view: k })}>{l}</button>)}
              </span>
              {query.get('view') === 'clusters' ? <ClusterMatrix corpId={corpId} col={query.get('col') || ''} onCol={(c) => go('virtual', { view: 'clusters', col: c })} />
                : <VirtualTab key={corpId} corpId={corpId} vcId={query.get('vc') || ''} initialOut={query.get('out') || ''} initialBal={query.get('bal') || ''} initialTrend={query.get('trend') || ''} initialDs={query.get('ds') || ''} initialNet={query.get('net') || ''} onPick={(id) => go('virtual', { vc: id })} onGo={(p) => go('virtual', p)} />}
            </>
          )
            : <ServicesTab corpId={corpId} svcId={/^\d+$/.test(query.get('svc') || '') ? query.get('svc') : null} view={query.get('view') || 'map'} onOpen={(id) => go('services', { svc: id })}
              onView={(v) => go('services', { svc: query.get('svc'), view: v })} onBack={() => go('services')} onChanged={reloadSum} />}
    </>
  );
}

/* ───────────── 가상화 ───────────── */

function Bar({ label, v, warnAt = 85 }) {
  const w = v === null || v === undefined ? 0 : Math.min(Math.max(v, 0), 100);
  return (
    <>
      <span>{label}</span>
      <span className="cmp-bar"><span style={{ width: `${w}%` }} className={v !== null && v !== undefined && v >= warnAt ? 'hot' : ''} /></span>
      <span className="cmp-num">{pctText(v)}</span>
    </>
  );
}

const BAL_METRIC = { cpu: 'CPU', mem: '메모리' };
const SEC_KEYS = [['ssh', 'SSH 켜짐'], ['shell', 'ESXi Shell 켜짐'], ['ntp', 'NTP 서버 없음'], ['ntpd', 'NTP 멈춤']];
function ClusterChips({ c, onBalance, balanceOn, onTrend, trendOn }) {
  if (c.key === null) return <span className="muted small">vCenter 클러스터 목록에 없는 호스트에 놓인 VM</span>;
  const bal = c.balance?.imbalanced ? c.balance[c.balance.metric] : null;
  // 1대 장애 시 사용률·바닥나는 날 칩은 누르면 하루 최고값 추이(TrendPanel)를 연다 — 셋 다 같은 패널.
  const trend = (tone, title, children) => (
    <button type="button" className={`badge ${tone} cmp-trend-btn ${trendOn ? 'on' : ''}`} aria-pressed={trendOn} onClick={() => onTrend(trendOn ? null : c.key)}
      title={`${title} — 누르면 하루 최고값 추이와 바닥나는 날(추정)을 봅니다`}>{children}</button>
  );
  const n1 = c.memN1 === null || c.memN1 === undefined
    ? <span className="badge warn" title="일하는 호스트가 1대라 1대 장애 시를 계산할 수 없습니다">메모리 {pctText(c.memPct)} · 1대만 일함</span>
    : trend(c.memN1 > 100 ? 'bad' : c.memN1 > 90 ? 'warn' : '', '일하는 호스트 메모리 사용량 합 ÷ 가장 큰 호스트를 뺀 용량(추정)', <>메모리 {pctText(c.memPct)} → 1대 장애 시 {pctText(c.memN1)}</>);
  const secHosts = c.hosts.filter((h) => h.sec?.issues.length);
  const oc = c.overcommit?.known && c.overcommit.vcpuRatio !== null
    ? <span className={`badge ${c.overcommit.high ? 'warn' : ''}`} title="켜진 VM vCPU 합 ÷ 일하는 호스트 물리 코어 합">vCPU {c.overcommit.vcpuRatio}:1{c.overcommit.vcpuRatioN1 !== null && ` → ${c.overcommit.vcpuRatioN1}:1`}</span> : null;
  return (
    <span className="chips">
      {c.ha === false && <span className="badge warn">HA 꺼짐</span>}
      {c.ha === true && c.admission === false && <span className="badge">승인 제어 꺼짐</span>}
      {c.drs === false && <span className="badge">DRS 꺼짐</span>}
      {n1}
      {c.cpuN1 !== null && c.cpuN1 !== undefined && c.cpuN1 > 90 && (c.memN1 === null || c.memN1 === undefined || c.cpuN1 > c.memN1) && (
        trend(c.cpuN1 > 100 ? 'bad' : 'warn', '일하는 호스트 CPU 사용량 합 ÷ 가장 큰 호스트를 뺀 용량(추정)', <>CPU {pctText(c.cpuPct)} → 1대 장애 시 {pctText(c.cpuN1)}</>)
      )}
      {c.forecast && trend(c.forecast.daysToFull <= 30 ? 'warn' : '', `최근 30일 하루 최고값의 직선(꾸준히 늘 때만) — 지금 ${c.forecast.current}%, 하루 +${c.forecast.slopePerDay}%p. 계단식 변화(이관·정리)는 맞추지 못합니다`,
        <>1대 장애 시 {BAL_METRIC[c.forecast.resource]} 100%까지 약 {runway(c.forecast.daysToFull)}</>)}
      {oc}
      {c.build?.mixed && (
        <span className={`badge ${c.build.level === 'warn' ? 'warn' : ''}`}
          title={`${c.build.groups.map((g) => `${g.version ? `${g.version} (${g.build})` : g.build} ${g.count}대`).join(' · ')}${c.build.unknown ? ` · 모름 ${c.build.unknown}대` : ''} — ${c.build.days === null ? '처음 수집 때부터 섞여 있음' : `마지막 빌드 변경 ${c.build.days}일 전`}`}>
          ESXi 빌드 {c.build.groups.length}종{c.build.level === 'info' ? ' · 업그레이드 중' : ''}
        </span>
      )}
      {secHosts.length > 0 && (
        <span className={`badge ${secHosts.some((h) => h.sec.issues.some((i) => i.level === 'warn')) ? 'warn' : ''}`}
          title={`ESXi 보안 구성 — ${SEC_KEYS.map(([k, l]) => [l, c.hosts.filter((h) => h.sec?.issues.some((i) => i.key === k)).length]).filter(([, n]) => n).map(([l, n]) => `${l} ${n}대`).join(' · ')}`}>
          보안 구성 {secHosts.length}대
        </span>
      )}
      {c.netDrift?.items.length > 0 && (() => {
        const warn = c.netDrift.items.filter((x) => x.level === 'warn');
        return <span className={`badge ${warn.length ? 'warn' : ''}`} title={`같은 클러스터 호스트끼리 다른 네트워크 구성 — ${c.netDrift.items.slice(0, 6).map((x) => `${NET_DRIFT[x.type]} '${x.name}'`).join(' · ')}${c.netDrift.items.length > 6 ? ' 외' : ''}`}>
          네트워크 구성 다름 {warn.length || c.netDrift.items.length}</span>;
      })()}
      {c.ntpDrift && <span className="badge" title={`다수 ${c.ntpDrift.common} (${c.ntpDrift.commonCount}대) · 다른 호스트 ${c.ntpDrift.odd.join(', ')}${c.ntpDrift.oddCount > c.ntpDrift.odd.length ? ' 외' : ''}`}>NTP 설정 {c.ntpDrift.kinds}가지</span>}
      {bal && (
        <button type="button" className={`badge warn cmp-bal-btn ${balanceOn ? 'on' : ''}`} aria-pressed={balanceOn} onClick={() => onBalance(balanceOn ? null : c.key)}
          title="같은 클러스터 호스트끼리 사용률 차이가 큽니다 — 누르면 어느 VM 을 어디로 옮기면 되는지(추정) 봅니다">
          {BAL_METRIC[c.balance.metric]} 쏠림 {bal.max}↔{bal.min}%
        </button>
      )}
    </span>
  );
}

const NET_DRIFT = { dvs: '분산 스위치 빠짐', missing: '포트그룹 일부에만', vlan: 'VLAN 다름' };
// 물리 NIC · 업링크(엣지 0.16.0) — 스위치마다 업링크 NIC(연결 속도·끊김)와 판정. 판정·글은 서버 hostnet/nics.js 하나.
const SW_KIND = { vss: '표준 스위치', vds: '분산 스위치' };
const nicSpeed = (mb) => (mb === null || mb === undefined ? null : mb >= 1000 ? `${Math.round(mb / 100) / 10}G` : `${mb}M`);
function NicChip({ x }) {
  const t = x.up === true ? nicSpeed(x.speedMb) || '연결' : x.up === false ? '끊김' : '모름';
  return <span className={`badge ${x.up === false ? 'bad' : x.up === true ? 'good' : ''}`} title={x.driver ? `드라이버 ${x.driver}` : undefined}>{x.device} {t}</span>;
}
function NicCard({ n, staleMin, drift }) {
  const used = new Set(n.switches.flatMap((sw) => sw.uplinks.map((u) => u.device)));
  const loose = n.nics.filter((x) => !used.has(x.device));
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>물리 NIC · 업링크 <span className="muted small">— 업링크 {n.total}개 중 {n.up}개 연결 · 읽은 시각 {fmtTime(n.readAt ?? n.observedAt)}{n.stale ? ` · ${staleMin}분 넘게 새 값 없음(판정 안 함)` : ''}</span></h3>
      {n.switches.length ? (
        <div className="nic-sws">
          {n.switches.map((sw) => (
            <div key={`${sw.kind}|${sw.name}`} className={`nic-sw ${!n.stale && sw.level ? `l-${sw.level}` : ''}`}>
              <div className="nic-sw-h"><b>{sw.name}</b> <span className="muted small">{SW_KIND[sw.kind]}</span></div>
              <div className="chips">{sw.uplinks.length ? sw.uplinks.map((u) => <NicChip key={u.device} x={u} />) : <span className="muted small">업링크 없음(내부 전용)</span>}</div>
              {!n.stale && sw.text && <div className={`small ${sw.level === 'bad' ? 'bad-text' : sw.level === 'warn' ? 'warn-text-inline' : 'muted'}`}>{sw.text.slice(sw.name.length + 2)}</div>}
            </div>
          ))}
        </div>
      ) : <p className="muted small" style={{ margin: 0 }}>스위치 정보가 없습니다.</p>}
      {loose.length > 0 && <p className="muted small" style={{ margin: '8px 0 0' }}>업링크에 묶이지 않은 NIC(판정하지 않음): <span className="chips" style={{ display: 'inline-flex' }}>{loose.map((x) => <NicChip key={x.device} x={x} />)}</span></p>}
      {n.portgroups && (
        <div className="nic-pgs">
          <div className="small"><b>표준 포트그룹 {n.portgroups.length}</b> <span className="muted">같은 클러스터 호스트와 비교 — 이름·VLAN 이 다르면 vMotion·HA 재시작 때 드러납니다</span></div>
          {drift?.length > 0 && <ul className="nic-drift small">{drift.map((x) => <li key={`${x.type}|${x.name}`} className={x.level === 'warn' ? 'warn-text-inline' : 'muted'}>{x.text}</li>)}</ul>}
          {drift && !drift.length && <div className="small good-text">같은 클러스터 호스트와 포트그룹·VLAN·분산 스위치 연결이 같습니다.</div>}
          <div className="chips">{n.portgroups.map((g) => <span key={g.name} className="badge" title={g.vswitch ? `스위치 ${g.vswitch}` : undefined}>{g.name}{g.vlan !== null && <span className="muted"> · VLAN {g.vlan}</span>}</span>)}</div>
        </div>
      )}
    </section>
  );
}

// 스토리지 경로(멀티패스, 엣지 0.20.0) — LUN 수·끊긴 경로가 지나는 HBA·문제 LUN 표. 판정·글은 서버 hoststor/paths.js 하나.
const TRANSPORT = { fc: 'FC', fcoe: 'FCoE', iscsi: 'iSCSI', sas: 'SAS', block: '블록', pscsi: '병렬 SCSI', other: '기타' };
const LUN_LEVEL = { bad: ['모두 끊김', 'bad'], warn: ['일부 끊김', 'warn'], info: ['꺼 둠', ''] };
/** LUN 한 줄 상태 글 — 일부 끊김 중 남은 경로가 하나면 '이중화 끊김' */
const lunLevelText = (x) => (x.level === 'warn' && x.active + x.standby === 1 ? '이중화 끊김' : LUN_LEVEL[x.level][0]);
function pathCountText(x) {
  return [['active', '사용'], ['standby', '대기'], ['dead', '끊김'], ['unknown', '모름'], ['disabled', '꺼 둠']].filter(([k]) => x[k] > 0).map(([k, t]) => `${t} ${x[k]}`).join(' · ');
}
function StoragePathCard({ p, staleMin }) {
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>스토리지 경로 <span className="muted small">— LUN {p.luns}개 · 공유 스토리지(FC·iSCSI) {p.shared}개 · 읽은 시각 {fmtTime(p.readAt ?? p.observedAt)}{p.stale ? ` · ${staleMin}분 넘게 새 값 없음(판정 안 함)` : ''}</span></h3>
      {!p.stale && p.issues.length > 0 && (
        <ul className="path-issues small">
          {p.issues.map((i) => <li key={i.label} className={i.level === 'bad' ? 'bad-text' : i.level === 'warn' ? 'warn-text-inline' : 'muted'}>{i.text}</li>)}
        </ul>
      )}
      {!p.stale && !p.issues.length && <p className="small good-text" style={{ margin: 0 }}>{p.luns ? `끊긴 경로가 없습니다${p.shared ? ' — 공유 스토리지 LUN 은 모두 경로가 둘 이상입니다' : ''}.` : '읽은 LUN 이 없습니다.'}</p>}
      {p.hbas.length > 0 && (
        <div className="chips" style={{ marginTop: 6 }} title="끊긴 경로가 지나는 HBA — 한 HBA 에 몰려 있으면 그 HBA·케이블·스위치 포트를 먼저 보세요">
          {p.hbas.map((h) => <span key={h.hba} className="badge warn">{h.hba} 경로 끊김 · LUN {h.luns}개</span>)}
        </div>
      )}
      {p.problems.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <Table rows={p.problems} rowKey={(x) => `${x.id}|${x.lunNo}|${x.downPaths.join(',')}`} limit={8} columns={[
            { key: 'level', title: '상태', sort: (x) => ({ bad: 0, warn: 1, info: 2 })[x.level], render: (x) => <span className={`badge ${LUN_LEVEL[x.level][1]}`}>{lunLevelText(x)}</span> },
            { key: 'lunNo', title: 'LUN', render: (x) => (x.lunNo !== null ? x.lunNo : '—') },
            { key: 'transport', title: '연결', sort: (x) => TRANSPORT[x.transport] || '', render: (x) => TRANSPORT[x.transport] || '—' },
            { key: 'total', title: '경로', render: (x) => <span className="small">{x.total}개 — {pathCountText(x)}</span> },
            { key: 'downPaths', title: '끊긴·꺼 둔 경로', nosort: true, render: (x) => (x.downPaths.length ? <span className="small mono">{x.downPaths.join(', ')}</span> : '—') },
            { key: 'id', title: 'LUN 식별자', render: (x) => (x.id ? <span className="small mono path-id" title={x.id}>{x.id}</span> : '—') },
          ]} />
          {(p.downLuns + p.degradedLuns) > p.problems.filter((x) => x.level !== 'info').length && <p className="muted small" style={{ margin: '4px 0 0' }}>엣지가 보내는 문제 LUN 은 32개까지입니다 — 수는 전체 기준입니다.</p>}
        </div>
      )}
    </section>
  );
}

// vCenter 하드웨어 센서(엣지 0.21.0) — vSphere '하드웨어 상태' 탭과 같은 값. 노랑·빨강 센서·요소만 표로. 판정·글은 서버 hosthw/sensors.js 하나.
const SENSOR_TYPE = { temperature: '온도', fan: '팬', power: '전원', voltage: '전압', processor: 'CPU', memory: '메모리', storage: '저장 장치', systemBoard: '메인보드', battery: '배터리', bios: 'BIOS', cable: '케이블', watchdog: '워치독', other: '기타' };
const SENSOR_PART = { memory: '메모리', cpu: 'CPU', storage: '저장 장치' };
const sensorValue = (x) => (x.reading === null || x.reading === undefined || !x.unit ? '—' : `${x.reading.toLocaleString('en-US')}${x.unit ? ` ${x.unit}` : ''}`);
function SensorCard({ s, staleMin }) {
  const rows = [
    ...s.problems.map((x, i) => ({ key: `s${i}`, state: x.state, kind: SENSOR_TYPE[x.type] || '기타', name: x.name, value: sensorValue(x), src: '센서' })),
    ...s.parts.map((x, i) => ({ key: `p${i}`, state: x.state, kind: SENSOR_PART[x.part], name: x.name, value: '—', src: '하드웨어 상태' })),
  ];
  return (
    <section className="card">
      <h3 style={{ marginTop: 0 }}>하드웨어 센서 <span className="muted small">— vCenter 경유 · 센서 {s.total}개(정상 {s.green} · 경고 {s.yellow} · 위험 {s.red} · 상태 모름 {s.unknown}) · 읽은 시각 {fmtTime(s.readAt ?? s.observedAt)}{s.stale ? ` · ${staleMin}분 넘게 새 값 없음(판정 안 함)` : ''}</span></h3>
      {!s.stale && s.issues.length > 0 && <ul className="path-issues small">{s.issues.map((i) => <li key={i.label} className={i.level === 'bad' ? 'bad-text' : 'warn-text-inline'}>{i.text}</li>)}</ul>}
      {!s.stale && !s.issues.length && <p className="small good-text" style={{ margin: 0 }}>노랑·빨강 센서가 없습니다{s.unknown ? ` — 상태를 알리지 않는 센서 ${s.unknown}개는 판정하지 않았습니다` : ''}.</p>}
      {rows.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <Table rows={rows} rowKey={(r) => r.key} limit={8} columns={[
            { key: 'state', title: '상태', sort: (r) => (r.state === 'red' ? 0 : 1), render: (r) => <span className={`badge ${r.state === 'red' ? 'bad' : 'warn'}`}>{r.state === 'red' ? '위험' : '경고'}</span> },
            { key: 'kind', title: '종류' },
            { key: 'name', title: '이름', render: (r) => <div className="td-wrap">{r.name || '(이름 없음)'}</div> },
            { key: 'value', title: '값', render: (r) => r.value },
            { key: 'src', title: '출처', render: (r) => <span className="muted small">{r.src}</span> },
          ]} />
        </div>
      )}
      <p className="muted small" style={{ margin: '6px 0 0' }}>BMC(Redfish)와는 출처가 다릅니다 — 같은 고장이 양쪽에 보일 수 있고, BMC 계정이 없는 호스트는 이 카드로만 봅니다.</p>
    </section>
  );
}

function HostCard({ h, focus, dsFocus, netFocus, picked, onPick, mode, services, isOut, onOut }) {
  const dimOf = (m) => (dsFocus && !(m.ds || []).includes(dsFocus)) || (netFocus && !netHit(m, netFocus)) || (focus === null ? false : mode === 'svc' ? (focus === 'none' ? m.svc !== null : m.svc !== focus) : isUse(mode) ? bucketOf(useOf(m, mode)) !== focus : focus !== m.tone);
  // 사용률 모드 — 이 호스트에서 가장 바쁜 VM(마지막 표본)
  const top = isUse(mode) ? h.vms.reduce((a, m) => (useOf(m, mode) !== null && useOf(m, mode) !== undefined && (!a || useOf(m, mode) > useOf(a, mode)) ? m : a), null) : null;
  const tag = h.maintenance ? <span className="badge warn">유지보수</span> : h.connection && h.connection !== 'connected' ? <span className="badge bad">{h.connection}</span>
    : h.cores ? <span className="muted small">{h.cores}코어 · {gb(h.memTotalMb)}</span> : null;
  const behind = h.buildBehind ? <span className="badge" title={`ESXi ${h.esxi.version || ''} (${h.esxi.build}) — 클러스터 최신 빌드보다 뒤`}>빌드 뒤처짐</span> : null;
  // ESXi 보안 구성(SSH·Shell·NTP) — 첫 항목 이름 + 나머지 수, 참고(방금 켬)는 옅게
  const secI = h.sec?.issues || [];
  const sec = secI.length ? <a className={`badge ${secI.some((i) => i.level === 'warn') ? 'warn' : ''}`} href={`#/compute/server${q({ id: h.deviceId })}`} title={secI.map((i) => i.text).join('\n')}>{secI[0].label}{secI.length > 1 && ` +${secI.length - 1}`}</a> : null;
  // 재부팅 필요(주의) · 24시간 안 재부팅(참고) — hostBoot.js
  const reboot = h.boot?.rebootRequired ? <span className="badge warn" title="설치한 패치·구성이 재부팅 뒤에 적용됩니다">재부팅 필요</span>
    : h.boot?.recent ? <span className="badge" title={`부팅 ${fmtTime(h.boot.bootAt)}`}>최근 재부팅</span> : null;
  // 물리 NIC 업링크(엣지 0.16.0, hostnet/nics.js) — 모두 끊김(문제)·이중화 끊김·속도 다름(주의)·하나뿐(참고). 오래된 값은 칸에 내지 않는다.
  const nicI = h.nic && !h.nic.stale ? h.nic.issues : [];
  const nic = nicI.length ? <a className={`badge ${h.nic.tone === 'info' ? '' : h.nic.tone}`} href={`#/compute/server${q({ id: h.deviceId })}`} title={nicI.map((i) => i.text).join('\n')}>{nicI[0].label}{nicI.length > 1 && ` +${nicI.length - 1}`}</a> : null;
  // 스토리지 경로(엣지 0.20.0, hoststor/paths.js) — 모든 경로 끊김(문제)·이중화/일부 끊김(주의)·꺼 둠·하나뿐(참고)
  const pathI = h.path && !h.path.stale ? h.path.issues : [];
  // vCenter 하드웨어 센서(엣지 0.21.0, hosthw/sensors.js) — 빨강(문제)·노랑(주의) 센서 수
  const sensorI = h.sensor && !h.sensor.stale ? h.sensor.issues : [];
  const sensor = sensorI.length ? <a className={`badge ${h.sensor.tone}`} href={`#/compute/server${q({ id: h.deviceId })}`} title={sensorI.map((i) => i.text).join('\n')}>{sensorI[0].label} {sensorI[0].count}{sensorI.length > 1 && ` +${sensorI[1].count}`}</a> : null;
  const path = pathI.length ? <a className={`badge ${h.path.tone === 'info' ? '' : h.path.tone}`} href={`#/compute/server${q({ id: h.deviceId })}`} title={pathI.map((i) => i.text).join('\n')}>{pathI[0].label}{pathI.length > 1 && ` +${pathI.length - 1}`}</a> : null;
  // 장비 상태(보고 끊김·장애)·Redfish 하드웨어 — 물리 서버 화면과 같은 판정. 누르면 그 서버 화면으로.
  const down = h.state === 'down' || h.state === 'stale';
  const hwBad = h.hw && h.hw.tone !== 'ok';
  return (
    <div className={`cmp-host ${h.maintenance ? 'maint' : ''} ${isOut ? 'out' : ''} ${down || h.hw?.tone === 'bad' ? 'hw-bad' : ''}`}>
      <div className="cmp-host-h">
        {h.deviceId ? <a href={`#/compute/server${q({ id: h.deviceId })}`} title="물리 서버 화면(하드웨어·이벤트·VM)"><b>{h.name}</b></a> : <b>{h.name}</b>}
        {tag}
      </div>
      {(down || hwBad || sensor || behind || sec || reboot || nic || path || h.netOdd) && (
        <div className="chips cmp-host-hw">
          {down && <span className="badge bad">{STATE_LABEL[h.state]}</span>}
          {path}
          {nic}
          {h.netOdd && <a className="badge warn" href={`#/compute/server${q({ id: h.deviceId })}`} title="같은 클러스터 다른 호스트와 네트워크 구성이 다릅니다 — VM 을 이 호스트로 옮기거나 HA 로 다시 켤 때 실패하거나 다른 VLAN 에 붙을 수 있습니다">{h.netOdd[0]}{h.netOdd.length > 1 && ` +${h.netOdd.length - 1}`}</a>}
          {reboot}
          {behind}
          {sec}
          {sensor}
          {hwBad && <a className={`badge ${h.hw.tone}`} href={`#/compute/server${q({ id: h.deviceId })}`} title="Redfish 하드웨어 — 누르면 구성 요소">하드웨어 {h.hw.tone === 'bad' ? '위험' : '경고'}{h.hw.issues.length > 0 && ` · ${h.hw.issues.map((x) => x.label).join('·')}`}</a>}
        </div>
      )}
      {(h.cpuPct !== null || h.memPct !== null) && <div className="cmp-bars"><Bar label="CPU" v={h.cpuPct} /><Bar label="메모리" v={h.memPct} /></div>}
      <div className="cmp-sq-row">
        {h.vms.map((m) => (
          <button key={m.key} type="button" className={`cmp-sq ${mode === 'tone' ? `t-${m.tone}` : ''} ${picked === m.key ? 'picked' : ''} ${dimOf(m) ? 'dim' : ''}`}
            style={mode === 'svc' ? { background: svcColor(services, m.svc) } : isUse(mode) ? { background: useColor(useOf(m, mode)) } : undefined}
            aria-label={`${m.name} · ${mode === 'svc' ? services.find((x) => x.id === m.svc)?.name || '서비스 없음' : isUse(mode) ? `${mode === 'cpu' ? 'CPU' : '활성 메모리'} ${pctText(useOf(m, mode))}` : TONE_LABEL[m.tone]}`}
            title={isUse(mode) ? `${m.name} · ${pctText(useOf(m, mode))}` : m.name} onClick={() => onPick(picked === m.key ? null : m.key)} />
        ))}
      </div>
      {top && <div className="small cmp-host-top">가장 바쁜 VM <button type="button" className="link-btn" onClick={() => onPick(top.key)}>{top.name}</button> <b>{pctText(useOf(top, mode))}</b></div>}
      <div className="muted small cmp-host-f">
        <span>{h.maintenance && h.vmsOn ? <span className="warn-text-inline">유지보수인데 켜진 VM {h.vmsOn}대</span> : `VM ${h.vms.length}대 · 켜짐 ${h.vmsOn} · vCPU ${h.vcpuOn}`}</span>
        <button type="button" className={`cmp-out-btn ${isOut ? 'on' : ''}`} aria-pressed={isOut} onClick={() => onOut(h.name)} title="이 호스트가 장애·유지보수로 빠지면 무엇이 영향을 받는지 미리 봅니다">{isOut ? '빼 봄 ✓' : '빼 보기'}</button>
      </div>
    </div>
  );
}

const WI_CLUSTER = { ok: ['여유 있음', 'good'], tight: ['빠듯함', 'warn'], over: ['부족', 'bad'], none: ['옮길 곳 없음', 'bad'], unknown: ['판단 못 함', ''] };
function AfterBar({ label, v }) {
  if (!v) return <div className="wi-bar"><span className="small muted">{label} —</span></div>;
  const tone = v.after === null || v.after > 100 ? 'bad' : v.after > 90 ? 'warn' : 'ok';
  return (
    <div className="wi-bar">
      <span className="small">{label} {v.before}% → <b className={`wi-${tone}`}>{v.after === null ? '—' : `${v.after}%`}</b></span>
      <span className="wi-track" aria-hidden="true"><i className={`wi-after t-${tone}`} style={{ width: `${Math.min(100, v.after ?? 100)}%` }} /><i className="wi-before" style={{ left: `calc(${Math.min(100, v.before)}% - 1px)` }} title="지금" /></span>
    </div>
  );
}

/** 호스트를 빼면? — 고른 호스트가 빠질 때 옮겨야 할 VM · 남는 용량(추정) · 멈추는 서비스 역할. 조회만. */
function WhatIfPanel({ vcId, hosts, onClear }) {
  const [d, err] = useLoad(`/api/compute/vcenters/${vcId}/whatif${q({ hosts: hosts.join(',') })}`);
  return (
    <div className="card wi">
      <div className="cmp-side-h"><h3>호스트 {hosts.length}대를 빼면</h3><span className="grow" /><button type="button" className="link-btn small" onClick={onClear}>되돌리기</button></div>
      <p className="muted small" style={{ marginTop: 0 }}>{hosts.join(', ')}</p>
      <ErrorBox error={err} />
      {!d ? !err && <div className="muted small">계산 중…</div> : (
        <>
          <div className="wi-kpi"><b>{n0(d.vms.on)}</b><span className="small muted">켜진 VM 이 옮겨가야 함 · vCPU {n0(d.vms.vcpuOn)} · 메모리 {n0(d.vms.memGbOn)}GB{d.vms.total > d.vms.on ? ` (꺼진 VM ${d.vms.total - d.vms.on}대 별도)` : ''}</span></div>
          {d.clusters.map((c) => (
            <div key={c.name} className="wi-cl">
              <div className="wi-cl-h"><b>{c.name}</b><span className="muted small">남는 호스트 {c.left}/{c.hosts}</span><span className="grow" /><span className={`badge ${WI_CLUSTER[c.status][1]}`}>{WI_CLUSTER[c.status][0]}</span></div>
              <AfterBar label="메모리" v={c.mem} />
              <AfterBar label="CPU" v={c.cpu} />
            </div>
          ))}
          <h4 className="wi-h4">영향 받는 서비스</h4>
          {d.services.length ? d.services.map((x) => (
            <div key={x.id} className="wi-svc">
              <span className={`badge ${x.status === 'stop' ? 'bad' : 'warn'}`}>{x.status === 'stop' ? '멈추는 역할 있음' : '줄어듦'}</span>
              <a href={`#/compute/services${q({ svc: x.id })}`}><b>{x.name}</b></a>
              <span className="small wi-roles">{x.roles.map((r) => <span key={r.stem} className={r.status === 'stop' ? 'bad-text' : 'muted'} title={r.sample.join(', ')}>{r.label} {r.here}/{r.on}{r.status === 'stop' ? ' 멈춤' : ''}</span>)}</span>
            </div>
          )) : <p className="good-text small" style={{ margin: 0 }}>서비스에 든 켜진 VM 이 없습니다.</p>}
          {d.looseOn > 0 && <p className="muted small" style={{ margin: '6px 0 0' }}>서비스에 들지 않은 켜진 VM {d.looseOn}대도 옮겨가야 합니다.</p>}
          {d.notes.map((n, i) => <div key={i} className="cmp-check"><span className="cmp-dot l-warn" aria-hidden="true" /><span className="small">{n}</span></div>)}
          {d.unknownHosts.length > 0 && <p className="muted small">이 vCenter 에서 모르는 호스트: {d.unknownHosts.join(', ')}</p>}
          <p className="muted small" style={{ margin: '8px 0 0' }}>추정 — {d.vmSyncAt ? `VM 목록 ${fmtTime(d.vmSyncAt)} 기준, ` : ''}지금 사용량을 남는 호스트가 받는다고 본 값입니다(HA 예약·DRS 규칙은 반영하지 않음). 역할 = VM 이름에서 끝 번호를 뗀 것.</p>
        </>
      )}
    </div>
  );
}

// vCenter 어플라이언스 상태 색(서버 appliance/appliance.js) — 노랑은 칸 색만 '주의' 와 같고 글자로 가른다.
const AP_COLOR = { green: ['t-ok', '정상'], yellow: ['t-warn', '경고'], orange: ['t-warn', '성능 저하'], red: ['t-bad', '심각'], gray: ['t-off', '모름'] };
const JOB_TEXT = { SUCCEEDED: '성공', FAILED: '실패', RUNNING: '진행 중', PENDING: '대기', BLOCKED: '막힘' };
/** vCenter 어플라이언스 — 항목별 색(관리 화면 5480 과 같은 판정) · 파일 백업. 엣지 0.15.0+ 가 10분마다 읽는다. */
function ApplianceStrip({ a }) {
  if (!a) return null;
  const b = a.backup;
  const days = (t) => (t ? Math.max(0, Math.floor((Date.now() - t) / DAY)) : null);
  return (
    <div className="card cmp-ds cmp-ap">
      <div className="cmp-ds-h"><b>vCenter 어플라이언스</b>
        <span className="muted small">{a.error ? `못 읽음 — ${a.error}` : `읽은 때 ${fmtTime(a.readAt)}`}{a.denied.length ? ` · 권한 없음: ${a.denied.map((k) => (k === 'backupJobs' ? '백업 작업' : k === 'backupSchedules' ? '백업 일정' : k)).join(', ')}` : ''}</span></div>
      {a.health && (
        <div className="cmp-ap-row">
          {a.health.map((h) => {
            // 업데이트 패키지는 색이 '업데이트가 있는지' 를 뜻한다 — 성능 저하로 읽지 않게 글자를 바꾼다.
            const [cls, text0] = AP_COLOR[h.color] || ['t-off', '—'];
            const text = h.key === 'softwarePackages' && h.color && h.color !== 'gray' ? (h.color === 'green' ? '최신' : '업데이트 있음') : text0;
            return <span key={h.key} className={`cmp-ap-item ${h.key === 'softwarePackages' ? '' : h.color === 'red' ? 'bad' : h.color === 'orange' ? 'warn' : ''}`}><span className={`cmp-sq ${cls}`} aria-hidden="true" />{h.label} <b>{text}</b></span>;
          })}
        </div>
      )}
      {a.health && ['yellow', 'orange'].includes(a.health.find((h) => h.key === 'system')?.color)
        && a.health.every((h) => h.key === 'system' || h.key === 'softwarePackages' || h.color === 'green' || h.color === null)
        && <p className="muted small" style={{ margin: '4px 0 0' }}>시스템 전체 색은 업데이트 패키지가 있는 것만으로도 바뀝니다 — 다른 항목은 정상입니다.</p>}
      {b && (
        <p className="small" style={{ margin: '6px 0 0' }}>
          파일 백업: {b.schedules === null ? '일정 모름' : b.schedules ? `켜진 일정 ${b.schedules}` : <span className="warn-text-inline">켜진 일정 없음</span>}
          {b.last && <> · 마지막 작업 <span className={b.last.status === 'FAILED' ? 'bad-text' : ''}>{JOB_TEXT[b.last.status] || '—'}</span>{(b.last.endAt || b.last.startAt) && ` ${fmtTime(b.last.endAt || b.last.startAt)}`}</>}
          {' · '}마지막 성공 {b.lastSuccessAt ? <span className={days(b.lastSuccessAt) > b.staleDays ? 'warn-text-inline' : ''}>{days(b.lastSuccessAt)}일 전</span> : '기록 없음'}
        </p>
      )}
    </div>
  );
}

const DS_SHOW = 8;
/** vCenter 데이터스토어 — 사용률 높은 순 칸. 누르면 그 데이터스토어를 쓰는 VM 만 밝게(VM 목록의 ds_keys, 엣지 0.9.0+). */
function DatastoreStrip({ list, pct, focus, onFocus }) {
  const [all, setAll] = useState(false);
  if (!list?.length) return null;
  const shown = all ? list : list.slice(0, DS_SHOW);
  const known = list.some((d) => d.vms !== null);
  return (
    <div className="card cmp-ds">
      <div className="cmp-ds-h"><b>데이터스토어 {list.length}</b>
        <span className="muted small">{known ? '칸을 누르면 추이와 그 데이터스토어를 쓰는 VM 을 봅니다(VM 칸도 밝아짐)' : '칸을 누르면 추이를 봅니다 · VM 이 어느 데이터스토어를 쓰는지는 엣지 0.9.0 이상이 보냅니다'}</span>
        <span className="grow" />{list.length > DS_SHOW && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `모두 보기(${list.length})`}</button>}</div>
      <div className="cmp-ds-grid">
        {shown.map((d) => {
          const bad = d.accessible === false && d.maintenance !== 'inMaintenance';
          const hot = !bad && d.usedPct !== null && d.usedPct >= pct;
          const on = focus === d.key;
          return (
            <button key={d.key} type="button" className={`cmp-ds-tile ${on ? 'on' : ''} ${bad ? 'bad' : hot ? 'hot' : ''}`} aria-pressed={on}
              onClick={() => onFocus(on ? null : d.key)} title={`${d.name}${d.type ? ` · ${d.type}` : ''}${d.provisionedPct !== null ? ` · 씬 프로비저닝 다 쓰면 ${d.provisionedPct}%` : ''}`}>
              <span className="cmp-ds-name">{d.name}</span>
              <span className="cmp-bar"><span style={{ width: `${Math.min(100, d.usedPct ?? 0)}%` }} className={hot || bad ? 'hot' : ''} /></span>
              <span className="small">{bad ? <b className="bad-text">접근 불가</b> : <b>{pctText(d.usedPct)}</b>}{d.capacityGb ? <span className="muted"> / {d.capacityGb >= 1024 ? `${Math.round(d.capacityGb / 102.4) / 10}TB` : `${Math.round(d.capacityGb)}GB`}</span> : null}</span>
              <span className="muted small">VM {d.vms ?? '—'}{d.daysToFull !== null && d.daysToFull <= 90 ? <span className="warn-text-inline"> · 약 {Math.max(0, Math.round(d.daysToFull))}일 뒤 가득</span> : ''}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

const NET_SHOW = 12;
/** VM 자원 제한(엣지 0.24.0+, 서버 vms.js limitOf) — -1 = 없음. 메모리 제한이 설정 메모리 이상이면 실제로 걸리지 않으므로 회색. */
function LimitText({ vm }) {
  const mem = vm.memLimitMb === null ? '메모리 모름' : vm.memLimitMb < 0 ? '메모리 없음' : `메모리 ${gb(vm.memLimitMb)}`;
  const cpu = vm.cpuLimitMhz === null ? 'CPU 모름' : vm.cpuLimitMhz < 0 ? 'CPU 없음' : `CPU ${n0(vm.cpuLimitMhz)} MHz`;
  return vm.limit ? <span className="warn-text-inline" title="제한(limit)은 호스트에 여유가 있어도 그 위를 쓰지 못하게 합니다 — 메모리는 벌룬·스왑, CPU 는 준비 대기">{mem} · {cpu}</span>
    : <span className="muted">{mem} · {cpu}</span>;
}
/** 네트워크 하나의 VLAN 번호 하나(태그 VLAN 1~4094) — 트렁크·PVLAN·태그 없음·호스트마다 다름은 null(VLAN 으로 VM 찾기 링크를 내지 않음) */
const vlanOf = (x) => {
  if (x?.dvpg) return x.dvpg.vlan?.type === 'vlan' && x.dvpg.vlan.id > 0 ? x.dvpg.vlan.id : null;
  return x?.vlans?.length === 1 && x.vlans[0] > 0 && x.vlans[0] < 4095 ? x.vlans[0] : null;
};
/** 네트워크 칩의 VLAN 글 — 분산 포트그룹(엣지 0.23.0, 서버 hostnet/dvpg.js vlanText) 먼저, 아니면 표준 포트그룹(호스트마다 다르면 주황). */
function NetVlan({ x }) {
  if (x.dvpg?.vlanText) return <span className="muted">{x.dvpg.vlanText}</span>;
  if (x.vlans) return <span className={x.vlans.length > 1 ? 'warn-text-inline' : 'muted'}>VLAN {x.vlans.join('·')}</span>;
  return null;
}
const netTitle = (x) => [x.name, `VM ${x.vms}대(켜짐 ${x.vmsOn})`, `호스트 ${x.hosts}대`,
  x.dvpg ? `분산 포트그룹${x.dvpg.dvs ? ` · 스위치 ${x.dvpg.dvs}` : ''}${x.dvpg.vlanText ? ` · ${x.dvpg.vlanText}` : ''}${x.dvpg.secOpen.length ? ` · 허용: ${x.dvpg.secOpen.join('·')}` : ''}` : '',
  !x.dvpg && x.vlans ? `표준 포트그룹 VLAN ${x.vlans.join('·')}${x.vlans.length > 1 ? '(호스트마다 다름)' : ''}` : ''].filter(Boolean).join(' · ');
const NET_NONE = '\u0000none'; // '켜졌는데 네트워크 없음' 고르기 — 네트워크 이름에는 제어 문자가 없어 겹치지 않는다(서버 NET_RE)
const netHit = (m, f) => (f === NET_NONE ? m.power === 'on' && Array.isArray(m.nets) && !m.nets.length : (m.nets || []).includes(f));
/** vCenter 네트워크(포트그룹) — VM 많은 순 칩. 누르면 그 네트워크에 붙은 VM 만 밝게(VM 목록의 nets, 엣지 0.17.0+). 서버 vms/networks.js networkSummary. */
function NetworkStrip({ n, focus, onFocus }) {
  const [all, setAll] = useState(false);
  if (!n) return null;
  const shown = all ? n.list : n.list.slice(0, NET_SHOW);
  return (
    <div className="card cmp-ds">
      <div className="cmp-ds-h"><b>네트워크 {n.count}</b>
        <span className="muted small">칩을 누르면 그 포트그룹에 붙은 VM 만 밝아지고 걸린 서비스·호스트를 봅니다{n.known < n.total ? ` · VM ${n.total - n.known}대는 모름(엣지 0.17.0 미만)` : ''}{n.dvpgKnown ? '' : ' · 분산 포트그룹 VLAN 은 엣지 0.23.0 부터'}</span>
        <span className="grow" />{n.list.length > NET_SHOW && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `모두 보기(${n.count})`}</button>}</div>
      <div className="cmp-nets">
        {shown.map((x) => (
          <button key={x.name} type="button" className={`cmp-chip ${focus === x.name ? 'on' : ''}`} aria-pressed={focus === x.name} onClick={() => onFocus(focus === x.name ? null : x.name)}
            title={netTitle(x)}>
            <span className="cmp-net-name">{x.name}</span><NetVlan x={x} />{x.dvpg?.secOpen.length > 0 && <span className="warn-text-inline">보안 허용</span>} <span className="muted">{x.vms}</span>
          </button>
        ))}
        {n.noneOn > 0 && (
          <button type="button" className={`cmp-chip ${focus === NET_NONE ? 'on' : ''}`} aria-pressed={focus === NET_NONE} onClick={() => onFocus(focus === NET_NONE ? null : NET_NONE)} title="켜져 있는데 붙은 네트워크가 없는 VM — 일부러 떼어 둔 VM 이 아니면 확인">
            <span className="warn-text-inline">켜졌는데 네트워크 없음</span> <span className="muted">{n.noneOn}</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** 네트워크 한 곳 — 붙은 VM·호스트·서비스(이 포트그룹·VLAN 에 문제가 생기면 걸리는 것). 화면의 VM 칸(nets)에서 계산한다. */
function NetworkPanel({ name, info, vms, services, onClear, onPick }) {
  const [all, setAll] = useState(false);
  const none = name === NET_NONE;
  const on = vms.filter((x) => x.vm.power === 'on').length;
  const hosts = new Map();
  for (const x of vms) hosts.set(x.host, (hosts.get(x.host) || 0) + 1);
  const svc = new Map();
  for (const x of vms) if (x.vm.svc !== null && x.vm.svc !== undefined) svc.set(x.vm.svc, (svc.get(x.vm.svc) || 0) + 1);
  const svcRows = [...svc].map(([id, c]) => ({ id, c, name: services.find((s) => s.id === id)?.name || `서비스 ${id}` })).sort((a, b) => b.c - a.c);
  const shown = all ? vms : vms.slice(0, DS_VM_SHOW);
  return (
    <div className="card trendp">
      <div className="cmp-side-h"><h3>{none ? '켜졌는데 네트워크 없음' : name} <span className="muted small">{none ? 'VM' : '네트워크'}</span></h3><span className="grow" /><button type="button" className="link-btn small" onClick={onClear}>닫기</button></div>
      <div className="wi-kpi"><b>VM {vms.length}</b><span className="small muted">켜짐 {on} · 호스트 {hosts.size}대{svcRows.length ? ` · 서비스 ${svcRows.length}` : ''}</span></div>
      {info?.dvpg && (
        <dl className="kv small net-kv">
          <dt>종류</dt><dd>분산 포트그룹{info.dvpg.dvs ? ` · 스위치 ${info.dvpg.dvs}` : ''}</dd>
          <dt>VLAN</dt><dd>{info.dvpg.vlanText || <span className="muted">모름</span>}{info.dvpg.vlan?.type === 'trunk' && <span className="muted"> — VM 이 직접 VLAN 태그를 붙입니다(게스트 태깅)</span>}{info.dvpg.vlan?.type === 'pvlan' && <span className="muted"> — 사설 VLAN(같은 기본 VLAN 안에서 격리)</span>}</dd>
          <dt>보안 정책</dt><dd>{!info.dvpg.secKnown ? <span className="muted">모름</span> : info.dvpg.secOpen.length
            ? <><span className="warn-text-inline">{info.dvpg.secOpen.join('·')} 허용</span><span className="muted"> — 보안 구성 가이드는 셋 다 거부를 권합니다(중첩 ESXi·네트워크 장비 VM 이면 일부러 허용했을 수 있음)</span></>
            : <span className="good-text">무차별 모드·위조 전송·MAC 주소 변경 모두 거부</span>}</dd>
        </dl>
      )}
      {!info?.dvpg && info?.vlans && (
        <dl className="kv small net-kv">
          <dt>종류</dt><dd>표준 포트그룹(호스트마다 따로 만듦)</dd>
          <dt>VLAN</dt><dd>{info.vlans.join('·')}{info.vlans.length > 1 && <span className="warn-text-inline"> — 호스트마다 다릅니다(옮기면 다른 VLAN 에 붙음)</span>}{info.vlans.includes(4095) && <span className="muted"> — 4095 는 모든 VLAN(게스트 태깅)</span>}</dd>
        </dl>
      )}
      {none ? <p className="small" style={{ margin: '0 0 6px' }}>vNIC 이 없거나 연결되지 않은 켜진 VM 입니다. 일부러 떼어 둔 VM(격리·복구용)이 아니면 확인하세요.</p>
        : <p className="small muted" style={{ margin: '0 0 6px' }}>이 포트그룹(또는 그 VLAN·업링크)에 문제가 생기면 아래 VM·서비스가 함께 걸립니다.</p>}
      {svcRows.length > 0 && (
        <>
          <h4 className="wi-h4">걸린 서비스</h4>
          <div className="chips">{svcRows.map((x) => <a key={x.id} className="badge" href={`#/compute/services${q({ svc: x.id })}`}>{x.name} <span className="muted">{x.c}</span></a>)}</div>
        </>
      )}
      <h4 className="wi-h4">호스트 <span className="muted small">VM 많은 순</span></h4>
      <div className="chips">{[...hosts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([h, c]) => <span key={h} className="badge">{h} <span className="muted">{c}</span></span>)}</div>
      <h4 className="wi-h4">VM</h4>
      <ul className="ds-vms small">
        {shown.map(({ vm, host }) => (
          <li key={vm.key}><span className={`cmp-sq t-${vm.tone}`} aria-hidden="true" /><button type="button" className="link-btn" onClick={() => onPick(vm.key)}>{vm.name}</button>
            <span className="muted">{host}{vm.power !== 'on' ? ' · 꺼짐' : ''}{vm.ip ? ` · ${vm.ip}` : ''}</span></li>
        ))}
      </ul>
      {vms.length > DS_VM_SHOW && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `모두 보기(${vms.length})`}</button>}
      {!none && (
        <div className="actions" style={{ marginTop: 10, flexWrap: 'wrap' }}>
          <a className="btn" href={`#/compute/vms${q({ net: name })}`}>모든 vCenter 에서 이 이름 찾기</a>
          {vlanOf(info) !== null && <a className="btn" href={`#/compute/vms${q({ vlan: vlanOf(info) })}`} title="이름이 달라도 같은 VLAN 을 쓰는 분산·표준 포트그룹의 VM — 이 VLAN(스위치·게이트웨이)에 문제가 생기면 함께 걸림">VLAN {vlanOf(info)} 의 VM 모두</a>}
        </div>
      )}
    </div>
  );
}

const tbText = (g) => (g === null || g === undefined ? '—' : g >= 1024 ? `${Math.round(g / 102.4) / 10}TB` : `${Math.round(g)}GB`);
const DS_VM_SHOW = 12;
/** 데이터스토어 한 곳 — 하루 최고 사용률 추이(+ 가득 참 추정선)·용량·쓰는 VM. 추이는 서버 datastore/datastores.js datastoreTrend, VM 은 화면의 VM 칸(ds)에서. */
function DatastorePanel({ vcId, ds, pct, vms, onClear, onPick }) {
  const [days, setDays] = useState(30);
  const [d, err] = useLoad(`/api/compute/vcenters/${vcId}/datastore-trend${q({ ds: ds.key, days })}`);
  const [hover, setHover] = useState(null);
  const [all, setAll] = useState(false);
  const ok = d && d.days === days;
  const f = ok ? d.forecast : null;
  const vals = ok ? d.points.flatMap((p) => [p.usedPct, p.proj]).filter((v) => typeof v === 'number') : [];
  const yMax = trendMax(vals);
  const bad = ds.accessible === false && ds.maintenance !== 'inMaintenance';
  const now = ok ? lastOf(d.points, 'usedPct') : null;
  const shown = all ? vms : vms.slice(0, DS_VM_SHOW);
  const on = vms.filter((x) => x.vm.power === 'on').length;
  return (
    <div className="card trendp">
      <div className="cmp-side-h"><h3>{ds.name} <span className="muted small">{ds.type || '데이터스토어'}</span></h3><span className="grow" /><button type="button" className="link-btn small" onClick={onClear}>닫기</button></div>
      <div className="wi-kpi">
        {bad ? <b className="bad-text">접근 불가</b> : <b>{pctText(ds.usedPct)}</b>}
        <span className="small muted">{tbText(ds.capacityGb)} 중 남은 {tbText(ds.freeGb)}{ds.provisionedPct !== null && <> · 씬 프로비저닝 다 쓰면 <span className={ds.provisionedPct > 100 ? 'warn-text-inline' : ''}>{ds.provisionedPct}%</span></>}</span>
      </div>
      {f && <p className="small" style={{ margin: '0 0 6px' }}>지금 추세면 <b>{f.daysToFull < 1 ? '하루 안' : `약 ${runway(f.daysToFull)} 뒤`}</b> 가득 — 하루 +{f.slopePerDay}%p(최근 30일 직선 · 추정)</p>}
      <span className="seg" role="group" aria-label="기간" style={{ margin: '2px 0 8px' }}>
        {TREND_SPAN.map((n) => <button key={n} type="button" className={days === n ? 'on' : ''} aria-pressed={days === n} onClick={() => { setDays(n); setHover(null); }}>{n}일</button>)}
      </span>
      <ErrorBox error={err} />
      {!ok ? !err && <div className="muted small">불러오는 중…</div> : (
        <TrendChart title="사용률 — 그날 최고" points={d.points} valueKey="usedPct" projKey={f ? 'proj' : null} threshold={pct} yMax={yMax} resolutionSec={86400}
          hover={hover} onHover={setHover} valueLabel="그날 최고" gap={2} summary={now === null ? '—' : <>마지막 <b>{now}%</b></>} />
      )}
      <h4 className="wi-h4">쓰는 VM {ds.vms === null ? '' : <span className="muted small">{vms.length}대 · 켜짐 {on}</span>}</h4>
      {ds.vms === null ? <p className="muted small" style={{ margin: 0 }}>VM 이 어느 데이터스토어를 쓰는지는 엣지 0.9.0 이상이 보냅니다.</p>
        : !vms.length ? <p className="muted small" style={{ margin: 0 }}>이 데이터스토어를 쓰는 VM 이 없습니다.</p> : (
          <>
            <ul className="ds-vms small">
              {shown.map(({ vm, host }) => (
                <li key={vm.key}><span className={`cmp-sq t-${vm.tone}`} aria-hidden="true" /><button type="button" className="link-btn" onClick={() => onPick(vm.key)}>{vm.name}</button>
                  <span className="muted">{host}{vm.power !== 'on' ? ' · 꺼짐' : ''}</span></li>
              ))}
            </ul>
            {vms.length > DS_VM_SHOW && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `모두 보기(${vms.length})`}</button>}
          </>
        )}
      <p className="muted small" style={{ margin: '8px 0 0' }}>선 = 그날 가장 높았던 사용률(vCenter 보고), 주황 점선 = 경고 {pct}%{f && ', 옅은 파란 점선 = 지금 추세가 이어질 때(추정)'}. 정리·확장 같은 계단식 변화는 맞추지 못합니다.</p>
    </div>
  );
}

/** 사용률 전→후 막대 — 바뀌지 않은 호스트는 지금 값만. */
function ShiftBar({ name, before, after, eligible }) {
  const changed = before !== null && after !== null && after !== before;
  const v = after ?? before;
  const tone = v === null ? 'off' : v >= 90 ? 'bad' : v >= 70 ? 'warn' : 'ok';
  return (
    <div className="wi-bar">
      <span className="small">{name}{!eligible && <span className="muted"> · 받지 않음(유지보수·장애·끊김)</span>} {before === null ? <span className="muted">—</span> : changed ? <>{before}% → <b className={`wi-${tone}`}>{after}%</b></> : <b>{before}%</b>}</span>
      <span className="wi-track" aria-hidden="true"><i className={`wi-after t-${tone}`} style={{ width: `${Math.min(100, v ?? 0)}%` }} />{changed && <i className="wi-before" style={{ left: `calc(${Math.min(100, before)}% - 1px)` }} title="지금" />}</span>
    </div>
  );
}

const TREND_SPAN = [30, 90];
// 축 상한 — 100% 선 위에 여유를 두고 20 단위로(눈금이 0·60·120 처럼 떨어지게). 넘는 값·추정선이 있으면 그만큼 늘린다.
const trendMax = (vals) => Math.max(120, Math.ceil((Math.max(100, ...vals) * 1.05) / 20) * 20);
const lastOf = (points, k) => { for (let i = points.length - 1; i >= 0; i -= 1) if (points[i][k] !== null && points[i][k] !== undefined) return points[i][k]; return null; };
/** 클러스터 1대 장애 시 사용률(N+1) 하루 최고값 추이 + 바닥나는 날 추정선(점선) — 서버 cluster/forecast.js clusterTrend. 축은 그래프마다 하나(메모리·CPU 따로). */
function TrendPanel({ vcId, cluster, onClear }) {
  const [days, setDays] = useState(30);
  const [d, err] = useLoad(`/api/compute/vcenters/${vcId}/cluster-trend${q({ cluster: cluster.key, days })}`);
  const [hover, setHover] = useState(null);
  const ok = d && d.days === days;
  const f = ok ? d.forecast : null;
  const vals = ok ? d.points.flatMap((p) => [p.cpuN1, p.memN1, p.cpuProj, p.memProj]).filter((v) => typeof v === 'number') : [];
  const yMax = trendMax(vals);
  const recorded = ok ? d.points.filter((p) => p.cpuN1 !== null || p.memN1 !== null).length : 0;
  const chart = (res, title) => {
    const now = lastOf(d.points, `${res}N1`);
    return (
      <TrendChart title={title} points={d.points} valueKey={`${res}N1`} projKey={f?.resource === res ? `${res}Proj` : null} threshold={100} yMax={yMax} resolutionSec={86400}
        hover={hover} onHover={setHover} valueLabel="그날 최고" gap={2} summary={now === null ? '—' : <>마지막 <b>{now}%</b></>} />
    );
  };
  return (
    <div className="card trendp">
      <div className="cmp-side-h"><h3>{cluster.name} <span className="muted small">1대 장애 시 추이</span></h3><span className="grow" /><button type="button" className="link-btn small" onClick={onClear}>닫기</button></div>
      <span className="seg" role="group" aria-label="기간" style={{ margin: '4px 0 8px' }}>
        {TREND_SPAN.map((n) => <button key={n} type="button" className={days === n ? 'on' : ''} aria-pressed={days === n} onClick={() => { setDays(n); setHover(null); }}>{n}일</button>)}
      </span>
      <ErrorBox error={err} />
      {!ok ? !err && <div className="muted small">불러오는 중…</div> : (
        <>
          <div className="wi-kpi">
            {f ? <><b>약 {runway(f.daysToFull)} 뒤</b><span className="small muted">호스트 1대 장애 시 {BAL_METRIC[f.resource]} 100% — 지금 {f.current}%, 하루 +{f.slopePerDay}%p(최근 30일 직선 · 추정)</span></>
              : <><b>{recorded ? '바닥날 추세 없음' : '기록 없음'}</b><span className="small muted">{recorded ? '최근 30일 하루 최고값이 꾸준히 늘지 않아(직선이 맞지 않거나 줄어듦) 바닥나는 날을 추정하지 않습니다.' : '이 기간에 받은 하루 기록이 없습니다(엣지가 클러스터를 보고하면 하루에 한 점씩 쌓입니다).'}</span></>}
          </div>
          {chart('mem', '메모리 — 1대 장애 시')}
          {chart('cpu', 'CPU — 1대 장애 시')}
          <p className="muted small" style={{ margin: '8px 0 0' }}>선 = 그날 가장 높았던 1대 장애 시 사용률(일하는 호스트 사용량 합 ÷ 가장 큰 호스트를 뺀 용량), 주황 점선 = 100%{f && ', 옅은 파란 점선 = 지금 추세가 이어질 때(추정)'}. 이관·정리 같은 계단식 변화는 맞추지 못합니다.</p>
        </>
      )}
    </div>
  );
}

/** 클러스터 쏠림 줄이기 — 서버(compute/rebalance.js)가 고른 이동안 · 안내 · PowerCLI 초안(복사만). 포탈은 VM 을 옮기지 않는다. */
function BalancePanel({ vcId, cluster, onClear, onPick }) {
  const [metric, setMetric] = useState(cluster.balance?.metric || 'cpu');
  const [d, err] = useLoad(`/api/compute/vcenters/${vcId}/balance${q({ cluster: cluster.key, metric })}`);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState(null);
  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); setMsg('복사했습니다.'); } catch { setOpen(true); setMsg('복사하지 못했습니다 — 아래에서 직접 고르세요.'); }
  };
  const loadText = (m) => (m.unit === 'MHz' ? `${(m.load / 1000).toFixed(1)} GHz` : gb(m.load));
  return (
    <div className="card wi bal">
      <div className="cmp-side-h"><h3>{cluster.name} 쏠림 줄이기</h3><span className="grow" /><button type="button" className="link-btn small" onClick={onClear}>닫기</button></div>
      <span className="seg" role="group" aria-label="볼 지표" style={{ margin: '4px 0 8px' }}>
        {['cpu', 'mem'].map((k) => <button key={k} type="button" className={metric === k ? 'on' : ''} aria-pressed={metric === k} onClick={() => { setMetric(k); setOpen(false); setMsg(null); }}>{BAL_METRIC[k]}</button>)}
      </span>
      <ErrorBox error={err} />
      {!d || d.metric !== metric ? !err && <div className="muted small">계산 중…</div> : (
        <>
          <div className="wi-kpi"><b>{d.spreadBefore === null ? '—' : `${d.spreadBefore}%p`}{d.moves.length > 0 && ` → ${d.spreadAfter}%p`}</b>
            <span className="small muted">호스트 간 {BAL_METRIC[d.metric]} 사용률 차이(가장 높은 곳 − 가장 낮은 곳){d.moves.length > 0 && ` · VM ${d.moves.length}대를 옮기면(추정)`}</span></div>
          {d.hosts.map((h) => <ShiftBar key={h.name} {...h} />)}
          {d.moves.length > 0 && (
            <>
              <h4 className="wi-h4">옮길 VM</h4>
              <ul className="spread-moves small">
                {d.moves.map((m) => (
                  <li key={m.vmKey}>
                    <button type="button" className="link-btn" onClick={() => onPick(m.vmKey)}>{m.vm}</button>
                    <span className="muted" aria-hidden="true">→</span><b>{m.to}</b>
                    <span className="muted" title={`${m.from} ${m.fromPct[0]}→${m.fromPct[1]}% · ${m.to} ${m.toPct[0]}→${m.toPct[1]}%`}>{loadText(m)} · {m.from} 에서</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {d.notes.map((n, i) => <div key={i} className="cmp-check"><span className="cmp-dot l-warn" aria-hidden="true" /><span className="small">{n}</span></div>)}
          {d.powercli && (
            <div className="spread-act">
              <button type="button" onClick={() => copy(d.powercli)}>PowerCLI 초안 복사</button>
              <button type="button" className="link-btn small" onClick={() => setOpen(!open)}>{open ? '초안 접기' : '초안 보기'}</button>
              {msg && <span className="small muted" role="status">{msg}</span>}
            </div>
          )}
          {open && d.powercli && <pre className="spread-code">{d.powercli}</pre>}
          <p className="muted small" style={{ margin: '8px 0 0' }}>추정 — 호스트 사용량(vCenter 보고)과 VM 마지막 사용률 표본으로 셌습니다. {d.metric === 'cpu' ? 'CPU 부하 = 표본 × vCPU × 코어 속도' : '메모리 부하 = VM 설정 메모리(보수적)'}. 받는 호스트는 옮긴 뒤 메모리 90% 이하. 두 값은 같은 때가 아니고 DRS 규칙·예약은 보지 않습니다. 포탈은 VM 을 옮기지 않습니다.</p>
        </>
      )}
    </div>
  );
}

function VmDetail({ vm, host, cluster, services, vcId }) {
  const svc = services.find((x) => x.id === vm.svc);
  const snapDays = vm.oldestSnapshotAt ? Math.floor((Date.now() - vm.oldestSnapshotAt) / DAY) : null;
  return (
    <>
      <div className="cmp-side-h"><span className={`cmp-sq t-${vm.tone}`} aria-hidden="true" /><h3>{vm.name}</h3></div>
      <p className="muted small">{cluster} › {host}</p>
      <dl className="cmp-dl">
        <dt>서비스</dt><dd>{svc ? <a href={`#/compute/services${q({ svc: svc.id })}`}>{svc.name}</a> : <span className="muted">없음</span>}</dd>
        <dt>상태</dt><dd>{vm.power === 'on' ? '켜짐' : vm.power === 'off' ? `꺼짐${vm.powerSince ? ` · ${Math.floor((Date.now() - vm.powerSince) / DAY)}일째(본 때부터)` : ''}` : vm.power || '—'}{vm.status === 'red' ? ' · 빨강 경보' : vm.status === 'yellow' ? ' · 노랑 경보' : ''}</dd>
        <dt>vCPU·메모리</dt><dd>{vm.cpu ?? '—'} vCPU · {gb(vm.memMb)}</dd>
        {(vm.cpuPct !== null || vm.memPct !== null) && <><dt>사용률(마지막 표본)</dt><dd>CPU {pctText(vm.cpuPct)} · 활성 메모리 {pctText(vm.memPct)}</dd></>}
        {(vm.balloonMb > 0 || vm.swapMb > 0) && <><dt>메모리 회수</dt><dd className="warn-text-inline">{[vm.balloonMb > 0 && `벌룬 ${mbText(vm.balloonMb)}`, vm.swapMb > 0 && `호스트 스왑 ${mbText(vm.swapMb)}`].filter(Boolean).join(' · ')}</dd></>}
        <dt>게스트 OS</dt><dd>{vm.guestOs || '—'}</dd>
        <dt>IP</dt><dd>{vm.ip || '—'}</dd>
        {vm.nets && <><dt>네트워크</dt><dd>{vm.nets.length ? vm.nets.join(', ') : <span className={vm.power === 'on' ? 'warn-text-inline' : 'muted'}>없음</span>}</dd></>}
        <dt>스냅숏</dt><dd>{vm.snapshots ? `${vm.snapshots}개${snapDays !== null ? ` · 가장 오래된 것 ${snapDays}일` : ''}` : '없음'}</dd>
        <dt>점검</dt><dd>{vm.flags.length ? <span className="chips">{vm.flags.map((f) => <span key={f} className={`badge ${SOFT_FLAGS.has(f) ? '' : 'warn'}`}>{FLAG_LABEL[f] || f}</span>)}</span> : <span className="good-text">이상 없음</span>}</dd>
      </dl>
      <div className="actions" style={{ marginTop: 10 }}><a className="btn primary" href={`#/compute/vm${q({ vc: vcId, key: vm.key })}`}>자세히</a><a className="btn" href={`#/compute/vms${q({ q: vm.name })}`}>VM 목록에서 보기</a></div>
    </>
  );
}

const FLEET_SHOW = 4;
const CONN_TEXT = { connected: '연결됨', disconnected: '연결 끊김(호스트)', orphaned: '고아(호스트에 없음)', inaccessible: '접근 불가(구성 파일)', invalid: '잘못됨(구성 오류)' };
const SERVER_KINDS = new Set(['hw', 'host', 'sensor', 'secure', 'reboot', 'nic', 'storpath', 'pgdrift', 'memreclaim']); // 한 서버로 데려가는 볼 것
const FLEET_ACT = { balance: '이동안', runway: '추이', n1: '추이', ds: '데이터스토어', hw: '물리 서버', host: '물리 서버', secure: '물리 서버', reboot: '물리 서버', nic: '물리 서버', storpath: '물리 서버', sensor: '물리 서버', pgdrift: '물리 서버', memreclaim: '물리 서버', vmconn: 'VM 목록', dvpgsec: '네트워크' };
const VM_LIST_KINDS = { vmconn: 'conn' }; // VM 목록(점검 항목)으로 데려가는 볼 것
/** vCenter 전체에서 볼 것 — 문제·주의만(서버 compute.js fleetChecks, '이 vCenter 에서 볼 것' 과 같은 판정). 줄을 누르면 그 vCenter 의 그 자리(패널)로. */
function FleetChecks({ corpId, cur, vcCount, onOpen }) {
  const [d, err] = useLoad(`/api/compute/checks${q({ corpId })}`);
  const [open, setOpen] = useState(false);
  if (err || !d) return null; // 보조 정보 — 못 불러와도 아래 vCenter 화면은 그대로
  if (!d.total) return <div className="card cmp-fleet ok"><span className="cmp-dot l-ok" aria-hidden="true" /><span className="small">vCenter {vcCount}곳 모두 클러스터 여유·HA·과할당·쏠림·데이터스토어·호스트 상태에 문제·주의가 없습니다.</span></div>;
  const shown = open ? d.items : d.items.slice(0, FLEET_SHOW);
  return (
    <div className="card cmp-fleet">
      <div className="cmp-fleet-h"><b>vCenter 전체에서 볼 것</b>
        {d.counts.bad > 0 && <span className="badge bad">문제 {d.counts.bad}</span>}
        {d.counts.warn > 0 && <span className="badge warn">주의 {d.counts.warn}</span>}
        <span className="muted small">vCenter {d.vcenters.length}/{vcCount}곳 · 나쁜 것 먼저</span>
        <span className="grow" />
        {d.items.length > FLEET_SHOW && <button type="button" className="link-btn small" onClick={() => setOpen(!open)}>{open ? '접기' : `모두 보기(${d.total})`}</button>}
      </div>
      <ul className="cmp-fleet-list">
        {shown.map((k, i) => (
          <li key={i}>
            <button type="button" className={`cmp-fleet-row ${String(k.vcenterId) === cur ? 'here' : ''}`} onClick={() => onOpen(k)}>
              <span className={`cmp-dot l-${k.level}`} aria-hidden="true" />
              <span className="cmp-fleet-vc">{k.corpCode} › {k.vcenterName}</span>
              <span className="cmp-fleet-t small">{k.text}</span>
              <span className="cmp-fleet-go small">{FLEET_ACT[k.kind] && (!SERVER_KINDS.has(k.kind) || k.deviceId) ? `${FLEET_ACT[k.kind]} ›` : '열기 ›'}</span>
            </button>
          </li>
        ))}
      </ul>
      {open && d.truncated && <p className="muted small" style={{ margin: '4px 0 0' }}>앞 {d.items.length}줄만 보입니다(전체 {d.total}).</p>}
    </div>
  );
}

function VirtualTab({ corpId, vcId, initialOut, initialBal, initialTrend, initialDs, initialNet, onPick, onGo }) {
  const [list, listErr] = useLoad(`/api/compute/vcenters${q({ corpId })}`);
  const vcs = list?.vcenters || [];
  const cur = vcId && vcs.some((v) => String(v.id) === String(vcId)) ? vcId : vcs[0]?.id ? String(vcs[0].id) : '';
  const [d, err] = useLoad(cur ? `/api/compute/vcenters/${cur}` : null);
  const [focus, setFocus] = useState(null);
  const [mode, setMode] = useState('tone'); // VM 색: tone(상태) · svc(서비스) · cpu · mem(마지막 사용률 표본)
  const [picked, setPicked] = useState(null);
  const [outHosts, setOutHosts] = useState([]);
  const [balKey, setBalKey] = useState(null); // 쏠림 줄이기 패널을 연 클러스터 key
  const [trendKey, setTrendKey] = useState(null); // 1대 장애 시 추이 패널을 연 클러스터 key
  const [dsFocus, setDsFocus] = useState(null); // 비출 데이터스토어 key
  const [netFocus, setNetFocus] = useState(null); // 비출 네트워크 이름(또는 NET_NONE)
  // 옆 패널 무엇이든 열리거나 바뀌면(모두 닫힌 처음은 빼고) 좁은 화면에서 옆 패널로 내려 준다
  const opened = [picked, outHosts.join(','), dsFocus, netFocus, trendKey, balKey];
  const sideRef = useReveal(opened.some(Boolean) ? opened.join('|') : null);
  const [find, setFind] = useState('');
  // VM 화면의 '이 호스트를 빼면?'(?out=)·용량 화면의 쏠린 클러스터(?bal=)·여유 추이(?trend=)·데이터스토어(?ds=)·전체 볼 것으로 왔으면
  // 그 vCenter 를 열 때 미리 고른다. vCenter 칩을 누르면 주소에서 이 값들이 빠지므로 다른 vCenter 로 옮겨 붙지 않는다.
  useEffect(() => {
    setPicked(null); setFocus(null);
    const first = cur && cur === String(vcId);
    setOutHosts(first && initialOut ? initialOut.split(',').filter(Boolean).slice(0, 32) : []);
    setBalKey(first && initialBal ? initialBal : null);
    setTrendKey(first && initialTrend ? initialTrend : null);
    setDsFocus(first && initialDs ? initialDs : null);
    setNetFocus(first && initialNet ? initialNet : null);
  }, [cur]); // eslint-disable-line react-hooks/exhaustive-deps
  // 전체 볼 것 한 줄 → 하드웨어·호스트 장애는 물리 서버 화면, 나머지는 그 vCenter 의 그 패널(지금 vCenter 면 주소를 바꾸지 않고 바로)
  const openCheck = (k) => {
    if (SERVER_KINDS.has(k.kind) && k.deviceId) { window.location.hash = `#/compute/server${q({ id: k.deviceId })}`; return; }
    if (VM_LIST_KINDS[k.kind]) { window.location.hash = `#/compute/vms${q({ flag: VM_LIST_KINDS[k.kind] })}`; return; }
    const extra = k.kind === 'balance' ? { bal: k.cluster } : k.kind === 'runway' || k.kind === 'n1' ? { trend: k.cluster } : k.kind === 'ds' ? { ds: k.ds } : k.kind === 'dvpgsec' && k.net ? { net: k.net } : {};
    if (String(k.vcenterId) !== cur) { onGo({ vc: String(k.vcenterId), ...extra }); return; }
    if (extra.bal) setBalKey(extra.bal);
    if (extra.trend) setTrendKey(extra.trend);
    if (extra.ds) setDsFocus(extra.ds);
    if (extra.net) setNetFocus(extra.net);
  };
  const toggleOut = (name) => setOutHosts((xs) => (xs.includes(name) ? xs.filter((x) => x !== name) : [...xs, name].slice(0, 32)));
  const index = useMemo(() => {
    const m = new Map();
    for (const c of d?.clusters || []) for (const h of c.hosts) for (const v of h.vms) m.set(v.key, { vm: v, host: h.name, cluster: c.name });
    return m;
  }, [d]);
  const counts = useMemo(() => {
    const o = { ok: 0, warn: 0, bad: 0, off: 0 };
    for (const { vm } of index.values()) o[vm.tone] += 1;
    return o;
  }, [index]);
  const useCounts = useMemo(() => {
    if (!isUse(mode)) return null;
    const o = { none: 0 }; USE_BUCKETS.forEach((_, i) => { o[i] = 0; });
    for (const { vm } of index.values()) o[bucketOf(useOf(vm, mode))] += 1;
    return o;
  }, [index, mode]);
  if (listErr) return <ErrorBox error={listErr} />;
  if (!list) return <div className="muted">불러오는 중…</div>;
  if (!vcs.length) return <div className="card muted">볼 수 있는 vCenter 가 없습니다. 법인 › 장비에서 vCenter 를 등록하고 엣지가 보고하면 여기 나옵니다.</div>;
  const shown = find ? vcs.filter((v) => v.name.toLowerCase().includes(find.toLowerCase()) || v.corpCode.toLowerCase().includes(find.toLowerCase())) : vcs;
  const sel = picked ? index.get(picked) : null;
  const services = d?.services || [];
  const balCluster = balKey ? d?.clusters.find((c) => c.key === balKey) : null;
  const trendCluster = trendKey ? d?.clusters.find((c) => c.key === trendKey) : null;
  const dsSel = dsFocus ? d?.datastores.find((x) => x.key === dsFocus) : null;
  const dsHi = dsSel && dsSel.vms !== null ? dsFocus : null; // VM 이 쓰는 데이터스토어를 모르면 칸은 비추지 않는다(전부 어두워지는 오해 방지)
  // 네트워크 — VM 이 붙은 네트워크를 아는 vCenter 에서만(모르면 칸을 비추지 않는다)
  const netHi = netFocus && d?.networks ? netFocus : null;
  const netVms = netHi ? [...index.values()].filter((x) => netHit(x.vm, netHi)).sort((a, b) => (a.vm.power === 'on' ? 0 : 1) - (b.vm.power === 'on' ? 0 : 1) || a.vm.name.localeCompare(b.vm.name)) : [];
  const dsVms = dsHi ? [...index.values()].filter((x) => (x.vm.ds || []).includes(dsHi)).sort((a, b) => (a.vm.power === 'on' ? 0 : 1) - (b.vm.power === 'on' ? 0 : 1) || a.vm.name.localeCompare(b.vm.name)) : [];
  return (
    <>
      {vcs.length > 1 && <FleetChecks corpId={corpId} cur={cur} vcCount={vcs.length} onOpen={openCheck} />}
      <HeadroomFinder corpId={corpId} collapsible />
      <div className="cmp-vcs" role="group" aria-label="vCenter 고르기">
        {vcs.length > 12 && <input className="cmp-find" placeholder="vCenter 찾기" value={find} onChange={(e) => setFind(e.target.value)} aria-label="vCenter 찾기" />}
        {shown.map((v) => (
          <button key={v.id} type="button" className={`cmp-vc ${String(v.id) === cur ? 'on' : ''}`} aria-pressed={String(v.id) === cur} onClick={() => onPick(String(v.id))}>
            <b>{v.name}</b>
            <span className="small">{v.corpCode} › {v.datacenterCode} · 호스트 {v.hostsActive === v.hosts ? v.hosts : `${v.hostsActive}/${v.hosts}`} · VM {v.vmListed ? n0(v.vms) : '—'}
              {(v.state === 'down' || v.state === 'stale') && <span className="cmp-flag"> · {STATE_LABEL[v.state]}</span>}
              {v.clusterIssues > 0 && <span className="cmp-flag"> · N+1 문제 {v.clusterIssues}</span>}
              {v.clusterImbalanced > 0 && <span className="cmp-flag"> · 쏠림 {v.clusterImbalanced}</span>}
              {(v.appliance === 'bad' || v.appliance === 'warn') && <span className="cmp-flag"> · 어플라이언스 {v.appliance === 'bad' ? '심각' : '성능 저하'}</span>}</span>
          </button>
        ))}
      </div>
      <ErrorBox error={err} />
      {!d ? !err && <div className="muted">불러오는 중…</div> : (
        <div className="cmp-split">
          <section className="cmp-main">
            <div className="card cmp-legend">
              <span className="seg cmp-mode" role="group" aria-label="VM 색">
                <button type="button" className={mode === 'tone' ? 'on' : ''} aria-pressed={mode === 'tone'} onClick={() => { setMode('tone'); setFocus(null); }}>상태</button>
                <button type="button" className={mode === 'svc' ? 'on' : ''} aria-pressed={mode === 'svc'} onClick={() => { setMode('svc'); setFocus(null); }}>서비스</button>
                <button type="button" className={mode === 'cpu' ? 'on' : ''} aria-pressed={mode === 'cpu'} onClick={() => { setMode('cpu'); setFocus(null); }}>CPU</button>
                <button type="button" className={mode === 'mem' ? 'on' : ''} aria-pressed={mode === 'mem'} onClick={() => { setMode('mem'); setFocus(null); }}>메모리</button>
              </span>
              {isUse(mode) ? (
                <>
                  {USE_BUCKETS.map(([, , color, text], i) => (
                    <button key={i} type="button" className={`cmp-chip ${focus === i ? 'on' : ''}`} aria-pressed={focus === i} onClick={() => setFocus(focus === i ? null : i)}>
                      <span className="cmp-sq" style={{ background: color }} aria-hidden="true" />{text} <span className="muted">{useCounts[i]}</span>
                    </button>
                  ))}
                  <button type="button" className={`cmp-chip ${focus === 'none' ? 'on' : ''}`} aria-pressed={focus === 'none'} onClick={() => setFocus(focus === 'none' ? null : 'none')}>
                    <span className="cmp-sq" style={{ background: USE_NONE }} aria-hidden="true" />표본 없음 <span className="muted">{useCounts.none}</span>
                  </button>
                  <span className="muted small">{mode === 'cpu' ? 'CPU' : '활성 메모리'} 마지막 표본(엣지 0.10.0+, 보통 1시간에 하나) — 꺼진 VM 은 표본 없음</span>
                </>
              ) : mode === 'tone' ? ['ok', 'warn', 'bad', 'off'].map((k) => (
                <button key={k} type="button" className={`cmp-chip ${focus === k ? 'on' : ''}`} aria-pressed={focus === k} onClick={() => setFocus(focus === k ? null : k)}>
                  <span className={`cmp-sq t-${k}`} aria-hidden="true" />{TONE_LABEL[k]} <span className="muted">{counts[k]}</span>
                </button>
              )) : (
                <>
                  {services.map((x) => (
                    <button key={x.id} type="button" className={`cmp-chip ${focus === x.id ? 'on' : ''}`} aria-pressed={focus === x.id} onClick={() => setFocus(focus === x.id ? null : x.id)}>
                      <span className="cmp-sq" style={{ background: svcColor(services, x.id) }} aria-hidden="true" />{x.name} <span className="muted">{x.count}</span>
                    </button>
                  ))}
                  <button type="button" className={`cmp-chip ${focus === 'none' ? 'on' : ''}`} aria-pressed={focus === 'none'} onClick={() => setFocus(focus === 'none' ? null : 'none')}>
                    <span className="cmp-sq" style={{ background: SVC_NONE }} aria-hidden="true" />서비스 없음 <span className="muted">{index.size - services.reduce((a, x) => a + x.count, 0)}</span>
                  </button>
                  {services.length > SVC_COLORS.length && <span className="muted small">넷째부터는 회색 — 칩을 누르면 그 서비스만 밝게</span>}
                </>
              )}
              <span className="grow" />
              <span className="muted small">{d.vmSync ? `VM 목록 ${fmtTime(d.vmSync.reportedAt)}` : 'VM 목록 없음'}</span>
            </div>
            <ApplianceStrip a={d.appliance} />
            <DatastoreStrip list={d.datastores} pct={d.dsPct} focus={dsFocus} onFocus={setDsFocus} />
            <NetworkStrip n={d.networks} focus={netFocus} onFocus={setNetFocus} />
            {!d.clusters.length && <div className="card muted">이 vCenter 에서 클러스터·VM 정보를 아직 받지 못했습니다(엣지 0.5.0 이상이 클러스터를, 0.4.0 이상이 VM 목록을 보냅니다).</div>}
            {d.clusters.map((c) => (
              <div key={c.key ?? 'loose'} className="card cmp-cluster">
                <header>
                  <h3>{c.name} <span className="muted small">{c.key === null ? `호스트 ${c.hostCount}대` : c.activeCount === c.hostCount ? `호스트 ${c.hostCount}대` : `호스트 ${c.activeCount}/${c.hostCount}대 일함`}</span></h3>
                  <ClusterChips c={c} onBalance={setBalKey} balanceOn={balKey === c.key} onTrend={setTrendKey} trendOn={trendKey === c.key} />
                </header>
                <div className="cmp-hosts">
                  {c.hosts.map((h) => <HostCard key={h.name} h={h} focus={focus} dsFocus={dsHi} netFocus={netHi} picked={picked} onPick={setPicked} mode={mode} services={services} isOut={outHosts.includes(h.name)} onOut={toggleOut} />)}
                </div>
              </div>
            ))}
          </section>
          <aside className="cmp-side" ref={sideRef}>
            {dsSel && <DatastorePanel key={`${cur}|${dsSel.key}`} vcId={cur} ds={dsSel} pct={d.dsPct} vms={dsVms} onClear={() => setDsFocus(null)} onPick={setPicked} />}
            {netHi && <NetworkPanel key={`${cur}|${netHi}`} name={netHi} info={d.networks.list.find((x) => x.name === netHi) || null} vms={netVms} services={services} onClear={() => setNetFocus(null)} onPick={setPicked} />}
            {trendCluster && <TrendPanel key={`${cur}|${trendCluster.key}`} vcId={cur} cluster={trendCluster} onClear={() => setTrendKey(null)} />}
            {balCluster && <BalancePanel key={`${cur}|${balCluster.key}`} vcId={cur} cluster={balCluster} onClear={() => setBalKey(null)} onPick={setPicked} />}
            {outHosts.length > 0 && <WhatIfPanel vcId={cur} hosts={outHosts} onClear={() => setOutHosts([])} />}
            <div className="card">
              {sel ? <VmDetail {...sel} services={services} vcId={cur} /> : (
                <>
                  <h3 style={{ marginTop: 0 }}>VM 칸을 눌러 보세요</h3>
                  <p className="muted small" style={{ marginBottom: 0 }}>색 칩을 누르면 그 색 VM 만 밝아져 어느 호스트에 몰려 있는지 바로 보입니다. 호스트 이름을 누르면 물리 서버 화면(하드웨어·이벤트)으로, '빼 보기' 를 누르면 그 호스트가 빠질 때 영향을 미리 봅니다. 클러스터의 '1대 장애 시' 표시를 누르면 하루 최고값 추이와 바닥나는 날을, '쏠림' 표시를 누르면 어느 VM 을 옮기면 되는지(추정) 봅니다.</p>
                </>
              )}
            </div>
            <div className="card">
              <h3 style={{ marginTop: 0 }}>이 vCenter 에서 볼 것</h3>
              {d.checks.length ? d.checks.map((k, i) => (
                <div key={i} className="cmp-check"><span className={`cmp-dot l-${k.level}`} aria-hidden="true" />
                  <span>{k.text}{k.kind === 'balance' && <> <button type="button" className="link-btn small" onClick={() => setBalKey(k.cluster)}>이동안 보기</button></>}
                    {(k.kind === 'runway' || k.kind === 'n1') && <> <button type="button" className="link-btn small" onClick={() => setTrendKey(k.cluster)}>추이 보기</button></>}
                    {k.kind === 'ds' && d.datastores.some((x) => x.key === k.ds) && <> <button type="button" className="link-btn small" onClick={() => setDsFocus(k.ds)}>추이·쓰는 VM 보기</button></>}
                    {k.kind === 'dvpgsec' && k.net && d.networks?.list.some((x) => x.name === k.net) && <> <button type="button" className="link-btn small" onClick={() => setNetFocus(k.net)}>붙은 VM 보기</button></>}
                    {SERVER_KINDS.has(k.kind) && k.deviceId && <> <a className="small" href={`#/compute/server${q({ id: k.deviceId })}`}>서버 보기</a></>}
                    {VM_LIST_KINDS[k.kind] && <> <a className="small" href={`#/compute/vms${q({ flag: VM_LIST_KINDS[k.kind] })}`}>VM 보기</a></>}</span></div>
              ))
                : <p className="good-text small" style={{ margin: 0 }}>클러스터 여유·HA·과할당·쏠림·유지보수 모두 이상 없습니다.</p>}
            </div>
          </aside>
        </div>
      )}
    </>
  );
}

/* ───────────── VM 한 대 ───────────── */

const POWER_TEXT = { on: ['켜짐', 'good'], off: ['꺼짐', ''], suspended: ['일시 중지', 'warn'] };
const LEVEL_TAG = { bad: '문제', warn: '주의', info: '참고' };
const CL_STATUS = { over: ['N+1 부족', 'bad'], tight: ['N+1 빠듯', 'warn'], single: ['호스트 1대', 'warn'], ok: ['N+1 여유', 'good'] };

function VmPage({ vcId, vmKey }) {
  const [d, err] = useLoad(vcId && vmKey ? `/api/compute/vcenters/${encodeURIComponent(vcId)}/vms/${encodeURIComponent(vmKey)}` : null);
  if (!vcId || !vmKey) return <div className="card muted">VM 을 고르지 않았습니다 — VM 목록이나 가상화 탭에서 VM 을 누르세요.</div>;
  if (err) return <ErrorBox error={err} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const { vm, host, cluster, vcenter } = d;
  const snapDays = vm.oldestSnapshotAt ? Math.floor((Date.now() - vm.oldestSnapshotAt) / DAY) : null;
  return (
    <>
      <nav className="cmp-crumbs small" aria-label="경로">
        <a href={`#/compute/virtual${q({ vc: vcenter.id })}`}>가상화</a><span>›</span>
        <a href={`#/compute/virtual${q({ vc: vcenter.id })}`}>{vcenter.corpCode} · {vcenter.name}</a><span>›</span>
        <span>{cluster?.name || '클러스터 모름'}</span><span>›</span>
        {host?.deviceId ? <a href={`#/compute/server${q({ id: host.deviceId })}`}>{host.name}</a> : <span>{host?.name || '호스트 모름'}</span>}<span>›</span>
        <b>{vm.name}</b>
      </nav>
      <section className="card vm-head">
        <div className="vm-title">
          <span className={`cmp-sq big t-${vm.tone}`} aria-hidden="true" />
          <h3>{vm.name}</h3>
          {vm.power && <span className={`badge ${POWER_TEXT[vm.power]?.[1] || ''}`}>{POWER_TEXT[vm.power]?.[0] || vm.power}{vm.power !== 'on' && vm.powerSince ? ` · ${Math.floor((Date.now() - vm.powerSince) / DAY)}일째` : ''}</span>}
          {d.service
            ? <a className="svc-relchip" href={`#/compute/services${q({ svc: d.service.id })}`}>서비스 <b>{d.service.name}</b> · 역할 {d.role.label}{d.service.pinned ? ' · 직접 지정' : ''}</a>
            : <span className="badge">서비스 없음</span>}
        </div>
        <p className="muted small" style={{ margin: '4px 0 0' }}>{vcenter.corpCode} › {vcenter.datacenterCode} · {vcenter.name} · VM 키 {vm.key} · 포탈이 처음 본 때 {fmtTime(vm.firstSeenAt)} · 마지막 목록 {fmtTime(vm.updatedAt)}</p>
      </section>
      {d.checks.length ? d.checks.map((x, i) => <div key={i} className={`svc-insight l-${x.level}`}><span className="svc-ins-tag">{LEVEL_TAG[x.level]}</span><span>{x.text}{x.spread && d.service && <> <a href={`#/compute/services${q({ svc: d.service.id })}`}>나눌 곳 제안 보기 →</a></>}</span></div>)
        : <div className="svc-insight l-ok"><span className="svc-ins-tag">정상</span><span>놓인 곳·저장소·같은 역할 배치·점검 항목 모두 이상 없습니다.</span></div>}
      <div className="vm-grid">
        <section className="card">
          <h3 style={{ marginTop: 0 }}>구성</h3>
          <dl className="cmp-dl">
            <dt>vCPU·메모리</dt><dd>{vm.cpu ?? '—'} vCPU · {gb(vm.memMb)}{(vm.balloonMb > 0 || vm.swapMb > 0) && <div className="small warn-text-inline" title="호스트가 회수 중인 메모리(엣지 0.19.0+, VM 목록을 받을 때의 값)">회수 중 — {[vm.balloonMb > 0 && `벌룬 ${mbText(vm.balloonMb)}`, vm.swapMb > 0 && `호스트 스왑 ${mbText(vm.swapMb)}`].filter(Boolean).join(' · ')}</div>}</dd>
            {(vm.memLimitMb !== null || vm.cpuLimitMhz !== null) && <><dt>자원 제한</dt><dd><LimitText vm={vm} /></dd></>}
            <dt>게스트 OS</dt><dd>{vm.guestOs || '—'}{vm.guestOs && <div className={`small ${vm.osLife?.state === 'ended' ? 'warn-text-inline' : 'muted'}`}>{osLifeText(vm.osLife) || '판을 적지 않은 이름 — 지원 종료일을 판정하지 않음'}</div>}</dd>
            <dt>IP</dt><dd>{vm.ip || '—'}</dd>
            <dt>VMware Tools</dt><dd>{TOOLS_RUN[vm.tools] || vm.tools || '—'}{vm.toolsVersion ? ` · ${TOOLS_VER[vm.toolsVersion] || vm.toolsVersion}` : ''}</dd>
            <dt>디스크 할당</dt><dd>{vm.committedGb === null || vm.committedGb === undefined ? '—' : `${n0(Math.round(vm.committedGb))}GB`}</dd>
            <dt>스냅숏</dt><dd>{vm.snapshots ? `${vm.snapshots}개${snapDays !== null ? ` · 가장 오래된 것 ${snapDays}일` : ''}` : '없음'}{vm.consolidate && <div className="small warn-text-inline">디스크 통합 필요</div>}</dd>
            {vm.conn && vm.conn !== 'connected' && <><dt>관리 연결</dt><dd className={vm.conn === 'disconnected' ? 'warn-text-inline' : 'bad-text'}>{CONN_TEXT[vm.conn] || vm.conn}</dd></>}
            <dt>vCenter 경보</dt><dd>{vm.status === 'red' ? <span className="bad-text">빨강</span> : vm.status === 'yellow' ? <span className="warn-text-inline">노랑</span> : vm.status === 'green' ? '없음' : '—'}</dd>
          </dl>
        </section>
        <section className="card">
          <h3 style={{ marginTop: 0 }}>놓인 곳</h3>
          {host ? (
            <>
              <div className="vm-host-h">
                {host.deviceId ? <a href={`#/compute/server${q({ id: host.deviceId })}`}><b>{host.name}</b></a> : <b>{host.name}</b>}
                {host.state && host.state !== 'up' && <span className={`badge ${host.state === 'down' ? 'bad' : 'warn'}`}>{STATE_LABEL[host.state] || host.state}</span>}
                {host.maint && <span className="badge warn">유지보수</span>}
                {(host.hwHealth === 'warning' || host.hwHealth === 'critical') && <span className={`badge ${host.hwHealth === 'critical' ? 'bad' : 'warn'}`}>하드웨어 {host.hwHealth === 'critical' ? '위험' : '경고'}</span>}
              </div>
              {(host.cpuPct !== null || host.memPct !== null) && <div className="cmp-bars"><Bar label="CPU" v={host.cpuPct} /><Bar label="메모리" v={host.memPct} /></div>}
              <p className="muted small">{host.cores ? `${host.cores}코어 · ` : ''}{host.memTotalMb ? gb(host.memTotalMb) : ''}</p>
            </>
          ) : <p className="muted small">호스트를 모릅니다(VM 목록에 호스트가 없음).</p>}
          {cluster && (
            <div className="vm-cl">
              <span>클러스터 <b>{cluster.name}</b></span>
              <span className="chips">
                {cluster.ha === false ? <span className="badge warn">HA 꺼짐</span> : cluster.ha === true ? <span className="badge">HA</span> : null}
                {cluster.drs === false ? <span className="badge">DRS 꺼짐</span> : cluster.drs === true ? <span className="badge">DRS{cluster.drsMode ? ` · ${cluster.drsMode}` : ''}</span> : null}
                {CL_STATUS[cluster.status] && <span className={`badge ${CL_STATUS[cluster.status][1]}`} title={cluster.memN1 !== null ? `한 대 장애 시 메모리 ${cluster.memN1}%` : ''}>{CL_STATUS[cluster.status][0]}{cluster.memN1 !== null ? ` ${cluster.memN1}%` : ''}</span>}
              </span>
            </div>
          )}
          {host && <div className="actions" style={{ marginTop: 10 }}><a className="btn" href={`#/compute/virtual${q({ vc: vcenter.id, out: host.name })}`}>이 호스트를 빼면?</a></div>}
        </section>
        <section className="card">
          <h3 style={{ marginTop: 0 }}>저장소</h3>
          {!d.dsKnown ? <p className="muted small" style={{ margin: 0 }}>이 VM 이 쓰는 데이터스토어를 아직 모릅니다 — 엣지 0.9.0 이상이 VM 목록에 함께 보냅니다.</p>
            : !d.datastores.length ? <p className="muted small" style={{ margin: 0 }}>데이터스토어 보고와 맞는 것이 없습니다.</p>
              : d.datastores.map((x) => (
                <div key={x.key} className="vm-ds">
                  <span className="svc-ds-h"><b>{x.name}</b><span className={`small ${x.accessible === false || (x.usedPct ?? 0) >= 85 ? 'warn-text-inline' : 'muted'}`}>{x.accessible === false ? '접근 불가' : pctText(x.usedPct)}</span></span>
                  <span className="vm-ds-bar" aria-hidden="true"><i className={x.accessible === false || (x.usedPct ?? 0) >= 85 ? 'warn' : ''} style={{ width: `${Math.min(100, x.usedPct ?? 0)}%` }} /></span>
                  <span className="muted small">{x.type || '종류 모름'}{x.capacityGb ? ` · ${n0(Math.round(x.capacityGb))}GB` : ''}{x.freeGb !== null && x.freeGb !== undefined ? ` · 남음 ${n0(Math.round(x.freeGb))}GB` : ''}</span>
                </div>
              ))}
          <h3 style={{ margin: '14px 0 6px' }}>네트워크</h3>
          {d.networks === null ? <p className="muted small" style={{ margin: 0 }}>이 VM 이 붙은 네트워크(포트그룹)를 아직 모릅니다 — 엣지 0.17.0 이상이 VM 목록에 함께 보냅니다.</p>
            : !d.networks.length ? <p className={`small ${vm.power === 'on' ? 'warn-text-inline' : 'muted'}`} style={{ margin: 0 }}>붙은 네트워크가 없습니다.</p>
              : <ul className="vm-nets small">{d.networks.map((x) => (
                <li key={x.name}><a href={`#/compute/virtual${q({ vc: vcenter.id, net: x.name })}`}><b>{x.name}</b></a>
                  {x.dvpg?.vlanText && <span> · {vlanOf(x) !== null ? <a href={`#/compute/vms${q({ vlan: vlanOf(x) })}`} title="같은 VLAN 의 VM 모두(분산·표준 포트그룹)">{x.dvpg.vlanText}</a> : x.dvpg.vlanText}</span>}
                  {!x.dvpg && x.std?.vlan !== null && x.std?.vlan !== undefined && <span> · {vlanOf({ vlans: [x.std.vlan] }) !== null ? <a href={`#/compute/vms${q({ vlan: x.std.vlan })}`} title="같은 VLAN 의 VM 모두(분산·표준 포트그룹)">VLAN {x.std.vlan}</a> : `VLAN ${x.std.vlan}`}</span>}
                  {x.dvpg?.secOpen.length > 0 && <span className="warn-text-inline"> · {x.dvpg.secOpen.join('·')} 허용</span>}
                  <span className="muted">{x.dvpg ? ` · 분산${x.dvpg.dvs ? ` ${x.dvpg.dvs}` : ''}` : x.std ? ` · 표준${x.std.vswitch ? ` ${x.std.vswitch}` : ''}` : ''}{x.vms === null ? '' : ` · 이 vCenter 에서 VM ${n0(x.vms)}대(켜짐 ${n0(x.vmsOn)})`}</span></li>
              ))}</ul>}
        </section>
      </div>
      {d.usage && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>사용률 <span className="muted small">— 최근 {d.usage.thresholds.days}일 · 하루 평균과 최대</span></h3>
          <VmUsage usage={d.usage} cpu={vm.cpu} memMb={vm.memMb} power={vm.power} />
        </section>
      )}
      <section className="card">
        <h3 style={{ marginTop: 0 }}>변경 기록 <span className="muted small">— VM 목록을 받을 때마다 앞 목록과 비교(90일)</span></h3>
        {d.changes.rows.length ? <ChangeList rows={d.changes.rows} showVm={false} /> : <p className="muted small" style={{ margin: 0 }}>남은 변경이 없습니다 — 전원·호스트·vCPU·메모리·데이터스토어·이름이 바뀌면 여기에 쌓입니다.</p>}
        {d.changes.more && <p className="muted small"><a href={`#/compute/vms${q({ view: 'changes' })}`}>VM › 최근 변경</a>에서 더 봅니다.</p>}
      </section>
      <section className="card">
        <h3 style={{ marginTop: 0 }}>같은 역할 VM <span className="muted small">— 이름에서 끝 번호를 뗀 {d.role.stem} 이 같은 VM(같은 법인){d.siblings.length ? ` ${d.siblings.length + d.moreSiblings}대` : ''}</span></h3>
        {d.siblings.length ? (
          <Table rows={d.siblings} rowKey={(x) => `${x.vcenterId}|${x.key}`} limit={50} columns={[
            { key: 'name', title: 'VM', render: (x) => <a href={`#/compute/vm${q({ vc: x.vcenterId, key: x.key })}`}>{x.name}</a> },
            { key: 'host', title: '호스트', render: (x) => <>{x.host || '—'}{x.sameHost && <span className={`badge ${x.power === 'on' && vm.power === 'on' ? 'bad' : 'warn'}`} style={{ marginLeft: 6 }}>같은 호스트</span>}</> },
            { key: 'vcenter', title: 'vCenter' },
            { key: 'power', title: '전원', render: (x) => (x.power ? <span className={`badge ${POWER_TEXT[x.power]?.[1] || ''}`}>{POWER_TEXT[x.power]?.[0] || x.power}</span> : '—') },
          ]} />
        ) : <p className="muted small" style={{ margin: 0 }}>같은 역할 VM 이 없습니다 — 이 역할은 이 VM 한 대뿐이라 VM 이나 호스트가 멈추면 역할이 멈춥니다.</p>}
      </section>
    </>
  );
}

/* ───────────── 물리 서버 ───────────── */

/* ───────────── 물리 서버 한 대 ───────────── */

const HEALTH_TEXT = { ok: ['정상', 'good'], warning: ['경고', 'warn'], critical: ['위험', 'bad'] };
const PART_TONE_TEXT = { ok: '정상', warn: '경고', bad: '위험' };
const durText = (a, b) => { const m = Math.max(1, Math.round(((b || Date.now()) - a) / 60000)); return m < 60 ? `${m}분` : m < 1440 ? `${Math.round(m / 6) / 10}시간` : `${Math.round(m / 144) / 10}일`; };
const daysText = (days, ymd) => (ymd ? `${ymd}${days !== null ? ` (${days < 0 ? `${-days}일 지남` : `${days}일 남음`})` : ''}` : '—');

/** ESXi 보안 구성 줄(엣지 0.13.0) — 값과 판정(hostSecurity.js). 걸린 항목은 주황. */
function SecRows({ sec }) {
  const v = sec.values;
  const hit = (...ks) => (sec.issues.some((i) => ks.includes(i.key)) ? 'warn-text-inline' : '');
  const svc = (run, pol) => `${run ?? '—'}${run && pol ? ` (${pol})` : ''}`;
  return (
    <>
      <dt>SSH · Shell</dt><dd className={hit('ssh', 'shell')}>SSH {svc(v.sshRunning, v.sshPolicy)} · Shell {svc(v.shellRunning, v.shellPolicy)}</dd>
      <dt>NTP</dt><dd className={`wrap ${hit('ntp', 'ntpd')}`}>{v.ntpServers ?? '—'} · 서비스 {v.ntpdRunning ?? '—'}</dd>
      <dt>잠금 모드</dt><dd>{v.lockdown ?? '—'}</dd>
      <dt>원격 syslog</dt><dd className={`wrap ${hit('syslog')}`}>{v.syslogHost ?? '—'}</dd>
      <dt>MOB</dt><dd className={hit('mob')}>{v.mobEnabled ?? '—'}</dd>
      <dt>계정 잠금</dt><dd className={hit('lock')}>{v.lockFailures === null || v.lockFailures === undefined ? '—' : v.lockFailures === '0' ? '꺼짐(로그인 실패해도 잠그지 않음)' : `로그인 ${v.lockFailures}회 실패 시 잠금`}</dd>
      <dt>셸 시간</dt><dd title="ESXi Shell 유휴 세션 종료(ESXiShellInteractiveTimeOut) · 켠 뒤 자동 꺼짐(ESXiShellTimeOut)">유휴 종료 {secText(v.shellIdleTimeout)} · 자동 꺼짐 {secText(v.shellTimeout)}</dd>
    </>
  );
}
/** 초 문자열 → '10분'·'끄지 않음'(0)·'—'(모름) */
const secText = (v) => (v === null || v === undefined ? '—' : v === '0' ? '없음' : Number(v) % 60 === 0 ? `${Number(v) / 60}분` : `${v}초`);

function ServerPage({ id }) {
  const [d, err] = useLoad(id ? `/api/compute/servers/${encodeURIComponent(id)}` : null);
  const [allEv, setAllEv] = useState(false);
  const [allLog, setAllLog] = useState(false);
  if (!id) return <div className="card muted">서버를 고르지 않았습니다 — 물리 서버 탭에서 서버를 누르세요.</div>;
  if (err) return <ErrorBox error={err} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const { server: s, host } = d;
  const hw = s.hw;
  return (
    <>
      <nav className="cmp-crumbs small" aria-label="경로">
        <a href={`#/compute/servers${q({ corpId: s.corpId })}`}>물리 서버</a><span>›</span>
        <span>{s.corpCode} · {s.datacenterCode}</span><span>›</span>
        <b>{s.name}</b>
      </nav>
      <section className="card vm-head">
        <div className="vm-title">
          <span className={`cmp-sq big t-${toneOf(s)}`} aria-hidden="true" />
          <h3>{s.name}</h3>
          <span className="badge">{s.type === 'esxi_host' ? 'ESXi 호스트' : '서버'}</span>
          {s.state !== 'up' && <span className={`badge ${s.state === 'down' ? 'bad' : 'warn'}`}>{STATE_LABEL[s.state] || s.state}</span>}
          {s.maint && <span className="badge warn">유지보수 {s.maint.days}일째</span>}
          {d.services.map((x) => <a key={x.id} className="svc-relchip" href={`#/compute/services${q({ svc: x.id })}`}>서비스 <b>{x.name}</b>{x.via ? ' (간접)' : ''}</a>)}
        </div>
        <p className="muted small" style={{ margin: '4px 0 0' }}>{s.corpCode} › {s.datacenterCode} · {[s.vendor, s.model].filter(Boolean).join(' ') || '모델 모름'}{s.modelFrom === 'bmc' ? ' (BMC 보고)' : ''} · 시리얼 {s.serial || '—'}{hw?.observedAt ? ` · 하드웨어 보고 ${fmtTime(hw.observedAt)}` : ''}</p>
      </section>
      {d.checks.length ? d.checks.map((x, i) => <div key={i} className={`svc-insight l-${x.level}`}><span className="svc-ins-tag">{LEVEL_TAG[x.level]}</span><span>{x.text}</span></div>)
        : <div className="svc-insight l-ok"><span className="svc-ins-tag">정상</span><span>하드웨어·수명·버전 기준·이벤트 모두 이상 없습니다.</span></div>}
      <div className="vm-grid">
        <section className="card">
          <h3 style={{ marginTop: 0 }}>하드웨어 <span className="muted small">— Redfish</span></h3>
          {hw ? (
            <>
              <div className="cmp-parts big">
                {d.partSummary.map((p) => <span key={p.part} className={`cmp-part p-${p.tone || 'none'}`} title={`${p.label} ${p.count}개${p.bad ? ` · 위험 ${p.bad}` : ''}${p.warn ? ` · 경고 ${p.warn}` : ''}`}><span>{p.label}</span><b>{PART_TONE_TEXT[p.tone] || '—'}</b></span>)}
              </div>
              <dl className="cmp-dl" style={{ marginTop: 8 }}>
                <dt>CPU·메모리</dt><dd>{hw.cpuCount ? `CPU ${hw.cpuCount}개` : 'CPU —'} · {hw.memoryGiB ? `${n0(hw.memoryGiB)}GiB` : '메모리 —'}</dd>
                <dt>온도·전력</dt><dd>{tempText(hw)}{hw.powerWatts !== null ? ` · ${hw.powerWatts}W` : ''}{hw.powerState ? ` · 전원 ${hw.powerState}` : ''}</dd>
              </dl>
            </>
          ) : <p className="muted small" style={{ margin: 0 }}>하드웨어(Redfish) 보고가 없습니다 — 엣지 REDFISH 설정에 BMC 를 넣으면 채워집니다.</p>}
        </section>
        <section className="card">
          <h3 style={{ marginTop: 0 }}>{host?.security || host?.boot ? '구성·보안·수명' : '구성·수명'}</h3>
          <dl className="cmp-dl">
            <dt>BIOS·BMC</dt><dd>{[hw?.bios, hw?.bmcFirmware].filter(Boolean).join(' · ') || '—'}</dd>
            {host?.boot && (
              <><dt>부팅</dt><dd className={host.boot.rebootRequired ? 'warn-text-inline' : ''}>{host.boot.bootAt !== null ? `${fmtTime(host.boot.bootAt)} · 가동 ${host.boot.uptimeDays}일` : '—'}{host.boot.rebootRequired ? ' · 재부팅 필요' : ''}</dd></>
            )}
            {host?.security && <SecRows sec={host.security} />}
            <dt>보증</dt><dd className={s.warrantyDays !== null && s.warrantyDays <= d.soonDays ? 'warn-text-inline' : ''}>{daysText(s.warrantyDays, s.warrantyUntil)}</dd>
            <dt>EOL</dt><dd className={s.eolDays !== null && s.eolDays <= d.soonDays ? 'warn-text-inline' : ''}>{daysText(s.eolDays, s.eolDate)}</dd>
            {d.baselines.map((b) => (
              <React.Fragment key={b.id}><dt>{b.name}</dt><dd className={b.status === 'below' ? 'warn-text-inline' : ''}>{b.fieldLabel} {b.value ?? '—'} · 기준 {b.minimum}{b.status === 'below' ? ' — 미달' : b.status === 'unknown' ? ' — 확인 필요' : ''}</dd></React.Fragment>
            ))}
          </dl>
          {!d.baselines.length && <p className="muted small" style={{ margin: '6px 0 0' }}>이 장비에 걸리는 버전 기준이 없습니다(정책 › 버전 기준).</p>}
        </section>
        <section className="card">
          <h3 style={{ marginTop: 0 }}>{host ? '놓인 곳·할당' : '상태'}</h3>
          {(s.cpu !== null || s.memory !== null) && <div className="cmp-bars"><Bar label="CPU" v={s.cpu === null ? null : Math.round(s.cpu)} /><Bar label="메모리" v={s.memory === null ? null : Math.round(s.memory)} /></div>}
          {host ? (
            <dl className="cmp-dl" style={{ marginTop: 8 }}>
              <dt>클러스터</dt><dd>{host.cluster ? <a href={`#/compute/virtual${q({ vc: host.vcenterId })}`}>{host.cluster}</a> : '모름'}{host.vcenter ? <span className="muted"> · {host.vcenter}</span> : ''}</dd>
              <dt>물리</dt><dd>{host.cores ? `${host.cores}코어` : '코어 —'} · {host.memTotalMb ? gb(host.memTotalMb) : '메모리 —'}</dd>
              <dt>켜진 VM</dt><dd>{host.vmsOn}대 · vCPU {host.vcpuOn} · 메모리 {host.memGbOn}GB</dd>
              <dt>할당</dt><dd>{host.vcpuRatio !== null ? `vCPU ${host.vcpuRatio}:1` : 'vCPU —'} · {host.memAllocPct !== null ? `메모리 ${host.memAllocPct}%` : '메모리 —'}</dd>
            </dl>
          ) : <p className="muted small">보고 상태 {STATE_LABEL[s.state] || s.state}</p>}
          <div className="actions" style={{ marginTop: 10 }}>
            {host?.vcenterId && <a className="btn" href={`#/compute/virtual${q({ vc: host.vcenterId, out: s.name })}`}>이 호스트를 빼면?</a>}
            <a className="btn" href={`#/corps/${s.corpId}/devices/${s.id}`}>장비 상세(설정·변경)</a>
          </div>
        </section>
      </div>
      {host && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>이 호스트의 VM <span className="muted small">— {host.vms.length}대 · 사용률은 마지막 표본(엣지 0.10.0+)</span></h3>
          {host.vms.length ? (
            <Table rows={host.vms} rowKey={(v) => `${v.vcenterId}|${v.key}`} limit={10} columns={[
              { key: 'name', title: 'VM', render: (v) => <span className="vm-name-cell"><span className={`cmp-sq t-${v.tone}`} aria-hidden="true" /><a href={`#/compute/vm${q({ vc: v.vcenterId, key: v.key })}`}>{v.name}</a></span> },
              { key: 'service', title: '서비스', sort: (v) => v.service?.name || '', render: (v) => (v.service ? <a href={`#/compute/services${q({ svc: v.service.id })}`}>{v.service.name}</a> : <span className="muted">—</span>) },
              { key: 'power', title: '전원', render: (v) => (v.power ? <span className={`badge ${POWER_TEXT[v.power]?.[1] || ''}`}>{POWER_TEXT[v.power]?.[0] || v.power}</span> : '—') },
              { key: 'size', title: 'vCPU · 메모리', sort: (v) => v.cpu, render: (v) => `${v.cpu ?? '—'} · ${gb(v.memMb)}` },
              { key: 'cpuPct', title: 'CPU', render: (v) => pctText(v.cpuPct) },
              { key: 'memPct', title: '활성 메모리', render: (v) => pctText(v.memPct) },
              { key: 'flags', title: '점검', sort: (v) => v.flags.length, render: (v) => (v.flags.length ? <span className="chips">{v.flags.map((f) => <span key={f} className={`badge ${SOFT_FLAGS.has(f) ? '' : 'warn'}`}>{FLAG_LABEL[f] || f}</span>)}</span> : <span className="muted">—</span>) },
            ]} />
          ) : <p className="muted small" style={{ margin: 0 }}>이 호스트에 놓인 VM 이 없습니다{host.vcenterId ? '' : '(VM 목록이 이 장비와 맞지 않았거나 아직 오지 않음)'}.</p>}
        </section>
      )}
      {host?.nics && <NicCard n={host.nics} staleMin={host.nicStaleMin} drift={host.netDrift} />}
      {host?.paths && <StoragePathCard p={host.paths} staleMin={host.pathStaleMin} />}
      {host?.sensors && <SensorCard s={host.sensors} staleMin={host.sensorStaleMin} />}
      <section className="card">
        <h3 style={{ marginTop: 0 }}>추이 <span className="muted small">— CPU·메모리·디스크{hw ? '·온도·전력' : ''}·가용률, 이벤트·변경 표시</span></h3>
        <DeviceMetrics corpId={s.corpId} deviceId={s.id} />
      </section>
      <section className="card">
        <h3 style={{ marginTop: 0 }}>최근 이벤트 <span className="muted small">— 열린 것과 최근 14일</span></h3>
        {d.events.length ? (
          <ul className="srv-events">
            {(allEv ? d.events : d.events.slice(0, 6)).map((e) => (
              <li key={e.id}>
                <span className={`badge ${!e.endedAt ? (e.kind === 'down' || e.kind === 'hardware' ? 'bad' : 'warn') : ''}`}>{e.endedAt ? '복구' : '열림'}</span>
                <a href={`#/corps/${s.corpId}/events/${e.id}/guide`}>{e.kindLabel}</a>
                {e.value !== null && <span className="muted small">{eventValueText(e)}</span>}
                <span className="muted small">{fmtTime(e.startedAt)} · {e.endedAt ? `${durText(e.startedAt, e.endedAt)} 동안` : `${durText(e.startedAt)}째`}{e.acked ? ' · 확인됨' : ''}{e.muted ? ' · 무음' : ''}</span>
                {e.detail && <span className="muted small">{e.detail}</span>}
              </li>
            ))}
          </ul>
        ) : <p className="muted small" style={{ margin: 0 }}>열린 이벤트도, 최근 14일 이벤트도 없습니다.</p>}
        {d.events.length > 6 && <button type="button" className="link-btn small" onClick={() => setAllEv(!allEv)}>{allEv ? '접기' : `${d.events.length}건 모두 보기`}</button>}
      </section>
      {d.logs !== null && d.logs !== undefined && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>하드웨어 기록 <span className="muted small">— BMC 이벤트 로그의 경고·위험, 새것부터(마지막 수집 {hw?.observedAt ? fmtTime(hw.observedAt) : '—'})</span></h3>
          {d.logs.length ? (
            <ul className="srv-events">
              {(allLog ? d.logs : d.logs.slice(0, 5)).map((l, i) => (
                <li key={`${l.at}|${i}`}>
                  <span className={`badge ${HEALTH_TEXT[l.severity][1]}`}>{HEALTH_TEXT[l.severity][0]}</span>
                  <span>{l.isNew && <span className="badge bad" title="처음 본 지 24시간 안의 위험 기록 — ‘BMC 새 위험 기록’ 이벤트의 근거" style={{ marginRight: 6 }}>새 기록</span>}{l.message || <span className="muted">(내용 없음)</span>}</span>
                  <span className="muted small">{l.at !== null ? fmtTime(l.at) : '시각 모름'}{l.msgId ? ` · ${l.msgId}` : ''}{l.source ? ` · ${l.source}` : ''}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted small" style={{ margin: 0 }}>BMC 이벤트 로그에 경고·위험 기록이 없습니다.</p>}
          {d.logs.length > 5 && <button type="button" className="link-btn small" onClick={() => setAllLog(!allLog)}>{allLog ? '접기' : `${d.logs.length}건 모두 보기`}</button>}
        </section>
      )}
      {d.components.length > 0 && (
        <section className="card">
          <h3 style={{ marginTop: 0 }}>하드웨어 구성 요소 <span className="muted small">— {d.components.length}개, 나쁜 것 먼저</span></h3>
          <Table rows={d.components} rowKey={(c) => `${c.kind}|${c.name}`} limit={12} columns={[
            { key: 'part', title: '부분', sort: (c) => c.part, render: (c) => PART_LABEL.find(([k]) => k === c.part)?.[1] || c.kind },
            { key: 'name', title: '이름' },
            { key: 'health', title: '상태', sort: (c) => ({ critical: 0, warning: 1, ok: 2 }[c.health] ?? 3), render: (c) => (c.health ? <span className={`badge ${HEALTH_TEXT[c.health][1]}`}>{HEALTH_TEXT[c.health][0]}</span> : <span className="muted">—</span>) },
            { key: 'reading', title: '값', render: (c) => (c.reading === null ? '—' : `${c.reading}${c.unit ? ` ${c.unit}` : ''}${c.threshold !== null ? ` / 기준 ${c.threshold}` : ''}`) },
          ]} />
        </section>
      )}
    </>
  );
}

// 흡기(랙·항온항습)와 최고(대개 CPU) 온도는 뜻이 달라 따로 적는다
const tempText = (hw) => [hw.inletC !== null && hw.inletC !== undefined ? `흡기 ${hw.inletC}°C` : null, hw.maxTempC !== null ? `최고 ${hw.maxTempC}°C` : null].filter(Boolean).join(' · ') || '—';
// 물리 서버 칸 색 — 상태 · 흡기 온도 · 전력 · CPU. 값 보기는 VM 색과 같은 파랑 밝음→짙음(한 색), 보고 없음은 회색. 흡기 경계는 ASHRAE 권장 18~27°C.
const SRV_MODES = [['tone', '상태'], ['inlet', '흡기 온도'], ['power', '전력'], ['cpu', 'CPU']];
const SRV_BUCKETS = {
  inlet: [[-Infinity, 18, '#84b9f3', '18°C 미만'], [18, 27, '#519ced', '18~27°C 권장'], [27, 32, '#1b64be', '27~32°C'], [32, Infinity, '#0e3d7e', '32°C 이상']],
  power: [[0, 300, '#84b9f3', '300W 미만'], [300, 500, '#519ced', '300~500W'], [500, 700, '#257de0', '500~700W'], [700, 900, '#1b64be', '700~900W'], [900, Infinity, '#0e3d7e', '900W 이상']],
  cpu: USE_BUCKETS,
};
const srvVal = (s, mode) => (mode === 'inlet' ? s.hw?.inletC ?? null : mode === 'power' ? s.hw?.powerWatts ?? null : mode === 'cpu' ? s.cpu ?? null : null);
const srvBucket = (s, mode) => { const v = srvVal(s, mode); return v === null ? 'none' : SRV_BUCKETS[mode].findIndex(([a, b]) => v >= a && v < b); };
const srvColor = (s, mode) => { const b = srvBucket(s, mode); return b === 'none' || b < 0 ? USE_NONE : SRV_BUCKETS[mode][b][2]; };
const srvValText = (s, mode) => { const v = srvVal(s, mode); return v === null ? '보고 없음' : mode === 'inlet' ? `흡기 ${v}°C` : mode === 'power' ? `${Math.round(v)}W` : `CPU ${Math.round(v)}%`; };
/** 데이터센터 머리 — 보기에 맞는 합·최고·평균(보고한 장비만, 몇 대가 보고했는지 함께). */
function dcSummary(servers, mode) {
  const vals = servers.map((s) => srvVal(s, mode)).filter((v) => v !== null);
  if (mode === 'tone') return null;
  if (!vals.length) return '보고 없음';
  const of = vals.length === servers.length ? '' : ` · 보고 ${vals.length}/${servers.length}대`;
  if (mode === 'power') return `전력 합 ${(vals.reduce((a, v) => a + v, 0) / 1000).toFixed(1)}kW${of}`;
  const avg = Math.round((vals.reduce((a, v) => a + v, 0) / vals.length) * 10) / 10;
  return mode === 'inlet' ? `흡기 최고 ${Math.max(...vals)}°C · 평균 ${avg}°C${of}` : `CPU 평균 ${Math.round(avg)}% · 최고 ${Math.round(Math.max(...vals))}%${of}`;
}

const SERVER_FILTERS = [['all', '전체'], ['hw', '하드웨어 이상'], ['down', '장애·보고 끊김'], ['soon', '보증·EOL 임박'], ['esxi', 'ESXi 호스트'], ['server', '서버']];
const matchFilter = (s, f) => f === 'all' || (f === 'hw' && s.hwIssue) || (f === 'down' && (s.state === 'down' || s.state === 'stale')) || (f === 'soon' && s.soon)
  || (f === 'esxi' && s.type === 'esxi_host') || (f === 'server' && s.type === 'server');
const toneOf = (s) => (s.state === 'down' || s.hw?.health === 'critical' || Object.values(s.hw?.parts || {}).includes('bad') ? 'bad'
  : s.state === 'stale' || s.maint || s.hwIssue || s.soon ? 'warn' : s.state === 'up' ? 'ok' : 'off');

function roleText(s) {
  if (s.type !== 'esxi_host') return '서버';
  if (s.maint) return `ESXi · 유지보수 ${s.maint.days}일째`;
  return s.role.cluster ? `ESXi · ${s.role.cluster}` : 'ESXi · 클러스터 모름';
}

function ServerTile({ s, on, dim, onPick, mode }) {
  const val = mode !== 'tone';
  return (
    <button type="button" className={`cmp-srv ${on ? 'on' : ''} ${dim ? 'dim' : ''} ${val ? 'val' : ''}`} onClick={onPick} aria-pressed={on} style={val ? { '--srv-c': srvColor(s, mode) } : undefined}>
      <span className="cmp-srv-h"><span className={`cmp-sq ${val ? '' : `t-${toneOf(s)}`}`} style={val ? { background: srvColor(s, mode) } : undefined} aria-hidden="true" /><b>{s.name}</b><span className="muted small">{s.model || s.vendor}</span></span>
      <span className="cmp-parts">
        {PART_LABEL.map(([k, l]) => <span key={k} className={`cmp-part p-${s.hw?.parts?.[k] || 'none'}`} title={s.hw?.parts?.[k] ? `${l}: ${s.hw.parts[k]}` : `${l}: 보고 없음`}>{l}</span>)}
      </span>
      <span className="cmp-srv-f"><span className={`badge ${s.type === 'esxi_host' ? 'cmp-esxi' : ''}`}>{roleText(s)}</span><span className="grow" />
        <span className="small">{s.state === 'down' ? <span className="bad-text">장애</span> : s.state === 'stale' ? <span className="warn-text-inline">보고 끊김</span> : val ? <b>{srvValText(s, mode)}</b> : s.cpu !== null ? `CPU ${Math.round(s.cpu)}%` : STATE_LABEL[s.state]}</span></span>
    </button>
  );
}

function ServerDetail({ s }) {
  const hw = s.hw;
  return (
    <>
      <div className="cmp-side-h"><span className={`cmp-sq t-${toneOf(s)}`} aria-hidden="true" /><h3>{s.name}</h3></div>
      <p className="muted small">{s.corpCode} · {[s.vendor, s.model].filter(Boolean).join(' ') || '모델 모름'}{s.modelFrom === 'bmc' ? ' (BMC 보고)' : ''}</p>
      {(s.state === 'down' || hw?.health === 'critical') && <div className="error small">{s.state === 'down' ? '장애로 보고됨. ' : ''}{hw?.health === 'critical' ? '하드웨어 위험(Redfish Health=Critical).' : ''}</div>}
      {hw ? (
        <div className="cmp-parts big">
          {PART_LABEL.map(([k, l]) => <span key={k} className={`cmp-part p-${hw.parts[k] || 'none'}`}><span>{l}</span><b>{hw.parts[k] === 'ok' ? '정상' : hw.parts[k] === 'warn' ? '경고' : hw.parts[k] === 'bad' ? '위험' : '—'}</b></span>)}
        </div>
      ) : <p className="muted small">하드웨어(Redfish) 보고가 없습니다 — 엣지 REDFISH 설정에 BMC 를 넣으면 채워집니다.</p>}
      <dl className="cmp-dl">
        <dt>쓰임새</dt><dd>{s.type === 'esxi_host' && s.role.vcenterId ? <>{roleText(s)} <span className="muted">({s.role.vcenter})</span></> : roleText(s)}</dd>
        <dt>상태</dt><dd>{STATE_LABEL[s.state] || s.state}{s.cpu !== null ? ` · CPU ${Math.round(s.cpu)}%` : ''}{s.memory !== null ? ` · 메모리 ${Math.round(s.memory)}%` : ''}</dd>
        <dt>시리얼</dt><dd>{s.serial || '—'}</dd>
        {hw && <><dt>BIOS·BMC</dt><dd>{[hw.bios, hw.bmcFirmware].filter(Boolean).join(' · ') || '—'}</dd></>}
        {hw && <><dt>온도·전력</dt><dd>{tempText(hw)}{hw.powerWatts !== null ? ` · ${hw.powerWatts}W` : ''}</dd></>}
        {hw?.logs7d && <><dt>BMC 기록 7일</dt><dd className={hw.logs7d.critical ? 'bad-text' : hw.logs7d.warning ? 'warn-text-inline' : ''}>{hw.logs7d.critical || hw.logs7d.warning ? `위험 ${hw.logs7d.critical} · 경고 ${hw.logs7d.warning}` : '경고 없음'}</dd></>}
        <dt>보증</dt><dd className={s.warrantyDays !== null && s.warrantyDays <= 90 ? 'warn-text-inline' : ''}>{s.warrantyUntil ? `${s.warrantyUntil}${s.warrantyDays !== null ? ` (${s.warrantyDays < 0 ? `${-s.warrantyDays}일 지남` : `${s.warrantyDays}일 남음`})` : ''}` : '—'}</dd>
        <dt>EOL</dt><dd className={s.eolDays !== null && s.eolDays <= 90 ? 'warn-text-inline' : ''}>{s.eolDate ? `${s.eolDate}${s.eolDays !== null ? ` (${s.eolDays < 0 ? `${-s.eolDays}일 지남` : `${s.eolDays}일 남음`})` : ''}` : '—'}</dd>
      </dl>
      <div className="actions" style={{ marginTop: 10 }}><a className="btn primary" href={`#/compute/server${q({ id: s.id })}`}>자세히</a><a className="btn" href={`#/corps/${s.corpId}/devices/${s.id}`}>장비 상세</a></div>
    </>
  );
}

// ESXi 호스트 점검표 — 호스트 한 줄 × 신호 칸(장비·BMC 하드웨어·vCenter 센서·업링크·스토리지 경로·보안·재부팅·빌드·네트워크 구성).
// 칸 판정은 서버 compute.js hostCells(각 모듈 판정 그대로). 머리 칩으로 그 칸이 문제·주의인 호스트만 본다(주소 ?col=).
const HM_TONE = { bad: '문제', warn: '주의', info: '참고', ok: '정상', stale: '오래됨' };
function HmCell({ c, href = null }) {
  if (!c) return <span className="muted small" title="이 값을 받지 못함(엣지 버전·설정·BMC 계정)">—</span>;
  return href ? <a className={`hx-cell t-${c.tone}`} href={href} title={c.title || HM_TONE[c.tone]}>{c.text}</a>
    : <span className={`hx-cell t-${c.tone}`} title={c.title || HM_TONE[c.tone]}>{c.text}</span>;
}
// 좁은 화면 요약 칩 — 칸 글자만으로 뜻이 모자라는 칸에 앞말을 붙인다('이중화 끊김' → '업링크 이중화 끊김')
// 하드웨어 점검표 칸(전원·온도·팬·디스크·DIMM·흡기·BMC 기록·보증·EOL)은 글자가 짧아('위험'·'35°C') 칸 이름을 앞에 붙인다.
const SUM_PREFIX = { state: '장비', hw: 'BMC', nic: '업링크', path: '스토리지', boot: '재부팅', build: '빌드', net: '네트워크', n1: 'N+1' };
const SUM_SELF = new Set(['sensor', 'sec']);
const sumText = (k, text, label) => {
  const p = SUM_PREFIX[k] || (SUM_SELF.has(k) ? '' : label);
  return p && !text.startsWith(p) ? `${p} ${text}` : text;
};
// 점검표 공용 — 줄 = 호스트·서버, 칸 = 신호. 머리 칩으로 그 칸이 문제·주의인 줄만(주소 ?col=). 칸 판정은 서버(compute.js hostCells · hwMatrix.js serverCells).
const serverHref = (r) => (r.deviceId ? `#/compute/server${q({ id: r.deviceId })}` : null);
function CheckMatrix({ url, title, unit, counter = '대', hint = '이름을 누르면 물리 서버 화면', href = serverHref, cellHref = null, sub, col, onCol, empty, note }) {
  const [d, err] = useLoad(url);
  const [all, setAll] = useState(false);
  if (err) return <ErrorBox error={err} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  if (!d.rows.length) return <div className="card muted">{empty}</div>;
  const total = d.rows.length;
  const hit = (r) => (col ? r.cells[col] && (r.cells[col].tone === 'bad' || r.cells[col].tone === 'warn') : all || r.issues > 0);
  const rows = d.rows.filter(hit);
  const rank = { bad: 0, warn: 1, info: 2, ok: 3, stale: 4 };
  const bad = d.rows.filter((r) => r.worst === 'bad').length;
  const warn = d.rows.filter((r) => r.worst === 'warn').length;
  return (
    <div className="card">
      <header><h3>{title} <span className="muted small">{unit} {total}{counter} · 문제 {bad} · 주의 {warn} — 칸에 마우스를 올리면 내용, {hint}</span></h3></header>
      <div className="chips hx-cols">
        <button type="button" className={`cmp-chip ${!col && !all ? 'on' : ''}`} aria-pressed={!col && !all} onClick={() => { onCol(''); setAll(false); }}>문제·주의 있는 {unit} <b>{d.rows.filter((r) => r.issues > 0).length}</b></button>
        <button type="button" className={`cmp-chip ${!col && all ? 'on' : ''}`} aria-pressed={!col && all} onClick={() => { onCol(''); setAll(true); }}>전체 <b>{total}</b></button>
        {d.columns.map((c) => {
          const n = d.counts.byCell[c.key];
          if (!n.bad && !n.warn) return null;
          return <button key={c.key} type="button" className={`cmp-chip ${col === c.key ? 'on' : ''}`} aria-pressed={col === c.key} onClick={() => onCol(col === c.key ? '' : c.key)}>{c.label} <b className={n.bad ? 'bad-text' : 'warn-text-inline'}>{n.bad + n.warn}</b></button>;
        })}
      </div>
      <Table rows={rows} rowKey={(r) => `${r.vcenterId ?? ''}|${r.deviceId ?? r.key ?? ''}|${r.name}`} limit={40} empty={`조건에 맞는 ${unit}가 없습니다.`} columns={[
        { key: 'name', title: unit, sort: (r) => r.name, render: (r) => (
          <div className="hx-host">{href(r) ? <a href={href(r)}><b>{r.name}</b></a> : <b>{r.name}</b>}
            <div className="muted small">{sub(r)}</div>
            {r.issues > 0 && <div className="hx-sum">{d.columns.filter((c) => r.cells[c.key] && (r.cells[c.key].tone === 'bad' || r.cells[c.key].tone === 'warn')).map((c) => <HmCell key={c.key} c={{ ...r.cells[c.key], text: sumText(c.key, r.cells[c.key].text, c.label) }} />)}</div>}</div>
        ) },
        ...d.columns.map((c) => ({ key: c.key, title: c.label, sort: (r) => (r.cells[c.key] ? rank[r.cells[c.key].tone] : null), render: (r) => <HmCell c={r.cells[c.key]} href={cellHref && r.cells[c.key] ? cellHref(r, c.key) : null} /> })),
      ]} />
      <p className="muted small" style={{ margin: '6px 0 0' }}>{typeof note === 'function' ? note(d) : note}</p>
    </div>
  );
}
// 클러스터 점검표 — 이름·N+1 칸은 그 vCenter 의 '1대 장애 시 추이' 패널, 쏠림 칸은 '쏠림 줄이기' 패널로
const clusterHref = (r) => `#/compute/virtual${q({ vc: r.vcenterId, trend: r.key })}`;
const clusterCellHref = (r, k) => (k === 'n1' ? clusterHref(r) : k === 'balance' && r.cells.balance.tone === 'warn' ? `#/compute/virtual${q({ vc: r.vcenterId, bal: r.key })}` : null);
const clusterSub = (r) => <>{r.corpCode} › <a href={`#/compute/virtual${q({ vc: r.vcenterId })}`}>{r.vcenter}</a> · 호스트 {r.hostCount}대{r.vmsOn ? ` · 켜진 VM ${r.vmsOn}` : ''}</>;
const VIRT_VIEWS = [['', 'vCenter 하나씩'], ['clusters', '클러스터 점검표']];
function ClusterMatrix({ corpId, col, onCol }) {
  return <CheckMatrix key="clusters" url={`/api/compute/clusters${q({ corpId })}`} title="클러스터 점검표" unit="클러스터" counter="개" hint="이름·N+1 칸을 누르면 1대 장애 시 추이"
    href={clusterHref} cellHref={clusterCellHref} sub={clusterSub} col={col} onCol={onCol} empty="볼 수 있는 클러스터가 없습니다. vCenter 를 등록하고 엣지가 보고하면 여기 나옵니다."
    note={(d) => `N+1 은 가장 큰 호스트 1대가 빠졌을 때 지금 사용량 기준(${d.limits.tightPct}% 넘으면 주의·100% 넘으면 문제, 바닥나는 날(추정)이 ${d.limits.runwayDays}일 안이면 주의), 쏠림은 호스트 간 차이 ${d.limits.spreadPp}%p 이상·가장 높은 호스트 ${d.limits.hotPct}% 이상, 과할당은 참고 기준 vCPU ${d.limits.vcpuRatio}:1 · 메모리 ${d.limits.vramPct}%. 호스트 점검은 BMC 하드웨어·센서·업링크·스토리지 경로·보안 구성·재부팅 중 호스트마다 가장 나쁜 칸입니다. — 는 값을 받지 못한 칸으로 정상으로 세지 않습니다.`} />;
}
const hostSub = (r) => <><a href={`#/compute/virtual${q({ vc: r.vcenterId })}`}>{r.vcenter}</a> › {r.cluster}{r.vmsOn ? ` · 켜진 VM ${r.vmsOn}` : ''}</>;
const hwSub = (r) => <>{r.corpCode} › {r.datacenterCode} · {r.type === 'esxi_host' ? `ESXi${r.cluster ? ` (${r.cluster})` : ''}` : '서버'}{r.model ? ` · ${r.model}` : ''}</>;

const SRV_VIEWS = [['', '서버 칸'], ['hosts', 'ESXi 점검표'], ['hw', '하드웨어 점검표'], ['changes', '구성 변경']];
function ServersTab({ corpId, filter, onFilter, view = '', col = '', onView }) {
  const [d, err] = useLoad(view === 'hosts' || view === 'hw' || view === 'changes' ? null : `/api/compute/servers${q({ corpId })}`);
  const [picked, setPicked] = useState(null);
  const [mode, setMode] = useState('tone');
  const [focus, setFocus] = useState(null); // 값 보기에서 고른 칸(구간 번호 · 'none')
  const sideRef = useReveal(picked);
  const all = useMemo(() => (d ? d.datacenters.flatMap((x) => x.servers) : []), [d]);
  const bucketCounts = useMemo(() => {
    if (mode === 'tone') return null;
    const o = { none: 0 }; SRV_BUCKETS[mode].forEach((_, i) => { o[i] = 0; });
    for (const s of all) { const b = srvBucket(s, mode); o[b === -1 ? 'none' : b] += 1; }
    return o;
  }, [all, mode]);
  const viewSeg = (
    <span className="seg cmp-mode srv-view" role="group" aria-label="보기">
      {SRV_VIEWS.map(([k, l]) => <button key={k || 'tiles'} type="button" className={view === k ? 'on' : ''} aria-pressed={view === k} onClick={() => onView(k, '')}>{l}</button>)}
    </span>
  );
  if (view === 'hosts') {
    return <>{viewSeg}<CheckMatrix key="hosts" url={`/api/compute/hosts${q({ corpId })}`} title="ESXi 호스트 점검표" unit="호스트" sub={hostSub} col={col} onCol={(c) => onView('hosts', c)}
      empty="볼 수 있는 클러스터 ESXi 호스트가 없습니다." note="— 는 값을 받지 못한 칸입니다(엣지 버전·수집 설정·BMC 계정). 정상으로 세지 않습니다. 같은 판정이 가상화 탭 ‘볼 것’ 과 물리 서버 화면에 쓰입니다." /></>;
  }
  if (view === 'hw') {
    return <>{viewSeg}<CheckMatrix key="hw" url={`/api/compute/hardware${q({ corpId })}`} title="하드웨어 점검표" unit="서버" sub={hwSub} col={col} onCol={(c) => onView('hw', c)}
      empty="볼 수 있는 물리 서버(ESXi 호스트·서버 장비)가 없습니다."
      note={(d) => `부분 칸은 Redfish(BMC) 상태, 흡기는 ASHRAE 권장 ${d.inlet.recommendedMax}°C 넘으면 주의·허용 ${d.inlet.allowedMax}°C 넘으면 문제, 보증·EOL 은 지나면 주의·${d.soonDays}일 안이면 참고. — 는 값을 받지 못한 칸(BMC 계정 없음·센서 없음·날짜 미등록)으로 정상으로 세지 않습니다.`} /></>;
  }
  if (view === 'changes') return <>{viewSeg}<InfraChanges corpId={corpId} /></>;
  if (err) return <ErrorBox error={err} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  if (!all.length) return <div className="card muted">볼 수 있는 물리 서버(ESXi 호스트·서버 장비)가 없습니다.</div>;
  const sel = all.find((s) => s.id === picked) || all.find((s) => toneOf(s) === 'bad') || all[0];
  return (
    <>
      {viewSeg}
      <div className="chips cmp-filters">
        {SERVER_FILTERS.map(([k, l]) => <button key={k} type="button" className={`cmp-chip ${filter === k ? 'on' : ''}`} aria-pressed={filter === k} onClick={() => onFilter(k)}>{l} <b>{d.counts[k]}</b></button>)}
      </div>
      <div className="card cmp-legend">
        <span className="seg cmp-mode" role="group" aria-label="칸 색">
          {SRV_MODES.map(([k, l]) => <button key={k} type="button" className={mode === k ? 'on' : ''} aria-pressed={mode === k} onClick={() => { setMode(k); setFocus(null); }}>{l}</button>)}
        </span>
        {mode === 'tone' ? <span className="muted small">칸 색 = 상태(장애·하드웨어 위험 빨강 · 보고 끊김·하드웨어 경고·유지보수·보증 임박 주황). 다른 보기로 데이터센터 안 더운 곳·전력을 봅니다.</span> : (
          <>
            {SRV_BUCKETS[mode].map(([, , color, text], i) => (
              <button key={i} type="button" className={`cmp-chip ${focus === i ? 'on' : ''}`} aria-pressed={focus === i} onClick={() => setFocus(focus === i ? null : i)}>
                <span className="cmp-sq" style={{ background: color }} aria-hidden="true" />{text} <span className="muted">{bucketCounts[i]}</span>
              </button>
            ))}
            <button type="button" className={`cmp-chip ${focus === 'none' ? 'on' : ''}`} aria-pressed={focus === 'none'} onClick={() => setFocus(focus === 'none' ? null : 'none')}>
              <span className="cmp-sq" style={{ background: USE_NONE }} aria-hidden="true" />보고 없음 <span className="muted">{bucketCounts.none}</span>
            </button>
            <span className="muted small">{mode === 'inlet' ? 'Redfish 흡기 센서(엣지 0.11.0+ 또는 이름에 Inlet·Ambient) — ASHRAE 권장 18~27°C' : mode === 'power' ? 'Redfish 소비 전력(지금 값)' : '장비 CPU 사용률(마지막 보고)'}</span>
          </>
        )}
      </div>
      <div className="cmp-split">
        <section className="cmp-main">
          {d.datacenters.map((dc) => {
            const esxi = dc.servers.filter((s) => s.type === 'esxi_host').length;
            return (
              <div key={dc.id} className="card">
                <header><h3>{dc.corpCode} › {dc.code}{dc.name && dc.name !== dc.code ? ` ${dc.name}` : ''} <span className="muted small">{dc.servers.length}대 · ESXi {esxi} · 서버 {dc.servers.length - esxi}</span></h3>
                  {mode !== 'tone' && <span className="cmp-dc-sum small">{dcSummary(dc.servers, mode)}</span>}</header>
                <div className="cmp-srvs">
                  {dc.servers.map((s) => {
                    const b = mode === 'tone' ? null : srvBucket(s, mode);
                    const off = focus !== null && (b === -1 ? 'none' : b) !== focus;
                    return <ServerTile key={s.id} s={s} mode={mode} on={sel?.id === s.id} dim={!matchFilter(s, filter) || off} onPick={() => setPicked(s.id)} />;
                  })}
                </div>
              </div>
            );
          })}
        </section>
        <aside className="cmp-side" ref={sideRef}><div className="card">{sel && <ServerDetail s={sel} />}</div></aside>
      </div>
      <RefreshPlan corpId={corpId} />
    </>
  );
}
