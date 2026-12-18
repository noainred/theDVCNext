import React, { useEffect, useRef, useState } from 'react';
import { get } from '../api.js';
import { ErrorBox } from './ui.jsx';
import TrendChart, { MARK_COLOR } from './TrendChart.jsx';
import Table from './Table.jsx';
import { TagFilter } from './Tags.jsx';

export const RANGES = [['1h', '1시간'], ['6h', '6시간'], ['24h', '24시간'], ['7d', '7일'], ['30d', '30일']];
const CHARTS = [['cpu', 'CPU'], ['memory', '메모리'], ['disk', '디스크']];
// 하드웨어(Redfish)·vCenter 성능 카운터 지표 — 값이 있을 때만 그린다. 축 상한은 최대값을 보기 좋은 수로 올림.
const HW = [['inlet', '흡기 온도', '°C'], ['temp', '최고 온도', '°C'], ['power', '소비 전력', 'W'], ['ready', 'CPU 준비율(추정)', '%'], ['latency', '디스크 최대 지연', 'ms'], ['net', '네트워크', 'Mbps']];
export function niceMax(v) {
  if (!(v > 0)) return 100;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v * 1.1 <= m * p) return m * p;
  return 10 * p;
}

function RangePicker({ value, onChange }) {
  return (
    <div className="seg" role="group" aria-label="기간">
      {RANGES.map(([k, t]) => <button key={k} className={value === k ? 'on' : ''} aria-pressed={value === k} onClick={() => onChange(k)}>{t}</button>)}
    </div>
  );
}

/** 기간을 바꾸면 이전 요청의 늦은 응답은 버린다. */
function useSeries(url) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setError(null);
    get(url).then((d) => { if (my === seq.current) setData(d); }, (e) => { if (my === seq.current) setError(e); });
  }, [url]);
  return [data, error];
}

const resLabel = (sec) => (sec >= 3600 ? '1시간' : `${sec / 60}분`);
const hhmm = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

/** 겹쳐 보일 것(서버 overlays) → 칸 번호(소수). 기간 앞에서 시작한 이벤트는 왼쪽 끝에 붙인다. */
export function marksOf(items, points, resolutionSec) {
  if (!items?.length || !points.length) return [];
  const t0 = points[0].t;
  const res = resolutionSec * 1000;
  const last = points.length - 1;
  const idx = (ms) => Math.min(Math.max((ms - t0) / res, 0), last);
  return items.map((o) => ({ ...o, i0: idx(o.at), i1: o.type === 'event' && o.end !== null ? idx(o.end) : null, inRange: o.at >= t0 }));
}

/** 커서가 가리키는 칸에서 일어난 것(발생·복구·변경·기록)과 그때 열려 있던 이벤트. */
function marksAt(marks, i) {
  if (i === null || i === undefined) return [];
  const out = [];
  for (const m of marks) {
    const at = Math.floor(m.i0);
    if (m.type !== 'event') { if (at === i) out.push({ m, text: `${m.label} ${hhmm(m.at)}` }); continue; }
    const end = m.i1 === null ? null : Math.floor(m.i1);
    if (m.inRange && at === i) out.push({ m, text: `${m.label} 발생 ${hhmm(m.at)}` });
    else if (end !== null && end === i) out.push({ m, text: `${m.label} 복구 ${hhmm(m.end)}` });
    else if (at <= i && (end === null || end > i)) out.push({ m, text: `${m.label} 진행 중` });
  }
  return out;
}

function MarksLine({ marks, hover, truncated }) {
  const here = marksAt(marks, hover);
  const count = (t) => marks.filter((m) => m.type === t).length;
  const swatch = (type, muted) => <span className={`mk mk-${type}`} style={{ background: type === 'event' ? (muted ? MARK_COLOR.muted : MARK_COLOR.event) : 'transparent', borderColor: MARK_COLOR[type] }} />;
  return (
    <div className="trend-marks" aria-live="polite">
      {here.length ? (
        <>
          {here.slice(0, 4).map(({ m, text }, k) => <span key={k} title={m.detail || ''}>{swatch(m.type, m.muted)}{text}{m.muted ? ' (무음)' : ''}</span>)}
          {here.length > 4 && <span className="muted">외 {here.length - 4}건</span>}
        </>
      ) : (
        <span className="muted">
          {swatch('event')}이벤트 {count('event')} · {swatch('config')}구성 변경 {count('config')} · {swatch('note')}조치 기록 {count('note')}
          {truncated ? ' · 가까운 것만 표시' : ''} — 그래프에 커서를 올리면 그때 일이 보입니다.
        </span>
      )}
    </div>
  );
}

function Charts({ data, withAvailability, showMarks = false }) {
  const usual = (k) => (withAvailability ? { loKey: `${k}Lo`, hiKey: `${k}Hi` } : {});
  const [hover, setHover] = useState(null);
  const marks = showMarks ? marksOf(data.overlays?.items, data.points, data.resolutionSec) : [];
  const mk = { marks };
  const s = data.summary;
  const sum = (k) => (s ? (s[k].avg === null ? '값 없음' : `평균 ${s[k].avg}% · 최대 ${s[k].max}%`) : '');
  return (
    <>
    {showMarks && data.overlays && <MarksLine marks={marks} hover={hover} truncated={data.overlays.truncated} />}
    <div className="trends">
      {CHARTS.map(([k, t]) => (
        <TrendChart
          key={k} title={t} points={data.points} valueKey={k} maxKey={`${k}Max`} threshold={data.thresholds?.[k]}
          resolutionSec={data.resolutionSec} hover={hover} onHover={setHover} summary={sum(k)} gap={data.gapBuckets} {...usual(k)} {...mk}
        />
      ))}
      {withAvailability && HW.filter(([k]) => s?.[k]?.samples > 0).map(([k, t, unit]) => (
        <TrendChart
          key={k} title={t} points={data.points} valueKey={k} maxKey={`${k}Max`} unit={unit} yMax={niceMax(Math.max(s[k].max, data.thresholds?.[k] ?? 0))} threshold={data.thresholds?.[k]}
          resolutionSec={data.resolutionSec} hover={hover} onHover={setHover} gap={data.gapBuckets} {...usual(k)} {...mk}
          summary={`평균 ${s[k].avg}${unit} · 최대 ${s[k].max}${unit}`}
        />
      ))}
      {withAvailability && (
        <TrendChart
          title="가용률(정상 보고 비율)" points={data.points} valueKey="availability" resolutionSec={data.resolutionSec}
          gap={data.gapBuckets} hover={hover} onHover={setHover} summary={s ? (s.availability === null ? '값 없음' : `기간 ${s.availability}%`) : ''} {...mk}
        />
      )}
    </div>
    </>
  );
}

/** 장비 추이 — CPU · 메모리 · 디스크 · 가용률. */
export function DeviceMetrics({ corpId, deviceId }) {
  const [range, setRange] = useState('24h');
  const [showMarks, setShowMarks] = useState(true);
  const [data, error] = useSeries(`/api/corps/${corpId}/devices/${deviceId}/metrics?range=${range}`);
  return (
    <>
      <div className="trend-bar">
        <RangePicker value={range} onChange={setRange} />
        <label className="check-inline"><input type="checkbox" checked={showMarks} onChange={(e) => setShowMarks(e.target.checked)} /> 이벤트·변경 표시</label>
        {data && <span className="muted">{resLabel(data.resolutionSec)} 단위 · 선은 평균, 옅은 파란 띠는 그 구간의 최대, 회색 띠는 평소 범위(같은 시각 지난 14일)</span>}
        <a className="btn" href={`/api/corps/${corpId}/devices/${deviceId}/metrics.csv?range=${range}`} download title="이 기간의 평균·최대를 CSV 로(시각은 UTC)">CSV</a>
      </div>
      <ErrorBox error={error} />
      {data ? <Charts data={data} withAvailability showMarks={showMarks} /> : !error && <div className="muted">불러오는 중…</div>}
    </>
  );
}

/** 법인(또는 데이터센터) 추이 — 장비 표본 가중 평균 + 상위 장비. */
export function CorpMetrics({ corpId, datacenterId }) {
  const [range, setRange] = useState('24h');
  const [metric, setMetric] = useState('cpu');
  const [tags, setTags] = useState('');
  const dc = datacenterId ? `&datacenterId=${datacenterId}` : '';
  const tq = tags ? `&tags=${encodeURIComponent(tags)}` : '';
  const [data, error] = useSeries(`/api/corps/${corpId}/metrics?range=${range}&metric=${metric}${dc}${tq}`);
  return (
    <>
      <div className="trend-bar">
        <RangePicker value={range} onChange={setRange} />
        <TagFilter corpId={corpId} value={tags} onChange={setTags} />
        {data && data.deviceCount !== null && <span className="badge">대상 장비 {data.deviceCount}대</span>}
        {data && <span className="muted">{resLabel(data.resolutionSec)} 단위 · 선은 장비 전체 평균, 옅은 띠는 가장 높은 장비 값</span>}
      </div>
      <ErrorBox error={error} />
      {data ? (
        <>
          <Charts data={data} />
          <div className="trend-top">
            <div className="trend-bar">
              <b>이 기간 평균 사용률 상위 10대</b>
              <select value={metric} onChange={(e) => setMetric(e.target.value)} aria-label="기준 지표">
                {CHARTS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
              </select>
            </div>
            <Table
              rowKey={(r) => r.deviceId}
              rows={data.top}
              empty="이 기간에 받은 값이 없습니다."
              columns={[
                { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${corpId}/devices/${r.deviceId}`}>{r.name}</a> },
                { key: 'avg', title: '평균', render: (r) => `${r.avg}%` },
                { key: 'max', title: '최대', render: (r) => (r.max === null ? '—' : `${r.max}%`) },
                { key: 'bar', title: '', nosort: true, render: (r) => <span className="mini"><span style={{ width: `${Math.min(r.avg, 100)}%` }} /></span> },
              ]}
            />
          </div>
        </>
      ) : !error && <div className="muted">불러오는 중…</div>}
    </>
  );
}
