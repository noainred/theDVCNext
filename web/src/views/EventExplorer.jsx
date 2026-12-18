import React, { useEffect, useRef, useState } from 'react';
import { get } from '../api.js';
import { ErrorBox, Card } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';
import EventsTable from '../components/EventsTable.jsx';

// 이벤트 찾기 — 전 법인(조회 범위 안) 이벤트를 기간·법인·종류·상태·장비 이름으로 좁히고, 시간대별 발생 수를 막대로 본다.
const PERIODS = [['1d', '24시간', 86400000], ['7d', '7일', 7 * 86400000], ['30d', '30일', 30 * 86400000], ['90d', '90일', 90 * 86400000]];
const KINDS = [['', '모든 종류'], ['down', '장애'], ['stale', '보고 끊김'], ['breach:', '임계 초과(전부)'], ['breach:cpu', 'CPU 임계'], ['breach:memory', '메모리 임계'], ['breach:disk', '디스크 임계'],
  ['breach:ready', 'CPU 준비율 임계'], ['breach:latency', '디스크 지연 임계'], ['hardware', '하드웨어 이상'], ['cert', '인증서 만료 임박'], ['forecast', '용량 예고'], ['port', '포트 err-disabled'], ['port_errors', '포트 오류 증가'], ['check', '서비스 점검 실패'], ['log', '심각 로그'], ['datastore', '데이터스토어 용량'], ['cluster', '클러스터 N+1 부족'], ['vcalarm', 'vCenter 경보'], ['appliance', 'vCenter 어플라이언스'], ['bmclog', 'BMC 새 위험 기록']];
const BAR = '#257de0';
const pad2 = (n) => String(n).padStart(2, '0');
const fmtBucket = (ms, hourly) => { const d = new Date(ms); return hourly ? `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}시` : `${d.getMonth() + 1}/${d.getDate()}`; };

function Histogram({ h, onPick }) {
  const ref = useRef(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  const H = 110; const PAD = { l: 34, r: 6, t: 8, b: 20 };
  const n = h.counts.length;
  const max = Math.max(1, ...h.counts);
  const iw = Math.max(10, w - PAD.l - PAD.r); const ih = H - PAD.t - PAD.b;
  const bw = iw / n;
  const hourly = h.bucketMs < 86400000;
  const ticks = [0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1];
  return (
    <div ref={ref} className="trend-plot mchart-plot">
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label="시간대별 이벤트 수" onMouseLeave={() => setHover(null)}>
          {[0, max].map((g) => (
            <g key={g}>
              <line x1={PAD.l} x2={PAD.l + iw} y1={PAD.t + ih - (g / max) * ih} y2={PAD.t + ih - (g / max) * ih} stroke="#eef1f5" />
              <text x={PAD.l - 6} y={PAD.t + ih - (g / max) * ih + 4} textAnchor="end" className="trend-ax">{g}</text>
            </g>
          ))}
          {h.counts.map((c, i) => {
            const bh = (c / max) * ih;
            return (
              <g key={i} onMouseEnter={() => setHover(i)} onClick={() => c && onPick(h.start + i * h.bucketMs, h.start + (i + 1) * h.bucketMs)} style={{ cursor: c ? 'pointer' : 'default' }}>
                <rect x={PAD.l + i * bw} y={PAD.t} width={bw} height={ih} fill="transparent" />
                {c > 0 && <rect x={PAD.l + i * bw + (bw > 6 ? 1 : 0)} y={PAD.t + ih - bh} width={Math.max(1, bw - (bw > 6 ? 2 : 0))} height={bh} rx={bw > 8 ? 2 : 0} fill={BAR} opacity={hover === null || hover === i ? 1 : 0.55} />}
              </g>
            );
          })}
          {ticks.map((i, k) => <text key={k} x={PAD.l + i * bw + bw / 2} y={H - 5} textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'} className="trend-ax">{fmtBucket(h.start + i * h.bucketMs, hourly)}</text>)}
        </svg>
      )}
      {hover !== null && (
        <div className="mchart-tip" style={PAD.l + hover * bw > w / 2 ? { right: w - (PAD.l + hover * bw) + 8 } : { left: PAD.l + (hover + 1) * bw + 8 }}>
          <div className="muted">{fmtBucket(h.start + hover * h.bucketMs, hourly)}{hourly ? '' : ' 하루'}</div>
          <b>{h.counts[hover]}건</b>{h.counts[hover] > 0 && <div className="muted">눌러서 이 구간만 보기</div>}
        </div>
      )}
    </div>
  );
}

export default function EventExplorer({ corps, me, query }) {
  const [f, setF] = useState({ period: query.get('period') || '7d', corpId: query.get('corpId') || '', kind: query.get('kind') || '', state: query.get('state') || '', q: query.get('q') || '' });
  const [range, setRange] = useState(null); // 막대를 눌러 고른 구간 { from, to }
  const [qInput, setQInput] = useState(f.q);
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  const params = (before) => {
    const to = range ? range.to : Date.now();
    const from = range ? range.from : to - PERIODS.find(([k]) => k === f.period)[2];
    const p = new URLSearchParams({ from: String(Math.floor(from)), to: String(Math.floor(to)), limit: '200' });
    for (const k of ['corpId', 'kind', 'state', 'q']) if (f[k]) p.set(k, f[k]);
    if (before) p.set('before', String(before));
    return p;
  };
  const load = () => {
    const s = (seq.current += 1);
    setBusy(true);
    get(`/api/events/search?${params()}`).then((x) => { if (s === seq.current) { setData(x); setRows(x.rows); setError(null); setBusy(false); } }, (e) => { if (s === seq.current) { setError(e); setBusy(false); } });
  };
  useEffect(load, [f, range]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
    const h = `#/events?${q}`;
    if (window.location.hash !== h) window.history.replaceState(null, '', h);
  }, [f]);
  const more = () => {
    const s = seq.current;
    get(`/api/events/search?${params(data.nextBefore)}`).then((x) => { if (s === seq.current) { setRows((r) => [...r, ...x.rows]); setData((d) => ({ ...d, nextBefore: x.nextBefore })); } }, setError);
  };
  const set = (k, v) => { setRange(null); setF((x) => ({ ...x, [k]: v })); };
  const csv = `/api/events/export.csv?${(() => { const p = params(); p.delete('limit'); return p; })()}`;

  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '이벤트 찾기' }]} />
      <div className="head">
        <div>
          <h2>이벤트 찾기</h2>
          <p className="sub">지난 이벤트까지 기간·법인·종류·상태·장비 이름으로 찾습니다. 막대를 누르면 그 시간대만 봅니다.</p>
        </div>
        <div className="actions"><a className="btn" href={csv}>CSV</a></div>
      </div>
      <div className="trend-bar hm-bar">
        <div className="seg">{PERIODS.map(([k, l]) => <button key={k} className={!range && f.period === k ? 'on' : ''} onClick={() => set('period', k)}>{l}</button>)}</div>
        <select value={f.corpId} onChange={(e) => set('corpId', e.target.value)} aria-label="법인"><option value="">모든 법인</option>{corps.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</select>
        <select value={f.kind} onChange={(e) => set('kind', e.target.value)} aria-label="종류">{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <select value={f.state} onChange={(e) => set('state', e.target.value)} aria-label="상태"><option value="">열림·닫힘</option><option value="open">열린 것만</option><option value="closed">닫힌 것만</option></select>
        <form className="pick" onSubmit={(e) => { e.preventDefault(); set('q', qInput.trim()); }}>
          <input value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="장비 이름·내용" aria-label="장비 이름·내용" />
          <button>찾기</button>
        </form>
      </div>
      <ErrorBox error={error} />
      {data && (
        <Card
          title={<>{range ? `${fmtBucket(range.from, data.histogram.bucketMs < 86400000)} 구간` : `${PERIODS.find(([k]) => k === f.period)[1]}`} · {data.total.toLocaleString()}건{busy && <span className="muted" style={{ fontWeight: 400 }}> · 불러오는 중…</span>}</>}
          actions={range && <button onClick={() => setRange(null)}>구간 풀기</button>}
        >
          <Histogram h={data.histogram} onPick={(from, to) => setRange({ from, to })} />
          {data.kinds.length > 0 && (
            <div className="chips" style={{ marginTop: 8 }}>
              {data.kinds.map((k) => (
                <button key={k.kind} className={`chip ${f.kind === k.kind ? 'on' : ''}`} onClick={() => set('kind', f.kind === k.kind ? '' : k.kind)}>{k.label} {k.n}</button>
              ))}
            </div>
          )}
        </Card>
      )}
      {data && (
        <Card title={`이벤트 ${rows.length.toLocaleString()}${data.nextBefore ? '+' : ''}건`}>
          <EventsTable rows={rows} showCorp empty="조건에 맞는 이벤트가 없습니다."
            canAck={(e) => me.memberships.some((m) => m.corpId === e.corpId && m.role !== 'corp_viewer')} onChange={load} />
          {data.nextBefore && <div style={{ marginTop: 10 }}><button onClick={more}>더 보기</button></div>}
        </Card>
      )}
    </>
  );
}
