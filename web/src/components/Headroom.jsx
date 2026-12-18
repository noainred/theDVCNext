import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Card, ErrorBox } from './ui.jsx';
import Table from './Table.jsx';

// VM 놓을 곳(추정) — 계산은 서버 capacity/headroom.js 하나. 여기서는 크기를 받아 묻고 보여 주기만 한다.
const PRESETS = [[2, 8], [4, 16], [8, 32], [16, 64]];
const BY = { mem: '메모리', cpu: 'CPU' };
const slotText = (n) => (n ? `약 ${n}대` : '자리 없음');
const REASON = { single: '일하는 호스트 1대 — 1대 장애 시를 셀 수 없음', none: '일하는 호스트 없음', unknown: '메모리 값을 못 읽어 판단하지 않음' };
const CPU_NOTE = { 'no-vms': 'VM 목록이 없어 CPU 는 안 봄', 'no-demand': '켜진 VM vCPU 를 몰라 CPU 는 안 봄', 'cpu-unknown': 'CPU 값을 못 읽어 메모리만' };
const BASIS = { peak7d: '7일 최대', mixed: '7일 최대·지금 섞임', now: '지금 값' };
const qs = (o) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v !== null && v !== undefined)); return p.toString() ? `?${p}` : ''; };
const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
const SHOW_DCS = 6;

/** 클러스터 표 — 자리 많은 순(서버 정렬). count 대가 다 들어가면 '들어감'. */
export function HeadroomTable({ rows, count, corpId = '' }) {
  return (
    <Table rows={rows} rowKey={(r) => `${r.vcenterId}|${r.key}`} limit={10} empty="클러스터 정보를 보낸 vCenter 가 없습니다." columns={[
      { key: 'cluster', title: '클러스터', render: (r) => (
        <span className="hr-cl"><a href={`#/compute/virtual${qs({ corpId, vc: r.vcenterId, trend: r.key })}`} title="가상화 화면 — 1대 장애 시 추이">{r.cluster}</a>
          <span className="muted small">{r.corpCode} › {r.datacenterCode || '?'} · {r.vcenter}</span></span>
      ) },
      { key: 'slots', title: '더 놓을 수 있는 VM', sort: (r) => r.slots ?? -1, render: (r) => (r.slots === null
        ? <span className="muted small">{REASON[r.reason] || '판단하지 않음'}</span>
        : r.slots === 0 ? <b className="bad-text">자리 없음</b>
          : <span className="hr-slots"><b>약 {r.slots}대</b>{count > 1 && (r.fits ? <span className="badge good">{count}대 들어감</span> : <span className="badge">{count}대는 부족</span>)}</span>) },
      { key: 'by', title: '먼저 막히는 것', sort: (r) => (r.slots === null ? '' : r.by), render: (r) => (r.slots === null ? <span className="muted">—</span> : (
        <span>{BY[r.by]}{r.cpuNote && <span className="muted small"> · {CPU_NOTE[r.cpuNote]}</span>}</span>
      )) },
      { key: 'memN1', title: '1대 장애 시 메모리 · CPU', sort: (r) => r.memN1 ?? -1, render: (r) => (r.slots === null ? <span className="muted">—</span> : <>{pct(r.memN1)} · {pct(r.cpuN1)} <span className="muted small">({BASIS[r.basis]})</span></>) },
      { key: 'note', title: '참고', nosort: true, render: (r) => (
        <span className="chips">
          {r.ha === false && <span className="badge warn">HA 꺼짐</span>}
          {r.drs === false && <span className="badge">DRS 꺼짐</span>}
          <span className="muted small">일하는 호스트 {r.working}대{r.mhzPerVcpu !== null && r.mhzPerVcpu !== undefined ? ` · vCPU 하나당 약 ${r.mhzPerVcpu.toLocaleString()}MHz` : ''}</span>
        </span>
      ) },
    ]} />
  );
}

/**
 * VM 놓을 곳 찾기 — 크기(vCPU·메모리)와 대수를 넣으면 클러스터마다 몇 대 더 놓을 수 있는지(1대 장애 시 90% 안, 추정).
 * collapsible 이면 처음엔 접어 두고 열 때 불러온다(컴퓨팅 › 가상화 위).
 */
export function HeadroomFinder({ corpId = '', collapsible = false }) {
  const [open, setOpen] = useState(!collapsible);
  const [form, setForm] = useState({ vcpu: '4', memGb: '16', count: '1' });
  const [ask, setAsk] = useState({ vcpu: 4, memGb: 16, count: 1 });
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [allDcs, setAllDcs] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    setD(null); setError(null);
    get(`/api/capacity/headroom${qs({ corpId, ...ask })}`).then((x) => { if (live) setD(x); }, (e) => { if (live) setError(e); });
    return () => { live = false; }; // 늦게 온 이전 응답은 버린다
  }, [open, corpId, ask.vcpu, ask.memGb, ask.count]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = (e) => { e.preventDefault(); setAsk({ vcpu: Number(form.vcpu), memGb: Number(form.memGb), count: Number(form.count) }); };
  const preset = (vcpu, memGb) => { setForm({ ...form, vcpu: String(vcpu), memGb: String(memGb) }); setAsk({ ...ask, vcpu, memGb }); };
  const title = 'VM 놓을 곳 찾기 (추정)';
  const toggle = collapsible ? <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '접기' : '열기'}</button> : null;
  if (!open) {
    return (
      <Card title={title} actions={toggle}>
        <p className="muted small" style={{ margin: 0 }}>새 VM 크기(vCPU·메모리)와 대수를 넣으면 클러스터마다 몇 대 더 놓을 수 있는지 봅니다 — 호스트 1대가 빠져도 90% 아래로 남는 범위에서.</p>
      </Card>
    );
  }
  const dcs = d ? (allDcs ? d.datacenters : d.datacenters.slice(0, SHOW_DCS)) : [];
  return (
    <Card title={title} actions={toggle}>
      <form className="hr-form" onSubmit={submit}>
        <label>vCPU <input type="number" min="1" max="128" step="1" value={form.vcpu} onChange={(e) => setForm({ ...form, vcpu: e.target.value })} /></label>
        <label>메모리(GB) <input type="number" min="1" max="4096" step="1" value={form.memGb} onChange={(e) => setForm({ ...form, memGb: e.target.value })} /></label>
        <label>대수 <input type="number" min="1" max="1000" step="1" value={form.count} onChange={(e) => setForm({ ...form, count: e.target.value })} /></label>
        <button type="submit" className="btn primary">찾기</button>
        <span className="seg" role="group" aria-label="자주 쓰는 크기">
          {PRESETS.map(([c, m]) => (
            <button key={`${c}-${m}`} type="button" className={ask.vcpu === c && ask.memGb === m ? 'on' : ''} aria-pressed={ask.vcpu === c && ask.memGb === m} onClick={() => preset(c, m)}>{c}·{m}GB</button>
          ))}
        </span>
      </form>
      <ErrorBox error={error} />
      {!d ? !error && <div className="muted">불러오는 중…</div> : (
        <>
          <div className="hr-sum">
            <span><b>{d.size.vcpu} vCPU · {d.size.memGb}GB</b> VM {d.count > 1 ? `${d.count}대` : ''}</span>
            {d.count > 1 && <span className={`badge ${d.totals.fits ? 'good' : 'warn'}`}>{d.count}대가 다 들어가는 클러스터 {d.totals.fits}곳</span>}
            <span className="muted small">판단한 클러스터 {d.totals.known}/{d.totals.clusters}곳 · 자리 합 {slotText(d.totals.slots)}</span>
          </div>
          {d.datacenters.length > 1 && (
            <div className="chips hr-dcs">
              {dcs.map((x) => <span key={x.label} className="badge">{x.label} {slotText(x.slots)}{d.count > 1 && x.fits ? ` · 들어감 ${x.fits}곳` : ''}</span>)}
              {d.datacenters.length > SHOW_DCS && <button type="button" className="link-btn small" onClick={() => setAllDcs(!allDcs)}>{allDcs ? '접기' : `데이터센터 모두(${d.datacenters.length})`}</button>}
            </div>
          )}
          <HeadroomTable rows={d.rows} count={d.count} corpId={corpId} />
          <p className="muted small" style={{ marginBottom: 0 }}>
            호스트 1대가 빠져도 메모리·CPU 가 {d.planPct}% 아래로 남는 범위에서 센 추정입니다. 새 VM 은 설정 메모리를 다 쓰고, CPU 는 그 클러스터 켜진 VM 의 vCPU 하나당 평균만큼(코어 하나 MHz 를 넘지 않게) 쓴다고 봅니다.
            사용량은 호스트마다 지난 7일 1시간 최대(없으면 지금 값)를 더했습니다. HA 승인 제어 예약·DRS 규칙·데이터스토어 용량·라이선스는 보지 않으니 놓기 전에 확인하세요.
            {d.truncated && ` 앞 ${d.rows.length}곳만 보입니다.`}
          </p>
        </>
      )}
    </Card>
  );
}
