import React, { useEffect, useRef, useState } from 'react';
import { get } from '../api.js';
import { ErrorBox, Card } from './ui.jsx';
import MultiChart, { PALETTE, fmtVal } from './MultiChart.jsx';
import { beforeDuring } from '../incidentStats.js';

export const METRIC_LABEL = {
  availability: '가용률', cpu: 'CPU', memory: '메모리', disk: '디스크', ready: 'CPU 준비율', latency: '디스크 지연', net: '네트워크', temp: '온도', power: '전력', inlet: '흡기 온도',
};
const ORDER = ['availability', 'cpu', 'memory', 'disk', 'ready', 'latency', 'net', 'inlet', 'temp', 'power'];

const hhmm = (ms) => { const x = new Date(ms); return `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`; };

/** 사건 전후 지표 — 영향 장비(처음 열린 순서로 최대 8대)를 한 그래프로, 시작·복구 시각을 점선으로. */
export default function IncidentMetrics({ corpId, incidentId }) {
  const [metric, setMetric] = useState('');
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    setError(null);
    get(`/api/corps/${corpId}/incidents/${incidentId}/metrics${metric ? `?metric=${encodeURIComponent(metric)}` : ''}`)
      .then((x) => { if (my === seq.current) setD(x); }, (e) => { if (my === seq.current) setError(e); });
  }, [corpId, incidentId, metric]);
  if (error && !d) return <Card title="사건 전후 지표"><ErrorBox error={error} /></Card>;
  if (!d) return <Card title="사건 전후 지표"><span className="muted">불러오는 중…</span></Card>;
  const cur = d.metric;
  const markers = [{ at: d.openedAt, label: '시작' }, ...(d.closedAt ? [{ at: d.closedAt, label: '복구' }] : [])];
  const worstWord = cur === 'availability' ? '사건 중 최저' : '사건 중 최대';
  const notes = [
    d.resolutionSec >= 3600 ? '오래됐거나 긴 사건이라 1시간 평균으로 보입니다.' : '',
    d.cut ? '사건이 길어 앞쪽 14일만 보입니다.' : '',
    d.expired ? '지표 보관 기간(35일)이 지나 값이 남아 있지 않습니다.' : '',
    d.more ? `영향 장비 중 처음 이벤트가 열린 ${d.series.length}대만 그렸습니다(나머지 ${d.more}대).` : '',
  ].filter(Boolean);
  return (
    <Card title={`사건 전후 지표 · ${METRIC_LABEL[cur] || cur}`}>
      <ErrorBox error={error} />
      <div className="chips" role="group" aria-label="지표 고르기">
        {ORDER.filter((m) => d.metrics.includes(m)).map((m) => (
          <button key={m} type="button" className={`chip ${m === cur ? 'on' : ''}`} aria-pressed={m === cur} onClick={() => setMetric(m)}>
            {METRIC_LABEL[m]}{m === d.defaultMetric ? ' · 기본' : ''}
          </button>
        ))}
      </div>
      <p className="muted" style={{ fontSize: 12, margin: '6px 0 8px' }}>
        시작 1시간 전부터 {d.closedAt ? '복구 30분 뒤' : '지금'}까지 · {d.resolutionSec >= 3600 ? '1시간' : '5분'} 평균 · 단위 {d.unit}
      </p>
      <MultiChart t={d.t} series={d.series} unit={d.unit} resolutionSec={d.resolutionSec} label={`사건 ${METRIC_LABEL[cur] || cur}`} markers={markers} />
      {d.series.length > 0 && (
        <div className="legend legend-inc">
          {d.series.map((s) => {
            const st = beforeDuring(d.t, s.values, d.openedAt, d.closedAt, cur, d.resolutionSec * 1000);
            return (
              <div key={s.key} className="legend-row">
                <i style={{ background: PALETTE[s.slot % PALETTE.length] }} />
                <span className="mchart-name"><a href={`#/corps/${corpId}/devices/${s.deviceId}`}>{s.label}</a></span>
                <span className="muted">첫 이벤트 {hhmm(s.firstAt)} · 직전 평균 {fmtVal(st.before, d.unit)} · {worstWord} {fmtVal(st.worst, d.unit)}</span>
              </div>
            );
          })}
        </div>
      )}
      {notes.length > 0 && <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>{notes.join(' ')}</p>}
    </Card>
  );
}
