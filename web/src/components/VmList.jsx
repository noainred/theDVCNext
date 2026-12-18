import React, { useEffect, useRef, useState } from 'react';
import { get, fmtTime } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';
import Table from './Table.jsx';

// 가상 머신 목록 — 엣지가 vCenter 에서 읽어 보낸 VM. 범위(법인·데이터센터·vCenter·호스트)는 props 로, 찾기·전원·점검 항목은 화면에서 고른다.
// 점검 항목 수(요약)는 찾기·전원·항목 필터와 상관없이 범위 전체 기준이다.
const POWER = [['', '전체'], ['on', '켜짐'], ['off', '꺼짐'], ['suspended', '일시 중지']];
const POWER_BADGE = { on: ['켜짐', 'good'], off: ['꺼짐', ''], suspended: ['일시 중지', 'warn'] };
export const TOOLS_RUN = { guestToolsRunning: '실행 중', guestToolsNotRunning: '꺼짐', guestToolsExecutingScripts: '스크립트 실행 중' };
export const TOOLS_VER = {
  guestToolsCurrent: '최신', guestToolsNeedUpgrade: '업그레이드 필요', guestToolsNotInstalled: '미설치', guestToolsUnmanaged: '직접 관리',
  guestToolsTooOld: '너무 낮음', guestToolsSupportedOld: '지원(구버전)', guestToolsSupportedNew: '지원(신버전)', guestToolsTooNew: '너무 높음', guestToolsBlacklisted: '사용 금지 버전',
};
const DAY = 86400000;
const days = (ms) => Math.floor(ms / DAY);
// 점검 항목 중 주황 배지가 아닌 것(정보성) — 나머지는 warn
export const SOFT_FLAGS = new Set(['toolsOld', 'offLong', 'osEolSoon']);

/** 게스트 OS 수명(서버 vms/guestOs.js 판정) → 한 줄. 판정하지 않은 이름(null)은 null. */
export function osLifeText(l) {
  if (!l) return null;
  if (l.state === 'ended') {
    if (l.older) return `지원 종료(${l.endDate} 이전)`;
    const ago = -l.days;
    return `지원 종료 ${l.endDate} · ${ago >= 365 ? `${Math.floor(ago / 365)}년` : `${ago}일`} 지남`;
  }
  if (l.state === 'soon') return `지원 종료 ${l.endDate} · ${l.days}일 남음`;
  return `지원 ${l.endDate}까지`;
}

export default function VmList({ corpId, datacenterId, vcenterId, hostId, showCorp = false, title = '가상 머신', initialFlag = '', initialQ = '', initialNet = '', initialVlan = '', hideEmpty = false }) {
  const [q, setQ] = useState(initialQ);
  const [net, setNet] = useState(initialNet); // 네트워크(포트그룹) 이름이 정확히 같은 VM — 가상화·VM 화면에서 넘어옴
  const [vlan, setVlan] = useState(/^\d{1,4}$/.test(initialVlan) ? initialVlan : ''); // VLAN 번호 — 그 VLAN 포트그룹(분산·표준)에 붙은 VM(서버 vms/vlan.js)
  const [qApplied, setQApplied] = useState(initialQ);
  const [power, setPower] = useState('');
  const [flag, setFlag] = useState(initialFlag);
  const [limit, setLimit] = useState(200);
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);

  // 찾기 칸은 입력을 멈춘 뒤 0.3초에 적용한다.
  useEffect(() => { const h = setTimeout(() => setQApplied(q.trim()), 300); return () => clearTimeout(h); }, [q]);
  useEffect(() => {
    const p = new URLSearchParams();
    if (corpId) p.set('corpId', corpId);
    if (datacenterId) p.set('datacenterId', datacenterId);
    if (vcenterId) p.set('vcenterId', vcenterId);
    if (hostId) p.set('hostId', hostId);
    if (qApplied) p.set('q', qApplied);
    if (power) p.set('power', power);
    if (flag) p.set('flag', flag);
    if (net) p.set('net', net);
    if (vlan) p.set('vlan', vlan);
    p.set('limit', limit);
    const my = ++seq.current;
    setError(null);
    get(`/api/vms?${p}`).then((r) => { if (my === seq.current) setD(r); }, (e) => { if (my === seq.current) setError(e); });
  }, [corpId, datacenterId, vcenterId, hostId, qApplied, power, flag, net, vlan, limit]);

  if (error && !d) return hideEmpty ? null : <Card title={title}><ErrorBox error={error} /></Card>;
  if (!d) return hideEmpty ? null : <Card title={title}><div className="muted">불러오는 중…</div></Card>;
  const s = d.summary;
  if (hideEmpty && !s.total) return null;
  const now = Date.now();
  if (!s.total && !d.sync.length) {
    return (
      <Card title={title}>
        <p className="muted" style={{ margin: 0 }}>아직 받은 VM 목록이 없습니다. 법인 엣지(0.4.0 이상)가 vCenter 를 수집하면 VM 목록을 함께 보냅니다(vCenter 설정 파일에서 "vms": false 면 보내지 않음).</p>
      </Card>
    );
  }
  const stale = d.sync.filter((x) => x.stale);
  const columns = [
    { key: 'name', title: '이름', render: (v) => <><a href={`#/compute/vm?vc=${v.vcenterId}&key=${encodeURIComponent(v.key)}`}><b>{v.name}</b></a>{v.guestOs && <div className="muted small">{v.guestOs}{v.osLife && v.osLife.state !== 'ok' && <span className={v.osLife.state === 'ended' ? 'warn-text-inline' : ''}> · {osLifeText(v.osLife)}</span>}</div>}</> },
    ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (v) => <a href={`#/corps/${v.corpId}/vms`}>{v.corpCode}</a> }] : []),
    { key: 'service', title: '서비스', sort: (v) => v.service?.name ?? null, render: (v) => (v.service ? <a href={`#/compute/services?svc=${v.service.id}`}>{v.service.name}</a> : <span className="muted">—</span>) },
    { key: 'power', title: '전원', render: (v) => (v.power ? <span className={`badge ${POWER_BADGE[v.power][1]}`}>{POWER_BADGE[v.power][0]}</span> : <span className="muted">—</span>) },
    // 호스트 → 물리 서버 화면, vCenter → 컴퓨팅 › 가상화(그 vCenter 지도)
    ...(hostId ? [] : [{ key: 'host', title: '호스트', render: (v) => (v.hostId ? <a href={`#/compute/server?id=${v.hostId}`}>{v.host}</a> : v.host || <span className="muted">—</span>) }]),
    ...(vcenterId ? [] : [{ key: 'vcenterName', title: 'vCenter', render: (v) => <><a href={`#/compute/virtual?vc=${v.vcenterId}`}>{v.vcenterName}</a>{v.datacenterCode && <span className="muted"> · {v.datacenterCode}</span>}</> }]),
    { key: 'size', title: 'vCPU · 메모리', sort: (v) => v.memMb, render: (v) => (v.cpu === null && v.memMb === null ? <span className="muted">—</span> : `${v.cpu ?? '—'} · ${v.memMb === null ? '—' : `${Math.round((v.memMb / 1024) * 10) / 10}GB`}`) },
    {
      key: 'use', title: '사용률', sort: (v) => v.cpuPct ?? null,
      render: (v) => (v.cpuPct == null && v.memPct == null ? <span className="muted" title="켜진 VM 의 마지막 표본(엣지 0.10.0+)">—</span>
        : <span className="small" title="마지막 표본 — CPU · 활성 메모리"><span className={v.cpuPct >= 90 ? 'warn-text-inline' : ''}>CPU {v.cpuPct ?? '—'}%</span><div className={v.memPct >= 90 ? 'warn-text-inline' : 'muted'}>메모리 {v.memPct ?? '—'}%</div>
          {(v.balloonMb > 0 || v.swapMb > 0) && <div className="warn-text-inline" title="호스트가 회수 중인 메모리 — 벌룬 · 호스트 스왑(엣지 0.19.0+)">회수 {Math.round(((v.balloonMb || 0) + (v.swapMb || 0)) / 102.4) / 10}GB</div>}</span>),
    },
    { key: 'committedGb', title: '디스크(GB)', render: (v) => (v.committedGb === null ? <span className="muted">—</span> : v.committedGb) },
    // IP 아래 붙은 네트워크(포트그룹, 엣지 0.17.0+) — 모르면 적지 않음
    { key: 'ip', title: 'IP · 네트워크', sort: (v) => v.ip || null, render: (v) => <>{v.ip || <span className="muted">—</span>}{v.networks?.length > 0 && <div className="muted small">{v.networks.join(', ')}</div>}</> },
    // Tools 상태는 따로 열을 두지 않는다 — 꺼짐·없음·업그레이드 필요는 '점검' 에, 나머지는 VM 화면에
    {
      key: 'snapshots', title: '스냅숏', sort: (v) => (v.snapshots ? v.oldestSnapshotAt : null),
      render: (v) => (v.snapshots ? <span title={`가장 오래된 것 ${fmtTime(v.oldestSnapshotAt)}`}>{v.snapshots}개{v.oldestSnapshotAt && ` · ${days(now - v.oldestSnapshotAt)}일`}</span> : <span className="muted">없음</span>),
    },
    {
      key: 'flags', title: '점검', sort: (v) => v.flags.length || null,
      render: (v) => (v.flags.length ? <span className="chips" style={{ flexWrap: 'wrap', maxWidth: 220 }}>{v.flags.map((f) => <span key={f} className={`badge ${SOFT_FLAGS.has(f) ? '' : 'warn'}`}>{d.flags[f]}</span>)}</span> : <span className="muted">—</span>),
    },
  ];
  return (
    <Card title={`${title} ${s.total}대`} actions={<span className="muted small">켜짐 {s.on} · 꺼짐 {s.off}{s.suspended ? ` · 일시 중지 ${s.suspended}` : ''}</span>}>
      <ErrorBox error={error} />
      {stale.length > 0 && (
        <div className="note">VM 목록이 3시간 넘게 오지 않은 vCenter: {stale.map((x) => `${x.name}(${fmtTime(x.reportedAt)})`).join(', ')} — 그 사이 바뀐 VM 은 반영되지 않았습니다.</div>
      )}
      <div className="chips" role="group" aria-label="점검 항목" style={{ marginBottom: 8 }}>
        {Object.entries(d.flags).map(([k, label]) => (
          <button key={k} type="button" className={`chip ${flag === k ? 'on' : ''}`} aria-pressed={flag === k} onClick={() => { setFlag(flag === k ? '' : k); setLimit(200); }}>
            {label} <b>{s[k] ?? 0}</b>
          </button>
        ))}
      </div>
      <div className="vm-filters">
        <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setLimit(200); }} placeholder="이름·IP·네트워크·게스트 OS·호스트" aria-label="VM 찾기" />
        <div className="seg" role="group" aria-label="전원">
          {POWER.map(([k, t]) => <button key={k || 'all'} className={power === k ? 'on' : ''} aria-pressed={power === k} onClick={() => { setPower(k); setLimit(200); }}>{t}</button>)}
        </div>
        {net && <button type="button" className="chip on" onClick={() => { setNet(''); setLimit(200); }} title="네트워크 거르기 풀기">네트워크 {net} · {d.total}대 ✕</button>}
        {vlan && <button type="button" className="chip on" onClick={() => { setVlan(''); setLimit(200); }} title={d?.vlan ? `분산 포트그룹 ${d.vlan.dvpgPgs}개(vCenter ${d.vlan.dvpgVcs}곳) · 표준 포트그룹 ${d.vlan.stdPgs}개(호스트 ${d.vlan.stdHosts}대) — 트렁크는 세지 않음` : 'VLAN 거르기 풀기'}>VLAN {vlan} · {d.total}대 ✕</button>}
      </div>
      <Table rows={d.rows} rowKey={(v) => `${v.vcenterId}-${v.key}`} columns={columns} empty="조건에 맞는 VM 이 없습니다." />
      {d.total > d.rows.length && (
        <p className="muted small">
          {d.total}대 중 이름순 {d.rows.length}대를 보입니다.{' '}
          {limit < 1000 ? <button type="button" className="linkish" onClick={() => setLimit(Math.min(1000, limit + 200))}>200대 더 보기</button> : '찾기나 필터로 좁혀 보세요.'}
        </p>
      )}
      <p className="muted small" style={{ marginBottom: 0 }}>
        점검 기준: 스냅숏은 {d.snapshotDays}일 넘게 남아 있으면(VMware 권장 72시간) · 오래 꺼짐은 꺼진 것을 본 때(처음 본 VM 은 처음 본 때)부터 {d.offDays}일 · Tools 와 경보 상태는 vCenter 판정.
        OS 지원 종료는 VM 설정의 게스트 OS 이름과 벤더 무상 보안 업데이트 종료일({d.osLifeAsOf} 확인, 유상 연장 지원 제외)로 봅니다 — 판을 적지 않은 이름('Windows Server 2016 or later'·'Ubuntu Linux')은 판정하지 않습니다.
        목록은 엣지가 바뀌었을 때·1시간마다 보냅니다(마지막 {d.sync.length ? fmtTime(Math.max(...d.sync.map((x) => x.reportedAt))) : '—'}).
      </p>
    </Card>
  );
}
