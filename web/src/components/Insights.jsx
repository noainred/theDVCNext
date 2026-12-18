import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from './Table.jsx';
import { ago } from './health.jsx';

const M = { cpu: 'CPU', memory: '메모리', disk: '디스크', temp: '온도', power: '전력', inlet: '흡기 온도' };
const U = { cpu: '%', memory: '%', disk: '%', temp: '°C', power: 'W', inlet: '°C' };
const days = (d) => (d === null || d === undefined ? '—' : d === 0 ? '이미 넘음' : d < 1 ? '하루 안' : d > 365 ? '1년 넘게' : `${Math.round(d)}일 뒤`);

export function AnomalyTable({ rows, showCorp = false, showDevice = true, limit = 10 }) {
  return (
    <Table
      rows={rows}
      limit={limit}
      rowKey={(r) => `${r.deviceId}-${r.metric}`}
      empty="평소와 크게 다른 장비가 없습니다."
      columns={[
        ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (r) => <a href={`#/corps/${r.corpId}`}>{r.corpCode}</a> }] : []),
        ...(showDevice ? [{ key: 'deviceName', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.deviceName}</a> }] : []),
        { key: 'metric', title: '지표', render: (r) => M[r.metric] || r.metric },
        { key: 'value', title: '지금(최근 1시간)', render: (r) => <b>{r.value}{U[r.metric]}</b> },
        { key: 'expected', title: '평소', render: (r) => `${r.expected}${U[r.metric]} (${Math.max(r.lower, 0)}~${r.upper})` },
        { key: 'score', title: '벗어남', sort: (r) => Math.abs(r.score), render: (r) => <span className={`badge ${Math.abs(r.score) >= 8 ? 'bad' : 'warn'}`}>{r.direction === 'up' ? '높음' : '낮음'} · 편차 {Math.abs(r.score).toFixed(1)}</span> },
        { key: 'since', title: '시작', render: (r) => <span title={fmtTime(r.since)}>{ago(r.since)}</span> },
      ]}
    />
  );
}

export function ForecastTable({ rows, showCorp = false, showDevice = true, limit = 10 }) {
  return (
    <Table
      rows={rows}
      limit={limit}
      rowKey={(r) => `${r.deviceId}-${r.metric}`}
      empty="가득 찰 추세인 장비가 없습니다."
      columns={[
        ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (r) => <a href={`#/corps/${r.corpId}`}>{r.corpCode}</a> }] : []),
        ...(showDevice ? [{ key: 'deviceName', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.deviceName}</a> }] : []),
        { key: 'metric', title: '지표', render: (r) => M[r.metric] || r.metric },
        { key: 'current', title: '지금', render: (r) => `${r.current}%` },
        { key: 'slopePerDay', title: '증가', render: (r) => `하루 +${r.slopePerDay}%p` },
        { key: 'daysToThreshold', title: '임계 도달', sort: (r) => r.daysToThreshold ?? 1e9, render: (r) => (r.threshold === null ? <span className="muted">임계 없음</span> : <span className={r.daysToThreshold !== null && r.daysToThreshold < 14 ? 'badge bad' : ''}>{days(r.daysToThreshold)} ({r.threshold}%)</span>) },
        { key: 'daysToFull', title: '가득 참', sort: (r) => r.daysToFull ?? 1e9, render: (r) => days(r.daysToFull) },
        { key: 'r2', title: '추세 신뢰', render: (r) => `R² ${r.r2} · ${r.days}일` },
      ]}
    />
  );
}

/** 인사이트 묶음 — url 이 주는 { anomalies, forecasts } 를 두 표로. */
export default function Insights({ url, showCorp = false }) {
  const [d, setD] = useState(null);
  useEffect(() => { get(url).then(setD, () => setD({ anomalies: [], forecasts: [] })); }, [url]);
  if (!d) return <div className="muted">불러오는 중…</div>;
  return (
    <>
      <p className="muted" style={{ marginTop: 0 }}>외부 전송 없이 포탈 안에서 10분마다 계산합니다. 평소 범위는 같은 시각의 지난 14일, 예측은 최근 30일 하루 평균의 직선 추세입니다(추정).</p>
      <h4 className="subh">평소와 다른 장비 {d.anomalies.length}건</h4>
      <AnomalyTable rows={d.anomalies} showCorp={showCorp} />
      <h4 className="subh">용량 예측 {d.forecasts.length}건</h4>
      <ForecastTable rows={d.forecasts} showCorp={showCorp} />
    </>
  );
}
