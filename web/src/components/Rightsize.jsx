import React, { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';
import Table from './Table.jsx';
import TrendChart from './TrendChart.jsx';

// VM 크기 맞추기(추정) — 판정은 서버 capacity/rightsize.js 하나(sizeVerdict). 여기서는 보여 주기만 하고, 기준 숫자는 응답의 thresholds 를 쓴다.
const DAY = 86400000;
const qs = (o) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined)); return p.toString() ? `?${p}` : ''; };
const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const gbOf = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 10) / 10}GB`);

/** 제안 한 줄 — 'vCPU 8 → 2 · 메모리 16GB → 4GB'. 바꿀 것이 없는 쪽은 뺀다. */
export function sizeText(cpu, memGb, v) {
  const parts = [];
  if (v.cpuTo !== null && v.cpuTo !== undefined && v.cpuTo !== cpu) parts.push(`vCPU ${cpu} → ${v.cpuTo}`);
  if (v.memGbTo !== null && v.memGbTo !== undefined && memGb !== null && v.memGbTo !== memGb) parts.push(`메모리 ${gbOf(memGb)} → ${v.memGbTo}GB`);
  return parts.join(' · ');
}

const VmLink = ({ r }) => <a href={`#/compute/vm${qs({ vc: r.vcenterId, key: r.key })}`}>{r.name}</a>;
const SvcCell = ({ r }) => (r.service ? <a href={`#/compute/services${qs({ svc: r.service.id })}`}>{r.service.name}</a> : <span className="muted">—</span>);

/** 용량 화면 카드 — 과하게 잡힌 VM(줄일 수 있음) · 모자란 VM(늘릴 것). 켜진 VM 이 없으면 숨긴다. */
export function RightsizeCard({ corpId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { setD(null); setError(null); get(`/api/capacity/rightsize${qs({ corpId })}`).then(setD, setError); }, [corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!d || !d.totals.vmsOn) return null;
  const t = d.totals; const th = d.thresholds;
  return (
    <Card title="VM 크기 맞추기 (추정)">
      <div className="reclaim-kpis">
        <div><span className="muted small">줄일 수 있는 vCPU</span><b>{t.reclaimVcpu}</b><span className="muted small">과하게 잡힌 VM {t.over}대 · 판단한 VM vCPU 합 {t.vcpuOnJudged}</span></div>
        <div><span className="muted small">줄일 수 있는 메모리</span><b>{t.reclaimMemGb}GB</b><span className="muted small">판단한 VM 메모리 합 {t.memGbOnJudged}GB</span></div>
        <div><span className="muted small">모자란 VM</span><b className={t.under ? 'warn-text-inline' : ''}>{t.under}대</b><span className="muted small">늘릴 것 vCPU {t.addVcpu} · 메모리 {t.addMemGb}GB</span></div>
        <div><span className="muted small">판단한 VM</span><b>{t.judged}대</b><span className="muted small">켜진 VM {t.vmsOn}대 중 · 표본 부족 {t.noData}대</span></div>
      </div>
      {d.over.length > 0 && (
        <>
          <h4 className="sub-h">과하게 잡힌 VM — 되찾는 양 큰 순 {d.over.length}대{t.over > d.over.length ? ` (전체 ${t.over}대)` : ''}</h4>
          <Table rows={d.over} rowKey={(r) => `${r.vcenterId}|${r.key}`} limit={15} columns={[
            { key: 'name', title: 'VM', render: (r) => <VmLink r={r} /> },
            { key: 'corpCode', title: '법인' },
            { key: 'service', title: '서비스', sort: (r) => r.service?.name || '', render: (r) => <SvcCell r={r} /> },
            { key: 'now', title: '지금', sort: (r) => r.cpu, render: (r) => `${r.cpu ?? '—'} vCPU · ${gbOf(r.memGb)}` },
            { key: 'cpuPeak', title: 'CPU 봉우리', render: (r) => pct(r.cpuPeak) },
            { key: 'memPeak', title: '활성 메모리 봉우리', render: (r) => pct(r.memPeak) },
            { key: 'to', title: '제안', nosort: true, render: (r) => <b>{sizeText(r.cpu, r.memGb, r)}</b> },
          ]} />
        </>
      )}
      {d.under.length > 0 && (
        <>
          <h4 className="sub-h">모자란 VM — 하루 최대 {th.high}% 넘은 날 많은 순 {d.under.length}대</h4>
          <Table rows={d.under} rowKey={(r) => `${r.vcenterId}|${r.key}`} limit={15} columns={[
            { key: 'name', title: 'VM', render: (r) => <VmLink r={r} /> },
            { key: 'corpCode', title: '법인' },
            { key: 'service', title: '서비스', sort: (r) => r.service?.name || '', render: (r) => <SvcCell r={r} /> },
            { key: 'hotDays', title: `${th.high}% 넘은 날`, render: (r) => <b className="warn-text-inline">{r.hotDays}일</b> },
            { key: 'cpuPeak', title: 'CPU 봉우리', render: (r) => pct(r.cpuPeak) },
            { key: 'memPeak', title: '활성 메모리 봉우리', render: (r) => pct(r.memPeak) },
            { key: 'to', title: '제안', nosort: true, render: (r) => <b>{sizeText(r.cpu, r.memGb, r)}</b> },
          ]} />
        </>
      )}
      {!d.over.length && !d.under.length && <p className="muted small">판단한 VM 은 모두 크기가 맞습니다.</p>}
      <p className="muted small" style={{ marginBottom: 0 }}>
        켜진 VM 의 최근 {th.days}일 사용률 표본(엣지 0.10.0 이상, 보통 1시간에 하나)으로 본 추정입니다. 봉우리 = 하루 최대 중 두 번째로 높은 값(가장 바쁜 하루 한 번은 뺌).
        CPU 봉우리가 {th.cpuLow}% 아래면 {th.cpuTarget}% 가 되게, 활성 메모리 봉우리가 {th.memLow}% 아래면 {th.memTarget}% 가 되게 줄이고, 하루 최대 {th.high}% 넘은 날이 {th.highDays}일 이상이면 {th.upTarget}% 가 되게 늘립니다.
        표본 있는 날이 {th.minDays}일 안 되면 판단하지 않습니다. 활성 메모리는 게스트가 실제로 쓰는 양보다 낮게 나올 수 있고, 표본 사이의 짧은 치솟음·앱 최소 사양·라이선스는 보지 않습니다. 포탈은 vCenter 에 아무것도 바꾸지 않습니다 — 담당자와 확인한 뒤 바꾸세요.
      </p>
    </Card>
  );
}

const VERDICT = { over: ['줄여도 될 것 같습니다', 'l-info'], under: ['모자랍니다', 'l-warn'], ok: ['크기가 맞습니다', 'l-ok'], nodata: ['아직 판단하지 않습니다', 'l-info'] };
const KST_DAY = (t) => new Date(t + 9 * 3600000).toISOString().slice(0, 10);

/** VM 화면 — 최근 N일 하루 평균(선)·최대(띠) 그래프 두 개와 판정 한 줄. usage = vmDetail.usage */
export function VmUsage({ usage, cpu, memMb, power }) {
  const [hover, setHover] = useState(null);
  const th = usage.thresholds;
  // 표본 없는 날도 칸을 둔다(빈 칸은 선을 끊는다 — 못 읽은 날을 0 으로 그리지 않음).
  const points = useMemo(() => {
    const by = new Map(usage.days.map((x) => [x.day, x]));
    const now = Date.now();
    return Array.from({ length: th.days }, (_, i) => {
      const day = KST_DAY(now - (th.days - 1 - i) * DAY);
      const x = by.get(day);
      return { t: Date.parse(`${day}T00:00:00+09:00`), cpuAvg: x?.cpuAvg ?? null, cpuMax: x?.cpuMax ?? null, memAvg: x?.memAvg ?? null, memMax: x?.memMax ?? null };
    });
  }, [usage, th.days]);
  const v = usage.verdict;
  const memGb = memMb ? Math.round(memMb / 102.4) / 10 : null;
  if (!usage.days.length) {
    return <p className="muted small" style={{ margin: 0 }}>{power === 'on' ? '아직 사용률 표본이 없습니다 — 엣지 0.10.0 이상이 VM 목록과 함께 켜진 VM 의 CPU·활성 메모리 사용률을 보냅니다.' : '꺼진 VM 이라 사용률 표본이 없습니다.'}</p>;
  }
  const line = !v ? null
    : v.kind === 'over' ? <>{sizeText(cpu, memGb, v)} — 봉우리 CPU {pct(v.cpuPeak)} · 활성 메모리 {pct(v.memPeak)}</>
      : v.kind === 'under' ? <>하루 최대 {th.high}% 넘은 날 {v.hotDays}일 — {sizeText(cpu, memGb, v)}</>
        : v.kind === 'ok' ? <>봉우리 CPU {pct(v.cpuPeak)} · 활성 메모리 {pct(v.memPeak)} (평균 {pct(v.cpuAvg)} · {pct(v.memAvg)})</>
          : <>표본 있는 날 {v.days}일 — {th.minDays}일이 되면 판단합니다.</>;
  return (
    <>
      {v
        ? <div className={`svc-insight ${VERDICT[v.kind][1]}`} style={{ marginTop: 0 }}><span className="svc-ins-tag">{VERDICT[v.kind][0]}</span><span>{line}</span></div>
        : <p className="muted small" style={{ marginTop: 0 }}>꺼진 VM 은 크기를 판단하지 않습니다(아래는 켜져 있던 날의 기록).</p>}
      <div className="trends">
        <TrendChart title="CPU" points={points} valueKey="cpuAvg" maxKey="cpuMax" threshold={th.high} resolutionSec={86400} hover={hover} onHover={setHover} gap={1}
          summary={<>지금 <b>{pct(usage.nowCpu)}</b></>} />
        <TrendChart title="활성 메모리" points={points} valueKey="memAvg" maxKey="memMax" threshold={th.high} resolutionSec={86400} hover={hover} onHover={setHover} gap={1}
          summary={<>지금 <b>{pct(usage.nowMem)}</b></>} />
      </div>
      <p className="muted small" style={{ margin: '6px 0 0' }}>선 = 그날 평균, 띠 = 평균~하루 최대. 마지막 칸(오늘)은 지금까지 받은 표본만입니다. 표본은 보통 1시간에 하나라 짧은 치솟음은 빠질 수 있습니다. 판정 기준은 용량 › VM 크기 맞추기와 같습니다.</p>
    </>
  );
}
