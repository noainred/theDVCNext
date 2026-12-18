import React, { useEffect, useRef, useState } from 'react';

// 추이 그래프 — 한 그래프에 한 지표(작은 그래프 여러 개로 나눠 보여 준다. 축 둘 금지).
//   선 = 평균, 옅은 띠 = 같은 시간 칸의 최대, 점선 = 임계치. 빈 칸(null)은 선을 끊는다(0 으로 그리지 않는다).
//   커서는 같은 묶음의 그래프끼리 같은 시각을 가리킨다(hover · onHover 를 부모가 공유).
const SERIES = '#257de0';
const H = 150;
const PAD = { l: 34, r: 10, t: 10, b: 22 };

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
export function fmtTick(ms, resSec) {
  const d = new Date(ms);
  return resSec >= 3600 ? `${d.getMonth() + 1}/${d.getDate()}` : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
const fmtFull = (ms) => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const fmtVal = (v, unit) => (v === null || v === undefined ? '—' : `${v}${unit}`);

/**
 * 값이 있는 점을 이어 path 조각을 만든다. 빈 칸이 gap 개 이하면 건너서 잇고(수집 주기가 해상도보다 길 때 점선처럼 보이지 않게),
 * 그보다 길면 끊는다(보고 끊김을 0 이나 직선으로 숨기지 않는다). 고립된 한 점은 점으로 따로 모은다.
 */
function runs(points, keys, gap) {
  const out = [];
  let cur = [];
  let nulls = 0;
  points.forEach((p, i) => {
    if (keys.some((k) => p[k] === null || p[k] === undefined)) { nulls += 1; return; }
    if (cur.length && nulls > gap) { out.push(cur); cur = []; }
    nulls = 0;
    cur.push(i);
  });
  if (cur.length) out.push(cur);
  return out;
}

function segments(points, key, x, y, gap) {
  const paths = [];
  const dots = [];
  for (const run of runs(points, [key], gap)) {
    if (run.length === 1) dots.push([x(run[0]), y(points[run[0]][key])]);
    else paths.push(run.map((i, k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)},${y(points[i][key]).toFixed(1)}`).join(''));
  }
  return { paths, dots };
}

function band(points, lo, hi, x, y, gap) {
  return runs(points, [lo, hi], gap).filter((r) => r.length > 1).map((run) => {
    const top = run.map((i) => `${x(i).toFixed(1)},${y(points[i][hi]).toFixed(1)}`);
    const bot = run.slice().reverse().map((i) => `${x(i).toFixed(1)},${y(points[i][lo]).toFixed(1)}`);
    return `M${top.join('L')}L${bot.join('L')}Z`;
  });
}

/** 커서 위치에서 가장 가까운 '값이 있는' 칸 — gap 안에서만 찾는다. */
function nearest(points, key, i, gap) {
  for (let d = 0; d <= gap; d += 1) {
    for (const j of [i - d, i + d]) if (j >= 0 && j < points.length && points[j][key] !== null && points[j][key] !== undefined) return j;
  }
  return i;
}

// 겹쳐 보이는 표시 — 이벤트는 위쪽 띠(발생~복구) + 발생 세로선, 구성 변경·조치 기록은 세로 점선. 색만으로 구분하지 않게 모양도 다르다.
export const MARK_COLOR = { event: '#d92d20', muted: '#98a2b3', config: '#7a5af8', note: '#475467' };

export default function TrendChart({ title, points, valueKey, maxKey, threshold, unit = '%', yMax = 100, resolutionSec, hover, onHover, summary, gap = 1, loKey, hiKey, marks = [], valueLabel = '평균', projKey = null }) {
  const [ref, w] = useWidth();
  const n = points.length;
  const iw = Math.max(w - PAD.l - PAD.r, 10);
  const ih = H - PAD.t - PAD.b;
  const x = (i) => PAD.l + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw);
  const y = (v) => PAD.t + ih - (Math.min(Math.max(v, 0), yMax) / yMax) * ih;
  const line = segments(points, valueKey, x, y, gap);
  const bands = maxKey ? band(points, valueKey, maxKey, x, y, gap) : [];
  // 평소 범위(같은 시각 지난 14일 중앙값 ± 4·MAD) — 회색 띠. 칸마다 있으므로 끊김 없이 잇는다.
  const usual = loKey ? band(points, loKey, hiKey, x, y, n) : [];
  // 추정선(projKey) — 점선. 실제 값과 같은 축, 오늘 점에서 이어진다.
  const proj = projKey ? segments(points, projKey, x, y, n) : null;
  const hasData = points.some((p) => p[valueKey] !== null && p[valueKey] !== undefined);
  const ticks = n ? [0, Math.round((n - 1) / 3), Math.round(((n - 1) * 2) / 3), n - 1] : [];
  const hi = hover !== null && hover !== undefined && hover < n ? (projKey && points[hover]?.[projKey] != null && points[hover]?.[valueKey] == null ? hover : nearest(points, valueKey, hover, gap)) : null;
  const hp = hi === null ? null : points[hi];

  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const i = Math.round(((px - PAD.l) / iw) * (n - 1));
    onHover(Math.min(Math.max(i, 0), n - 1));
  };

  return (
    <div className="trend">
      <div className="trend-h">
        <span className="trend-t">{title}</span>
        <span className="trend-v">{hp ? <>{resolutionSec >= 86400 ? fmtTick(hp.t, resolutionSec) : fmtFull(hp.t)} · {projKey && hp[valueKey] == null && hp[projKey] != null ? <>추정 <b>{fmtVal(hp[projKey], unit)}</b></> : <>{valueLabel} <b>{fmtVal(hp[valueKey], unit)}</b></>}{maxKey && <> · 최대 {fmtVal(hp[maxKey], unit)}</>}{loKey && hp[loKey] !== null && <> · 평소 {hp[loKey]}~{hp[hiKey]}{unit}</>}</> : summary}</span>
      </div>
      <div ref={ref} className="trend-plot">
        {w > 0 && (
          <svg width={w} height={H} role="img" aria-label={`${title} 추이`} onMouseMove={onMove} onMouseLeave={() => onHover(null)}>
            {[0, yMax / 2, yMax].map((g) => (
              <g key={g}>
                <line x1={PAD.l} x2={PAD.l + iw} y1={y(g)} y2={y(g)} stroke="#eef1f5" />
                <text x={PAD.l - 6} y={y(g) + 4} textAnchor="end" className="trend-ax">{g}</text>
              </g>
            ))}
            {ticks.map((i, k) => (
              <text key={k} x={x(i)} y={H - 6} textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'} className="trend-ax">{fmtTick(points[i].t, resolutionSec)}</text>
            ))}
            {usual.map((d, i) => <path key={`u${i}`} d={d} fill="#98a2b3" opacity="0.18" />)}
            {bands.map((d, i) => <path key={`b${i}`} d={d} fill={SERIES} opacity="0.14" />)}
            {threshold !== null && threshold !== undefined && (
              <g>
                <line x1={PAD.l} x2={PAD.l + iw} y1={y(threshold)} y2={y(threshold)} stroke="#dc6803" strokeDasharray="4 3" />
                <text x={PAD.l + 4} y={y(threshold) - 4} className="trend-ax trend-th">임계 {threshold}{unit}</text>
              </g>
            )}
            {marks.map((m, k) => {
              const color = m.type === 'event' ? (m.muted ? MARK_COLOR.muted : MARK_COLOR.event) : MARK_COLOR[m.type];
              const xs = x(m.i0);
              if (m.type === 'event') {
                const xe = x(m.i1 === null ? n - 1 : m.i1);
                return (
                  <g key={`m${k}`} pointerEvents="none">
                    <rect x={xs} y={2} width={Math.max(xe - xs, 2)} height={4} rx={2} fill={color} opacity="0.75" />
                    {m.inRange && <line x1={xs} x2={xs} y1={PAD.t} y2={PAD.t + ih} stroke={color} opacity="0.35" />}
                  </g>
                );
              }
              return <line key={`m${k}`} x1={xs} x2={xs} y1={PAD.t} y2={PAD.t + ih} stroke={color} strokeDasharray={m.type === 'config' ? '4 3' : '1 3'} opacity="0.7" pointerEvents="none" />;
            })}
            {proj && proj.paths.map((d, i) => <path key={`p${i}`} d={d} fill="none" stroke={SERIES} strokeWidth="2" strokeDasharray="5 4" opacity="0.55" />)}
            {line.paths.map((d, i) => <path key={i} d={d} fill="none" stroke={SERIES} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />)}
            {line.dots.map(([cx, cy], i) => <circle key={`d${i}`} cx={cx} cy={cy} r="3" fill={SERIES} />)}
            {hp && (
              <g pointerEvents="none">
                <line x1={x(hi)} x2={x(hi)} y1={PAD.t} y2={PAD.t + ih} stroke="#98a2b3" />
                {hp[valueKey] !== null && hp[valueKey] !== undefined && <circle cx={x(hi)} cy={y(hp[valueKey])} r="4" fill={SERIES} stroke="#fff" strokeWidth="2" />}
              </g>
            )}
            {!hasData && <text x={PAD.l + iw / 2} y={PAD.t + ih / 2} textAnchor="middle" className="trend-empty">이 기간에 받은 값이 없습니다</text>}
          </svg>
        )}
      </div>
    </div>
  );
}
