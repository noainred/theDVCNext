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
        render: (c) => (onPick ? <button type="button" className={`linkish ${picked === c.key ? 'on' : ''}`} onClick={() => onPick(picked === c.key ? null : c.key)}><b>{c.name}</b></button> : <b>{c.name}</b>),
      },
      ...(showVcenter ? [{ key: 'vcenterName', title: 'vCenter', render: (c) => <><a href={`#/corps/${c.corpId}/devices/${c.vcenterId}`}>{c.vcenterName}</a> <span className="muted small">{c.corpCode}{c.datacenterCode ? ` › ${c.datacenterCode}` : ''}</span></> }] : []),
      { key: 'activeCount', title: '호스트', render: (c) => (c.activeCount === c.hostCount ? `${c.hostCount}대` : <span title="연결됨·유지보수 아님인 호스트 / 전체">{c.activeCount}/{c.hostCount}대 일함</span>) },
      { key: 'ha', title: 'HA·DRS', nosort: true, render: (c) => <Settings c={c} /> },
      { key: 'cpuN1', title: 'CPU (지금 → 1대 장애 시)', render: (c) => <N1 pct={c.cpuPct} n1={c.cpuN1} /> },
      { key: 'memN1', title: '메모리 (지금 → 1대 장애 시)', render: (c) => <N1 pct={c.memPct} n1={c.memN1} /> },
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
