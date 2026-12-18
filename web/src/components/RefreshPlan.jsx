import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';
import Table from './Table.jsx';

// 서버 교체 계획 — 계산은 서버 compute/refresh.js 하나. 여기서는 분기 묶음을 고르고 보여 주기만 한다.
const MONTHS = [6, 12, 24];
const DUE_KIND = { warranty: '보증 끝', eol: 'EOL' };
const TIERS = { 1: '핵심', 2: '중요', 3: '일반' };
const qs = (o) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined)); return p.toString() ? `?${p}` : ''; };
const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const shortLabel = (key) => (key === 'past' ? '지남' : `${key.slice(2, 4)}년 ${key.slice(-1)}분기`);

/** 한 번에 뺄 수 있는 대수 — 배지 색과 글. */
export function batchBadge(c) {
  if (c.status === 'all') return <span className="badge good">한 번에 다({c.dueWorking}대)</span>;
  if (c.status === 'some') return <span className="badge warn">한 번에 {c.batch}대씩 · {c.rounds}번</span>;
  if (c.status === 'none') return <span className="badge bad">한 대도 못 뺌</span>;
  if (c.status === 'out') return <span className="badge maint">이미 빠져 있음</span>;
  return <span className="muted small">값을 못 읽어 판단 안 함</span>;
}

export function dueText(due) {
  const cls = due.days < 0 ? 'bad-text' : due.days <= 90 ? 'warn-text-inline' : '';
  return (
    <span className="rf-due">
      <span>{DUE_KIND[due.kind]} {due.ymd}</span>
      <span className={`small ${cls || 'muted'}`}>{due.days < 0 ? `${-due.days}일 지남` : due.days === 0 ? '오늘' : `${due.days}일 뒤`}</span>
    </span>
  );
}

export function SvcChips({ list }) {
  if (!list.length) return <span className="muted">—</span>;
  return (
    <span className="chips rf-svcs">
      {list.slice(0, 4).map((x) => (
        <a key={x.id} className={`badge ${x.via ? '' : 'rf-svc'}`} href={`#/compute/services?svc=${x.id}`} title={x.via ? `${x.via} 를 써서 간접으로 걸림` : `${TIERS[x.tier] || ''} 서비스`}>
          {x.name}{x.via ? '(간접)' : ''}
        </a>
      ))}
      {list.length > 4 && <span className="muted small">외 {list.length - 4}</span>}
    </span>
  );
}

function roleOf(s) {
  if (s.type !== 'esxi_host') return '서버';
  return s.role?.cluster ? `ESXi · ${s.role.cluster}` : 'ESXi · 클러스터 모름';
}

/**
 * 보증 만료·EOL 이 다가오는 물리 서버를 분기로 묶어, 걸린 서비스·켜진 VM 과 클러스터에서 한 번에 뺄 수 있는 대수를 보여 준다.
 * 컴퓨팅 › 물리 서버 아래(전체 폭).
 */
export default function RefreshPlan({ corpId = '' }) {
  const [months, setMonths] = useState(12);
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [pick, setPick] = useState(null);
  useEffect(() => {
    let live = true;
    setD(null); setError(null);
    get(`/api/compute/refresh${qs({ corpId, months })}`).then((x) => { if (live) setD(x); }, (e) => { if (live) setError(e); });
    return () => { live = false; }; // 늦게 온 이전 응답은 버린다
  }, [corpId, months]);
  const seg = (
    <span className="seg" role="group" aria-label="볼 기간">
      {MONTHS.map((m) => <button key={m} type="button" className={months === m ? 'on' : ''} aria-pressed={months === m} onClick={() => setMonths(m)}>{m}개월</button>)}
    </span>
  );
  const title = '서버 교체 계획';
  if (error) return <Card title={title} actions={seg}><ErrorBox error={error} /></Card>;
  if (!d) return <Card title={title} actions={seg}><div className="muted">불러오는 중…</div></Card>;
  const max = Math.max(1, ...d.buckets.map((b) => b.servers.length));
  const cur = d.buckets.find((b) => b.key === pick) || d.buckets[0]; // 처음엔 가장 급한 묶음(이미 지남이 있으면 그것)
  return (
    <Card title={title} actions={seg}>
      <div className="hr-sum">
        {d.totals.servers ? (
          <>
            <span><b>{d.totals.servers}대</b> <span className="muted small">(ESXi {d.totals.esxi} · 서버 {d.totals.server})</span> — {d.until}(분기 끝)까지 보증·EOL 이 끝나거나 이미 끝남</span>
            {d.totals.past > 0 && <span className="badge bad">이미 지남 {d.totals.past}대</span>}
            {d.totals.blocked > 0 && <span className="badge warn">한 대도 못 빼는 클러스터 {d.totals.blocked}곳</span>}
            {d.totals.services > 0 && <span className="muted small">걸린 서비스 {d.totals.services}개</span>}
          </>
        ) : <span className="muted">{months}개월 안에 보증·EOL 이 끝나는 물리 서버가 없습니다.</span>}
        {d.totals.unknown > 0 && <span className="muted small">보증·EOL 날짜 모름 {d.totals.unknown}/{d.totals.all}대 — 계획에 넣지 않음</span>}
      </div>
      {d.buckets.length > 0 && (
        <div className="rf-qs" role="group" aria-label="분기">
          {d.buckets.map((b) => {
            const blocked = b.clusters.filter((c) => c.status === 'none').length;
            return (
              <button key={b.key} type="button" className={`rf-q ${b.key === 'past' ? 'past' : ''} ${cur?.key === b.key ? 'on' : ''}`} aria-pressed={cur?.key === b.key} onClick={() => setPick(b.key)}>
                <span className="rf-q-h"><b>{b.label}</b><span className="muted small">{b.range}</span></span>
                <span className="rf-q-n"><b>{b.servers.length}</b>대</span>
                <span className="rf-bar" aria-hidden="true">
                  <span className="esxi" style={{ width: `${(b.esxi / max) * 100}%` }} />
                  <span className="srv" style={{ width: `${(b.server / max) * 100}%` }} />
                </span>
                <span className="rf-q-f small muted"><span>ESXi {b.esxi}</span><span>서버 {b.server}</span>{b.services > 0 && <span>서비스 {b.services}</span>}</span>
                {blocked > 0 && <span className="badge bad small">못 빼는 클러스터 {blocked}</span>}
              </button>
            );
          })}
        </div>
      )}
      {cur && (
        <div className="rf-body">
          <div className="rf-models">
            <span className="muted small">{cur.label} 모델</span>
            {cur.models.map((m) => <span key={`${m.vendor}|${m.model}`} className="badge">{[m.vendor, m.model].filter(Boolean).join(' ') || '모델 모름'} ×{m.n}</span>)}
            {cur.modelsMore > 0 && <span className="muted small">외 {cur.modelsMore}종</span>}
          </div>
          {cur.clusters.length > 0 && (
            <>
              <h4 className="rf-h">클러스터 — 끝나는 호스트를 한 번에 몇 대까지 뺄 수 있나</h4>
              <Table rows={cur.clusters} rowKey={(c) => `${c.vcenterId}|${c.cluster}`} columns={[
                { key: 'cluster', title: '클러스터', render: (c) => <span className="hr-cl"><b>{c.cluster}</b><span className="muted small">{c.vcenter}{c.ha === false ? ' · HA 꺼짐' : ''}</span></span> },
                { key: 'batch', title: '한 번에', sort: (c) => c.batch ?? -1, render: batchBadge },
                { key: 'due', title: '끝나는 호스트', sort: (c) => c.due, render: (c) => (
                  <span className="hr-cl"><span><b>{c.due}</b>/{c.hosts}대</span><span className="muted small">{c.names.slice(0, 2).join(', ')}{c.names.length > 2 ? ` 외 ${c.names.length - 2}` : ''}</span></span>
                ) },
                { key: 'all', title: '한꺼번에 빼면 메모리 · CPU', sort: (c) => c.all?.mem?.after ?? -1, render: (c) => (!c.all ? <span className="muted">—</span>
                  : c.all.status === 'none' ? <span className="bad-text small">남는 호스트 없음</span>
                    : <span className={c.all.status === 'over' ? 'bad-text' : c.all.status === 'tight' ? 'warn-text-inline' : ''}>{pct(c.all.mem?.after)} · {pct(c.all.cpu?.after)}</span>) },
                { key: 'go', title: '', nosort: true, render: (c) => (c.dueWorking
                  ? <a className="small" href={`#/compute/virtual${qs({ corpId, vc: c.vcenterId, out: c.names.join(',') })}`} title="가상화 화면 '호스트를 빼면?' — 멈추는 서비스 역할까지">빼 보기 ›</a> : null) },
              ]} />
            </>
          )}
          <h4 className="rf-h">서버 {cur.servers.length}대</h4>
          <Table rows={cur.servers} rowKey={(s) => s.id} limit={15} columns={[
            { key: 'name', title: '서버', render: (s) => (
              <span className="hr-cl"><a href={`#/compute/server?id=${s.id}`}><b>{s.name}</b></a>
                <span className="muted small">{s.corpCode} › {s.datacenterCode}{s.model ? ` · ${s.model}` : ''}</span></span>
            ) },
            { key: 'due', title: '기한', sort: (s) => s.due.days, render: (s) => dueText(s.due) },
            { key: 'services', title: '걸린 서비스', sort: (s) => s.services.length, render: (s) => <SvcChips list={s.services} /> },
            { key: 'role', title: '쓰임새', sort: roleOf, render: (s) => <span className={`badge ${s.type === 'esxi_host' ? 'cmp-esxi' : ''}`}>{roleOf(s)}</span> },
            { key: 'vmsOn', title: '켜진 VM', sort: (s) => s.vmsOn ?? -1, render: (s) => (s.vmsOn === null ? <span className="muted">—</span> : <>{s.vmsOn}<span className="muted small">/{s.vms}</span></>) },
          ]} />
        </div>
      )}
      {d.services.length > 0 && (
        <>
          <h4 className="rf-h">걸린 서비스 — {months}개월 안</h4>
          <Table rows={d.services} rowKey={(x) => x.id} limit={10} columns={[
            { key: 'name', title: '서비스', render: (x) => <span className="hr-cl"><a href={`#/compute/services?svc=${x.id}`}><b>{x.name}</b></a><span className="muted small">{x.corpCode} · service:{x.key}</span></span> },
            { key: 'servers', title: '교체 대상 서버', render: (x) => <b>{x.servers}대</b> },
            { key: 'first', title: '가장 이른 기한', sort: (x) => x.firstDays, render: (x) => <span className="rf-due"><span>{x.first}</span><span className={`small ${x.firstDays < 0 ? 'bad-text' : x.firstDays <= 90 ? 'warn-text-inline' : 'muted'}`}>{x.firstDays < 0 ? `${-x.firstDays}일 지남` : `${x.firstDays}일 뒤`}</span></span> },
            { key: 'tier', title: '등급', render: (x) => <span className={`svc-tier t${x.tier}`}>{TIERS[x.tier] || x.tier}</span> },
            { key: 'buckets', title: '분기별', nosort: true, render: (x) => (
              <span className="chips">{Object.entries(x.buckets).map(([k, n]) => <button key={k} type="button" className={`badge rf-bk ${cur?.key === k ? 'on' : ''}`} onClick={() => setPick(k)}>{shortLabel(k)} {n}</button>)}</span>
            ) },
          ]} />
        </>
      )}
      <p className="muted small" style={{ marginBottom: 0 }}>
        기한 = 보증 끝(등록부 또는 벤더 조회)과 EOL 중 이른 날. 한 번에 뺄 수 있는 대수는 끝나는 호스트를 큰 것부터 빼도 남는 호스트가 지금 사용량을 {d.tightPct}% 아래로 받는 대수입니다(추정 — '호스트를 빼면?' 과 같은 기준).
        지금 값이라 바쁜 시간대·HA 예약·DRS 규칙은 따로 확인하세요. 서비스는 그 서버(ESXi 면 그 위 VM)가 속한 것이고, 간접은 그 서비스를 쓰는 서비스입니다.
      </p>
    </Card>
  );
}
