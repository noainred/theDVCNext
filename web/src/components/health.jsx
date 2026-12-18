import React from 'react';
import { fmtTime } from '../api.js';

export const HEALTH = {
  up: { text: '정상', tone: 'good' },
  down: { text: '장애', tone: 'bad' },
  unknown: { text: '확인 불가', tone: '' },
  stale: { text: '보고 끊김', tone: 'warn' },
  unreported: { text: '미보고', tone: 'muted' },
};
const METRIC = { cpu: 'CPU', memory: '메모리', disk: '디스크', ready: 'CPU 준비율', latency: '디스크 지연' };
/** 임계 초과 한 줄 — 'CPU 92% ≥ 90%' · '디스크 지연 45ms ≥ 30ms' */
export const breachText = (b) => { const u = b.metric === 'latency' ? 'ms' : '%'; return `${METRIC[b.metric] || b.metric} ${Math.round(b.value * 10) / 10}${u} ≥ ${b.threshold}${u}`; };

export function HealthBadge({ health }) {
  const h = HEALTH[health?.state] || HEALTH.unreported;
  return (
    <span className="health">
      <span className={`dot ${h.tone}`} />{h.text}
      {health?.breaches?.length > 0 && <span className="badge warn" title={health.breaches.map(breachText).join('\n')}>임계 {health.breaches.length}</span>}
    </span>
  );
}

/** 상태 분포 막대 — counts: { up, down, unknown, stale, unreported } */
export function HealthBar({ counts }) {
  const keys = ['down', 'stale', 'unknown', 'up', 'unreported'];
  const total = keys.reduce((a, k) => a + (counts[k] || 0), 0);
  if (!total) return <span className="muted">장비 없음</span>;
  return (
    <div className="hbar" title={keys.map((k) => `${HEALTH[k].text} ${counts[k] || 0}`).join(' · ')}>
      {keys.map((k) => (counts[k] ? <span key={k} className={`seg ${k}`} style={{ flexGrow: counts[k] }} /> : null))}
    </div>
  );
}

export const pct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 10) / 10}%`);
export const ago = (ms) => {
  if (!ms) return '—';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}초 전`;
  if (s < 3600) return `${Math.round(s / 60)}분 전`;
  if (s < 86400) return `${Math.round(s / 3600)}시간 전`;
  return fmtTime(ms);
};
