import React, { useEffect, useRef, useState } from 'react';
import { fmtTick } from './TrendChart.jsx';

// 여러 계열을 한 그래프에 — 같은 지표·같은 단위만 겹친다(축은 하나).
//   색은 범주 순서 고정(8개, 넘치면 서버가 받지 않는다). 계열의 색은 '그 계열이 위젯에 들어간 순서' 를 따른다 —
//   한 대가 빠져도 나머지 색이 바뀌지 않게 부모가 slot 을 넘긴다.
//   빈 칸(null)은 선을 끊는다(0 으로 그리지 않는다). 커서를 올리면 그 시각의 모든 계열 값을 보여 준다.
export const PALETTE = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const H = 200;
const PAD = { l: 40, r: 12, t: 10, b: 22 };

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtFull = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
export const fmtVal = (v, unit) => (v === null || v === undefined ? '—' : `${v}${unit === '%' ? '%' : ` ${unit}`}`);

/** 위쪽 눈금 — % 는 100 고정, 그 밖은 최댓값을 1·2·5 단위로 올림. */
export function niceMax(values, unit) {
  if (unit === '%') return 100;
  const mx = Math.max(0, ...values.filter((v) => typeof v === 'number'));
  if (mx <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(mx));
  for (const k of [1, 2, 5, 10]) if (mx <= k * p) return k * p;
  return 10 * p;
}

/** gap 칸 이하 공백은 건너 잇고, 더 길면 끊는다. */
function paths(values, x, y, gap) {
  const out = []; const dots = [];
  let cur = []; let nulls = 0;
  const flush = () => {
    if (cur.length === 1) dots.push(cur[0]);
    else if (cur.length > 1) out.push(cur.map((i, k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(values[i]).toFixed(1)}`).join(''));
    cur = [];
  };
  values.forEach((v, i) => {
    if (v === null || v === undefined) { nulls += 1; return; }
    if (cur.length && nulls > gap) flush();
    nulls = 0; cur.push(i);
  });
  flush();
  return { out, dots };
}

/** markers: [{ at: ms, label }] — 세로 점선(사건 시작·복구 같은 시각 표시). 범위 밖이면 그리지 않는다. */
export default function MultiChart({ t, series, unit, resolutionSec, gap = 1, label, markers = [] }) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState(null);
  const n = t.length;
  const iw = Math.max(w - PAD.l - PAD.r, 10);
  const ih = H - PAD.t - PAD.b;
  const yMax = niceMax(series.flatMap((s) => s.values), unit);
  const x = (i) => PAD.l + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v) => PAD.t + ih - (Math.min(Math.max(v, 0), yMax) / yMax) * ih;
  const ticks = n ? [0, Math.round((n - 1) / 3), Math.round(((n - 1) * 2) / 3), n - 1] : [];
  const hasData = series.some((s) => s.values.some((v) => v !== null && v !== undefined));
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - PAD.l) / iw) * (n - 1));
    setHover(Math.min(Math.max(i, 0), n - 1));
  };
  const tipLeft = hover === null ? 0 : x(hover) > w / 2;
  // 세로 표시선 — 점은 버킷 시작 시각에 찍히므로, 마지막 버킷 안의 시각(지금 막 열린 사건)은 오른쪽 끝에 붙인다.
  // 서로 가까운 선(40px 안)은 글을 합쳐 하나로(겹쳐 읽히지 않게).
  const markLines = [];
  if (n > 1) {
    const step = t[1] - t[0];
    for (const m of markers) {
      const raw = (m.at - t[0]) / (t[n - 1] - t[0]);
      const f = m.at > t[n - 1] && m.at < t[n - 1] + step ? 1 : raw;
      if (!(f >= 0 && f <= 1)) continue;
      const mx = PAD.l + f * iw;
      const near = markLines.find((q) => Math.abs(q.x - mx) < 40);
      if (near) near.label = `${near.label}·${m.label}`;
      else markLines.push({ x: mx, label: m.label });
    }
  }
  return (
    <div className="mchart">
      <div ref={ref} className="trend-plot mchart-plot">
        {w > 0 && (
          <svg width={w} height={H} role="img" aria-label={`${label} 추이`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
            {[0, yMax / 2, yMax].map((g) => (
              <g key={g}>
                <line x1={PAD.l} x2={PAD.l + iw} y1={y(g)} y2={y(g)} stroke="#eef1f5" />
                <text x={PAD.l - 6} y={y(g) + 4} textAnchor="end" className="trend-ax">{g}</text>
              </g>
            ))}
            {ticks.map((i, k) => (
              <text key={k} x={x(i)} y={H - 6} textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'} className="trend-ax">{fmtTick(t[i], resolutionSec)}</text>
            ))}
            {markLines.map((m, k) => {
              const right = m.x > PAD.l + iw * 0.85;
              return (
                <g key={`m${k}`} pointerEvents="none">
                  <line x1={m.x} x2={m.x} y1={PAD.t} y2={PAD.t + ih} stroke="#667085" strokeDasharray="4 3" />
                  <text x={right ? m.x - 4 : m.x + 4} y={PAD.t + 10} textAnchor={right ? 'end' : 'start'} className="trend-ax chart-mark">{m.label}</text>
                </g>
              );
            })}
            {series.map((s) => {
              const c = PALETTE[s.slot % PALETTE.length];
              const p = paths(s.values, x, y, gap);
              return (
                <g key={s.key}>
                  {p.out.map((d, i) => <path key={i} d={d} fill="none" stroke={c} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />)}
                  {p.dots.map((i) => <circle key={`d${i}`} cx={x(i)} cy={y(s.values[i])} r="3" fill={c} />)}
                </g>
              );
            })}
            {hover !== null && (
              <g pointerEvents="none">
                <line x1={x(hover)} x2={x(hover)} y1={PAD.t} y2={PAD.t + ih} stroke="#98a2b3" />
                {series.map((s) => (s.values[hover] === null || s.values[hover] === undefined ? null
                  : <circle key={s.key} cx={x(hover)} cy={y(s.values[hover])} r="4" fill={PALETTE[s.slot % PALETTE.length]} stroke="#fff" strokeWidth="2" />))}
              </g>
            )}
            {!hasData && <text x={PAD.l + iw / 2} y={PAD.t + ih / 2} textAnchor="middle" className="trend-empty">이 기간에 받은 값이 없습니다</text>}
          </svg>
        )}
        {hover !== null && series.length > 0 && (
          <div className="mchart-tip" style={tipLeft ? { right: w - x(hover) + 10 } : { left: x(hover) + 10 }}>
            <div className="muted">{fmtFull(t[hover])}</div>
            {series.map((s) => (
              <div key={s.key} className="mchart-row">
                <i style={{ background: PALETTE[s.slot % PALETTE.length] }} /><span className="mchart-name">{s.label}</span><b>{fmtVal(s.values[hover], unit)}</b>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
