import React, { useEffect, useMemo, useRef, useState } from 'react';
import { get, label } from '../api.js';
import { ErrorBox } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';

// 장비 상태 지도 — 장비 하나 = 칸 하나. 값은 한 색상(파랑) 밝기로(진할수록 높음), 상태는 따로 표시한다.
//   장애 = 빨강 · 보고 끊김 = 회색 빗금 · 미보고 = 빈 칸 · 임계 초과 = 주황 테두리(값 색은 그대로).
//   못 읽은 값은 0 이 아니다 — 값이 없으면 칠하지 않는다.
const METRICS = [['cpu', 'CPU', '%'], ['memory', '메모리', '%'], ['disk', '디스크', '%'], ['ready', 'CPU 준비율', '%'], ['latency', '디스크 지연', 'ms']];
const GROUPS = [['corp', '법인'], ['dc', '데이터센터'], ['type', '종류']];
const RAMP = ['#cce3fd', '#b6d5f8', '#9dc8f7', '#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#2370cd', '#1b64be', '#1757ac', '#0f4a96', '#0e3d7e'];
const STATE_KO = { up: '정상', down: '장애', unknown: '알 수 없음', stale: '보고 끊김', unreported: '미보고' };

/** 값 → 색. % 는 0~100, ms 는 이 화면의 최댓값 기준(최소 50ms). */
export function rampColor(v, max) {
  if (v === null || v === undefined) return null;
  const f = Math.max(0, Math.min(1, v / max));
  return RAMP[Math.min(RAMP.length - 1, Math.floor(f * RAMP.length))];
}

function Cell({ d, color, onHover, corpId }) {
  const cls = ['hm-cell', d.s === 'down' && 'down', d.s === 'stale' && 'stale', (d.s === 'unreported' || (d.v === null && d.s !== 'down' && d.s !== 'stale')) && 'empty', d.b > 0 && 'breach'].filter(Boolean).join(' ');
  return (
    <a className={cls} style={color ? { background: color } : undefined} href={`#/corps/${corpId}/devices/${d.id}`}
      aria-label={`${d.n} ${STATE_KO[d.s] || d.s}${d.v !== null ? ` ${d.v}` : ''}`}
      onMouseEnter={(e) => onHover({ d, x: e.currentTarget.offsetLeft, y: e.currentTarget.offsetTop })} onFocus={(e) => onHover({ d, x: e.currentTarget.offsetLeft, y: e.currentTarget.offsetTop })} />
  );
}

export default function HostMap({ query }) {
  const [metric, setMetric] = useState(query.get('metric') || 'cpu');
  const [group, setGroup] = useState(query.get('group') || 'corp');
  const [tags, setTags] = useState(query.get('tags') || '');
  const [applied, setApplied] = useState(query.get('tags') || '');
  const [sortBy, setSortBy] = useState('value');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [hover, setHover] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const s = (seq.current += 1);
    get(`/api/hostmap?metric=${metric}${applied ? `&tags=${encodeURIComponent(applied)}` : ''}`)
      .then((x) => { if (s === seq.current) { setData(x); setError(null); } }, (e) => { if (s === seq.current) setError(e); });
  }, [metric, applied]);
  // 주소에 반영 — ☆ 저장한 보기로 그대로 열리게
  useEffect(() => {
    const q = new URLSearchParams({ metric, group, ...(applied ? { tags: applied } : {}) });
    const h = `#/hostmap?${q}`;
    if (window.location.hash !== h) window.history.replaceState(null, '', h);
  }, [metric, group, applied]);

  const unit = METRICS.find(([k]) => k === metric)[2];
  const groups = useMemo(() => {
    if (!data) return [];
    const corpCode = new Map(data.corps.map((c) => [c.id, c.code]));
    const key = (d) => (group === 'corp' ? corpCode.get(d.c) : group === 'dc' ? `${corpCode.get(d.c)} · ${d.dc}` : label(d.ty));
    const m = new Map();
    for (const d of data.devices) { const k = key(d); if (!m.has(k)) m.set(k, []); m.get(k).push(d); }
    const rank = (d) => (d.s === 'down' ? 1e9 : d.v === null ? -1 : d.v);
    return [...m].sort((a, b) => a[0].localeCompare(b[0], 'ko')).map(([k, list]) => {
      const vals = list.map((d) => d.v).filter((v) => v !== null);
      const sorted = sortBy === 'value' ? [...list].sort((a, b) => rank(b) - rank(a) || a.n.localeCompare(b.n)) : list;
      return {
        key: k, list: sorted,
        avg: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : null,
        down: list.filter((d) => d.s === 'down').length, breach: list.filter((d) => d.b > 0).length,
        noValue: list.filter((d) => d.v === null && d.s !== 'down').length,
      };
    });
  }, [data, group, sortBy]);
  const max = unit === '%' ? 100 : Math.max(50, ...(data?.devices || []).map((d) => d.v || 0));

  if (error && !data) return <ErrorBox error={error} />;
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '상태 지도' }]} />
      <div className="head">
        <div>
          <h2>장비 상태 지도</h2>
          <p className="sub">장비 하나가 칸 하나입니다. 진할수록 값이 높고, 칸을 누르면 장비 상세로 갑니다. 값은 각 엣지의 최신 보고입니다.</p>
        </div>
      </div>
      <div className="trend-bar hm-bar">
        <select value={metric} onChange={(e) => setMetric(e.target.value)} aria-label="지표">{METRICS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <select value={group} onChange={(e) => setGroup(e.target.value)} aria-label="묶기">{GROUPS.map(([k, l]) => <option key={k} value={k}>{l}별로 묶기</option>)}</select>
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value)} aria-label="정렬"><option value="value">높은 값 먼저</option><option value="name">이름순</option></select>
        <form onSubmit={(e) => { e.preventDefault(); setApplied(tags.trim()); }} className="pick">
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="태그 필터 (env:prod -env:dev)" aria-label="태그 필터" />
          <button>적용</button>
        </form>
      </div>
      <ErrorBox error={error} />
      <div className="hm-legend" aria-label="범례">
        <span className="muted">0{unit === '%' ? '%' : ''}</span>
        <span className="hm-ramp" style={{ background: `linear-gradient(90deg, ${RAMP.join(',')})` }} />
        <span className="muted">{max}{unit === '%' ? '%' : ` ${unit}`}</span>
        <span className="hm-key"><i className="hm-cell down" />장애</span>
        <span className="hm-key"><i className="hm-cell stale" />보고 끊김</span>
        <span className="hm-key"><i className="hm-cell empty" />값 없음·미보고</span>
        <span className="hm-key"><i className="hm-cell breach" style={{ background: RAMP[10] }} />임계 초과</span>
      </div>
      {!data && <div className="muted">불러오는 중…</div>}
      {data && !data.devices.length && <p className="muted">조건에 맞는 장비가 없습니다.</p>}
      {data?.truncated && <p className="muted">장비가 많아 {data.devices.length.toLocaleString()}대까지만 그렸습니다. 태그나 지표로 좁혀 보세요.</p>}
      <div onMouseLeave={() => setHover(null)}>
        {groups.map((g) => (
          <section key={g.key} className="card hm-group">
            <header>
              <h3>{g.key} <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>· {g.list.length}대</span></h3>
              <div className="muted" style={{ fontSize: 12 }}>
                평균 {g.avg === null ? '—' : `${g.avg}${unit === '%' ? '%' : ` ${unit}`}`}
                {g.breach > 0 && <> · <b className="hm-warn">임계 초과 {g.breach}</b></>}
                {g.down > 0 && <> · <b className="hm-bad">장애 {g.down}</b></>}
                {g.noValue > 0 && <> · 값 없음 {g.noValue}</>}
              </div>
            </header>
            <div className="hm-grid" style={{ position: 'relative' }}>
              {g.list.map((d) => <Cell key={d.id} d={d} corpId={d.c} color={d.s === 'down' || d.s === 'stale' ? null : rampColor(d.v, max)} onHover={(h) => setHover({ ...h, g: g.key })} />)}
              {hover && hover.g === g.key && (
                <div className="mchart-tip hm-tip" style={{ left: Math.min(hover.x + 18, 9999), top: hover.y + 18 }}>
                  <b>{hover.d.n}</b>
                  <div className="muted">{data.corps.find((c) => c.id === hover.d.c)?.code} · {hover.d.dc} · {label(hover.d.ty)}</div>
                  <div>{STATE_KO[hover.d.s] || hover.d.s} · {hover.d.v === null ? '값 없음' : `${hover.d.v}${unit === '%' ? '%' : ` ${unit}`}`}{hover.d.th !== null && <span className="muted"> (임계 {hover.d.th})</span>}</div>
                </div>
              )}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
