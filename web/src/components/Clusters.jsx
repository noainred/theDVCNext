import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import { Card } from './ui.jsx';
import Table from './Table.jsx';

// 클러스터 N+1 여유 — vCenter 장비 상세 카드와 현황의 'N+1 여유 없는 클러스터' 카드.
// '호스트 1대가 빠지면 남은 호스트가 지금 부하를 받는가' 를 지금 사용량으로 본 추정이다(HA 승인 제어의 예약 기준과는 다르다).
const STATUS = {
  over: ['bad', '부족'], tight: ['warn', '빠듯함'], single: ['warn', '1대만 일함'], ok: ['good', '여유'], unknown: ['', '판단 불가'], empty: ['', '호스트 없음'],
};
const pctText = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const n1Class = (v) => (v === null || v === undefined ? 'muted' : v > 100 ? 'bad-text' : v > 90 ? 'warn-text-inline' : '');

/** '지금 → 1대 장애 시' 한 칸. */
function N1({ pct, n1 }) {
  if (pct === null || pct === undefined) return <span className="muted">—</span>;
  return (
    <span className="cl-n1" title="지금 사용률 → 가장 큰 호스트 1대가 빠졌을 때 남은 호스트 사용률">
      <span className="muted">{pct}%</span> → <b className={n1Class(n1)}>{pctText(n1)}</b>
    </span>
  );
}

const ratioText = (v) => (v === null || v === undefined ? '—' : `${v}:1`);
const ocClass = (v, warn) => (v === null || v === undefined ? 'muted' : v > warn ? 'warn-text-inline' : '');
// 과할당 참고 기준(서버 clusters.js VCPU_RATIO_WARN·VRAM_PCT_WARN 과 같은 값 — 워크로드마다 다르다).
const VCPU_WARN = 4;
const VRAM_WARN = 100;

/** 과할당 한 칸 — vCPU:pCPU 와 켜진 VM 메모리 ÷ 물리 메모리, 지금 → 1대 장애 시. */
/** 남은 날 → '12일' · '3개월' · '1년 넘게' (추정치라 큰 값은 거칠게) — 클러스터 표·컴퓨팅 칩 공용 */
export const runway = (d) => (d == null ? '—' : d > 365 ? '1년 넘게' : d >= 60 ? `${Math.round(d / 30)}개월` : `${Math.max(1, Math.round(d))}일`);

function Overcommit({ oc }) {
  if (!oc) return <span className="muted">—</span>;
  if (!oc.known) return <span className="muted" title={oc.reason || ''}>—</span>;
  const cpuTitle = oc.vcpuRatio === null ? (oc.unknownCpu ? `vCPU 를 못 읽은 VM ${oc.unknownCpu}대` : '물리 코어 수를 못 읽음(엣지 0.8.0 부터 보냄)') : `켜진 VM ${oc.vmsOn}대 vCPU ${oc.vcpu} ÷ 물리 코어 ${oc.pcores}`;
  const memTitle = oc.vramPct === null ? (oc.unknownMem ? `메모리를 못 읽은 VM ${oc.unknownMem}대` : '호스트 메모리를 못 읽음') : `켜진 VM 메모리 ${oc.vramGb}GB ÷ 일하는 호스트 메모리`;
  return (
    <span className="cl-oc">
      <span title={cpuTitle}>vCPU <span className={ocClass(oc.vcpuRatio, VCPU_WARN) || 'muted'}>{ratioText(oc.vcpuRatio)}</span>{oc.vcpuRatioN1 !== null && <> → <b className={ocClass(oc.vcpuRatioN1, VCPU_WARN)}>{ratioText(oc.vcpuRatioN1)}</b></>}</span>
      <span title={memTitle}>vRAM <span className={ocClass(oc.vramPct, VRAM_WARN) || 'muted'}>{pctText(oc.vramPct)}</span>{oc.vramPctN1 !== null && <> → <b className={ocClass(oc.vramPctN1, VRAM_WARN)}>{pctText(oc.vramPctN1)}</b></>}</span>
    </span>
  );
}

const BAL_TEXT = { cpu: 'CPU', mem: '메모리' };
/** 호스트 간 사용률 차이(가장 높은 − 가장 낮은, 일하는 호스트) — 쏠렸으면 주황(서버 cluster/balance.js 판정 그대로). */
function Balance({ b }) {
  if (!b || (!b.cpu && !b.mem)) return <span className="muted">—</span>;
  const one = (k) => {
    const x = b[k];
    if (!x) return null;
    const on = b.imbalanced && b.metric === k;
    return <span key={k} title={`${x.hot} ${x.max}% ↔ ${x.cool} ${x.min}%${x.partial ? ' · 값을 못 읽은 호스트는 뺌' : ''}`}>{BAL_TEXT[k]} <span className={on ? 'warn-text-inline' : 'muted'}>{on ? <b>{x.spread}%p</b> : `${x.spread}%p`}</span></span>;
  };
  return <span className="cl-oc">{one('cpu')}{one('mem')}</span>;
}

function Settings({ c }) {
  const out = [];
  if (c.ha === false) out.push(<span key="ha" className="badge warn" title="vSphere HA 꺼짐 — 호스트 장애 때 VM 을 다른 호스트에서 다시 켜지 않습니다">HA 꺼짐</span>);
  else if (c.ha === true && c.admission === false) out.push(<span key="ac" className="badge" title="HA 승인 제어 꺼짐 — 여유가 없어도 VM 을 켤 수 있습니다">승인 제어 꺼짐</span>);
  else if (c.ha === true) out.push(<span key="ha" className="muted small">HA</span>);
  if (c.drs === false) out.push(<span key="drs" className="badge" title="DRS 꺼짐">DRS 꺼짐</span>);
  else if (c.drs === true && c.drsMode && c.drsMode !== 'fullyAutomated') out.push(<span key="drs" className="badge" title={`DRS 기본 동작: ${c.drsMode}`}>DRS {c.drsMode === 'manual' ? '수동' : '부분 자동'}</span>);
  else if (c.drs === true) out.push(<span key="drs" className="muted small">DRS</span>);
  return out.length ? <span className="chips cl-set">{out}</span> : <span className="muted">—</span>;
}

export function ClusterTable({ rows, showVcenter = false, onPick = null, picked = null }) {
  return (
    <Table rows={rows} rowKey={(c) => `${c.vcenterId}-${c.key}`} empty="클러스터 정보가 없습니다." columns={[
      {
        key: 'name', title: '클러스터',
        // 고르기 없는 표는 컴퓨팅 › 가상화 그 vCenter 로(쏠렸으면 이동안 패널, 바닥나는 날 예측이 있으면 추이 패널을 연 채로)
        render: (c) => (onPick ? <button type="button" className={`linkish ${picked === c.key ? 'on' : ''}`} onClick={() => onPick(picked === c.key ? null : c.key)}><b>{c.name}</b></button>
          : <a href={`#/compute/virtual?vc=${c.vcenterId}${c.balance?.imbalanced ? `&bal=${encodeURIComponent(c.key)}` : c.forecast ? `&trend=${encodeURIComponent(c.key)}` : ''}`} title="컴퓨팅 › 가상화에서 보기"><b>{c.name}</b></a>),
      },
      ...(showVcenter ? [{ key: 'vcenterName', title: 'vCenter', render: (c) => <><a href={`#/corps/${c.corpId}/devices/${c.vcenterId}`}>{c.vcenterName}</a> <span className="muted small">{c.corpCode}{c.datacenterCode ? ` › ${c.datacenterCode}` : ''}</span></> }] : []),
      { key: 'activeCount', title: '호스트', render: (c) => (c.activeCount === c.hostCount ? `${c.hostCount}대` : <span title="연결됨·유지보수 아님인 호스트 / 전체">{c.activeCount}/{c.hostCount}대 일함</span>) },
      { key: 'ha', title: 'HA·DRS', nosort: true, render: (c) => <Settings c={c} /> },
      { key: 'cpuN1', title: 'CPU (지금 → 1대 장애 시)', render: (c) => <N1 pct={c.cpuPct} n1={c.cpuN1} /> },
      { key: 'memN1', title: '메모리 (지금 → 1대 장애 시)', render: (c) => <N1 pct={c.memPct} n1={c.memN1} /> },
      { key: 'overcommit', title: '과할당 (지금 → 1대 장애 시)', sort: (c) => (c.overcommit?.known ? c.overcommit.vcpuRatio : null), render: (c) => <Overcommit oc={c.overcommit} /> },
      { key: 'forecast', title: '1대 장애 시 100%까지', sort: (c) => c.forecast?.daysToFull ?? null,
        render: (c) => (c.forecast ? <span className={c.forecast.daysToFull <= 30 ? 'warn-text-inline' : ''} title={`최근 30일 하루 최고값의 직선(추정) — 지금 ${c.forecast.current}%, 하루 +${c.forecast.slopePerDay}%p`}>약 {runway(c.forecast.daysToFull)} <span className="muted small">{c.forecast.resource === 'cpu' ? 'CPU' : '메모리'}</span></span> : <span className="muted">—</span>) },
      { key: 'balance', title: '호스트 간 차이', sort: (c) => (c.balance?.imbalanced ? c.balance[c.balance.metric].spread : Math.max(c.balance?.cpu?.spread ?? -1, c.balance?.mem?.spread ?? -1)), render: (c) => <Balance b={c.balance} /> },
      { key: 'status', title: '상태', sort: (c) => ['over', 'tight', 'single', 'unknown', 'ok', 'empty'].indexOf(c.status), render: (c) => { const [cls, label] = STATUS[c.status] || ['', c.status]; return <span className={`badge ${cls}`}>{label}</span>; } },
    ]} />
  );
}

const ghz = (mhz) => (mhz === null ? '—' : `${Math.round(mhz / 100) / 10}GHz`);
const gib = (mb) => (mb === null ? '—' : `${Math.round(mb / 1024)}GB`);

function HostRows({ cluster, corpId }) {
  const rows = cluster.hosts.map((h) => ({ ...h, id: h.name }));
  return (
    <div className="cl-hosts">
      <h4>{cluster.name} — 호스트 {rows.length}대</h4>
      <Table rows={rows} empty="소속 호스트가 없습니다." columns={[
        { key: 'name', title: '호스트', render: (h) => (h.deviceId ? <a href={`#/corps/${corpId}/devices/${h.deviceId}`}><b>{h.name}</b></a> : <b>{h.name}</b>) },
        { key: 'connection', title: '상태', render: (h) => (h.maintenance ? <span className="badge">유지보수</span> : h.connection === 'connected' ? <span className="muted">연결됨</span> : <span className="badge bad">{h.connection}</span>) },
        { key: 'cpuUsed', title: 'CPU 사용 / 용량', render: (h) => `${ghz(h.cpuUsed)} / ${ghz(h.cpuTotal)}` },
        { key: 'memUsedMb', title: '메모리 사용 / 용량', render: (h) => `${gib(h.memUsedMb)} / ${gib(h.memTotalMb)}` },
      ]} />
    </div>
  );
}

/** vCenter 장비 상세 — 이 vCenter 의 클러스터. 이름을 누르면 호스트별 용량. */
export function VcenterClusters({ rows, warn }) {
  const [picked, setPicked] = useState(null);
  if (!rows?.length) return null;
  const over = rows.filter((c) => c.status === 'over').length;
  const sel = rows.find((c) => c.key === picked);
  return (
    <Card title={`클러스터 ${rows.length}개`} actions={<span className="muted small">{warn ? `메모리 N+1 경고 ${warn}%` : 'N+1 경고 끔'}{over ? ` · 부족 ${over}` : ''} · {fmtTime(rows[0].updatedAt)}</span>}>
      <ClusterTable rows={rows} onPick={setPicked} picked={picked} />
      {sel && <HostRows cluster={sel} corpId={sel.corpId} />}
      <p className="muted small" style={{ marginBottom: 0 }}>1대 장애 시 = 일하는 호스트(연결됨·유지보수 아님) 사용량 합 ÷ 가장 큰 호스트를 뺀 용량. 지금 사용량으로 본 추정이며 HA 승인 제어(예약 기준)와는 다릅니다.
        메모리가 기준 이상이면 '클러스터 N+1 부족' 이벤트가 열립니다. CPU 는 순간 사용량이라 화면에만 보입니다. 클러스터 이름을 누르면 호스트별 용량이 보입니다.</p>
      <p className="muted small" style={{ marginBottom: 0 }}>과할당 = 켜진 VM 의 vCPU 합 ÷ 일하는 호스트 물리 코어 합, 켜진 VM 메모리 합 ÷ 물리 메모리 합(VM 목록 기준). 참고 기준 vCPU {VCPU_WARN}:1 · 메모리 {VRAM_WARN}% 를 넘으면 주황으로 보이며 이벤트는 열지 않습니다 — 알맞은 값은 워크로드마다 다릅니다.</p>
    </Card>
  );
}

/** ESXi 장비 상세 — 이 호스트가 속한 클러스터. 없으면 숨긴다. */
export function HostCluster({ rows }) {
  if (!rows?.length) return null;
  return (
    <Card title={`소속 클러스터 ${rows.map((c) => c.name).join(', ')}`}>
      <ClusterTable rows={rows} showVcenter />
      <p className="muted small" style={{ marginBottom: 0 }}>가장 큰 호스트 1대가 빠졌을 때 남은 호스트 사용률입니다(이 호스트가 아니라 가장 나쁜 경우 기준). vCenter 를 누르면 호스트별 용량이 보입니다.</p>
    </Card>
  );
}

/** 현황 — 호스트 1대 장애를 버티지 못하거나 빠듯한 클러스터. 없으면 숨긴다. */
export function HotClusters({ corpId = '' }) {
  const [d, setD] = useState(null);
  useEffect(() => { get(`/api/clusters?status=over,tight,single&limit=10${corpId ? `&corpId=${corpId}` : ''}`).then(setD, () => setD(null)); }, [corpId]);
  if (!d?.rows.length) return null;
  const s = d.summary;
  const n = s.over + s.tight + s.single;
  return (
    <Card title={`N+1 여유 없는 클러스터 ${n}곳`} actions={<span className="muted small">전체 {s.total}곳 · 부족 {s.over} · 빠듯함 {s.tight} · 1대만 일함 {s.single}{s.haOff ? ` · HA 꺼짐 ${s.haOff}` : ''}</span>}>
      <ClusterTable rows={d.rows} showVcenter />
      {n > d.rows.length && <p className="muted small">나쁜 순 {d.rows.length}곳만 보입니다.</p>}
      <p className="muted small" style={{ marginBottom: 0 }}>호스트 1대(가장 큰 것)가 빠졌을 때 남은 호스트 사용률 — 100% 넘으면 부족, 90% 넘으면 빠듯함. vCenter 를 누르면 호스트별 용량이 보입니다.</p>
    </Card>
  );
}

/** 용량 화면 — 과할당이 참고 기준(vCPU 4:1 · 메모리 100%)을 넘은 클러스터, 큰 순. 없으면 숨긴다. */
export function OvercommitClusters({ corpId = '' }) {
  const [d, setD] = useState(null);
  useEffect(() => { get(`/api/clusters?overcommit=1&limit=10${corpId ? `&corpId=${corpId}` : ''}`).then(setD, () => setD(null)); }, [corpId]);
  if (!d?.rows.length) return null;
  return (
    <Card title={`과할당 많은 클러스터 ${d.matched}곳`} actions={<span className="muted small">참고 기준 vCPU {VCPU_WARN}:1 · 메모리 {VRAM_WARN}%</span>}>
      <ClusterTable rows={d.rows} showVcenter />
      {d.matched > d.rows.length && <p className="muted small">큰 순 {d.rows.length}곳만 보입니다.</p>}
      <p className="muted small" style={{ marginBottom: 0 }}>켜진 VM 의 vCPU·메모리 합을 일하는 호스트의 물리 코어·메모리와 견줍니다(VM 목록 기준). 기준을 넘었다고 바로 문제는 아니며, CPU 준비율·메모리 회수가 함께 오르면 VM 을 옮기거나 호스트를 늘릴 때입니다.</p>
    </Card>
  );
}

/** 용량 화면 — 호스트끼리 사용률이 쏠린 클러스터, 차이 큰 순. 없으면 숨긴다. 이름을 누르면 가상화 탭의 이동안 패널로. */
export function ImbalancedClusters({ corpId = '' }) {
  const [d, setD] = useState(null);
  useEffect(() => { get(`/api/clusters?imbalance=1&limit=10${corpId ? `&corpId=${corpId}` : ''}`).then(setD, () => setD(null)); }, [corpId]);
  if (!d?.rows.length) return null;
  return (
    <Card title={`쏠린 클러스터 ${d.matched}곳`} actions={<span className="muted small">호스트 간 차이 30%p 이상 · 가장 높은 곳 70% 이상</span>}>
      <Table rows={d.rows} rowKey={(c) => `${c.vcenterId}-${c.key}`} columns={[
        { key: 'name', title: '클러스터', render: (c) => <a href={`#/compute/virtual?vc=${c.vcenterId}&bal=${encodeURIComponent(c.key)}`}><b>{c.name}</b></a> },
        { key: 'vcenterName', title: 'vCenter', render: (c) => <>{c.vcenterName} <span className="muted small">{c.corpCode}{c.datacenterCode ? ` › ${c.datacenterCode}` : ''}</span></> },
        { key: 'spread', title: '차이', sort: (c) => c.balance[c.balance.metric].spread, render: (c) => <b className="warn-text-inline">{BAL_TEXT[c.balance.metric]} {c.balance[c.balance.metric].spread}%p</b> },
        { key: 'hosts', title: '가장 높은 ↔ 가장 낮은 호스트', nosort: true, render: (c) => { const x = c.balance[c.balance.metric]; return <span className="small">{x.hot} <b>{x.max}%</b> ↔ {x.cool} {x.min}%{x.partial && <span className="muted"> · 못 읽은 호스트 뺌</span>}</span>; } },
        { key: 'ha', title: 'DRS', nosort: true, render: (c) => <Settings c={c} /> },
      ]} />
      {d.matched > d.rows.length && <p className="muted small">차이 큰 순 {d.rows.length}곳만 보입니다.</p>}
      <p className="muted small" style={{ marginBottom: 0 }}>같은 클러스터의 일하는 호스트(연결됨·유지보수 아님)끼리 지금 사용률을 견줍니다. 클러스터 이름을 누르면 가상화 화면에서 어느 VM 을 어디로 옮기면 되는지(추정)와 PowerCLI 초안을 봅니다 — 포탈은 VM 을 옮기지 않습니다.</p>
    </Card>
  );
}
