// 사건 전후 지표 — 영향 장비의 지표를 사건 1시간 전부터 복구 30분 뒤(진행 중이면 지금)까지 한 그래프로.
//
//   '무엇이 먼저 나빠졌나' 를 보려는 것이라 영향 장비를 처음 이벤트가 열린 순서로 최대 8대 고른다(색 순서도 그대로).
//   기본 지표는 사건에 가장 많은 이벤트 종류를 따른다(임계 초과 → 그 지표, 장애·보고 끊김·서비스 점검 → 가용률, 포트 → 네트워크, 하드웨어 → 온도).
//   5분 롤업은 3일만 남으므로 오래된 사건이나 이틀 넘는 구간은 1시간 해상도로 보이고, 35일이 지나면 값이 없다(expired).
import { RES_5M, RES_1H, RETENTION_MS, deviceSeries, frame } from '../metrics/rollup.js';
import { DEVICE_METRICS, UNITS } from '../dashboard/dashboards.js';

export const INCIDENT_METRICS = Object.freeze([...DEVICE_METRICS, 'availability']);
export const MAX_DEVICES = 8;
export const BEFORE_MS = 60 * 60000;
export const AFTER_MS = 30 * 60000;
export const MAX_SPAN_MS = 14 * 86400000;
const FIVE_MIN_MAX_SPAN_MS = 2 * 86400000;

const KIND_METRIC = {
  'breach:cpu': 'cpu', 'breach:memory': 'memory', 'breach:disk': 'disk', 'breach:ready': 'ready', 'breach:latency': 'latency',
  down: 'availability', stale: 'availability', check: 'availability', port: 'net', port_errors: 'net', hardware: 'temp',
};

/** 사건에 가장 많은 이벤트 종류로 기본 지표를 고른다(같으면 위 표 순서). 맞는 것이 없으면 cpu. */
export function defaultMetric(byKind) {
  let best = null;
  for (const [kind, metric] of Object.entries(KIND_METRIC)) {
    const n = byKind[kind] || 0;
    if (n > 0 && (!best || n > best.n)) best = { metric, n };
  }
  return best ? best.metric : 'cpu';
}

/** 보여 줄 구간 — 롤업 해상도에 맞춰 내림. 너무 긴 사건은 앞부분(원인 쪽) 14일만. */
export function incidentWindow(inc, nowMs = Date.now()) {
  const start = inc.opened_at - BEFORE_MS;
  const wantEnd = Math.min((inc.closed_at ?? nowMs) + AFTER_MS, nowMs);
  const end = Math.min(wantEnd, start + MAX_SPAN_MS);
  const fiveMin = end - start <= FIVE_MIN_MAX_SPAN_MS && start >= nowMs - RETENTION_MS[RES_5M] + RES_5M * 1000;
  const res = fiveMin ? RES_5M : RES_1H;
  const from = Math.floor(start / 1000 / res) * res;
  const to = Math.max(from, Math.floor(end / 1000 / res) * res);
  return { range: 'incident', res, from, to, cut: end < wantEnd, expired: end < nowMs - RETENTION_MS[RES_1H] };
}

/**
 * devices: analyzeIncident 의 devices([{ id, name, type, firstAt }]).
 * 반환 values 는 버킷별 평균(가용률은 up/(up+down) %). 받은 값이 없는 칸은 null.
 */
export function incidentMetrics(db, inc, devices, metric, nowMs = Date.now()) {
  const spec = incidentWindow(inc, nowMs);
  const picked = [...devices].sort((a, b) => a.firstAt - b.firstAt || a.id - b.id).slice(0, MAX_DEVICES);
  const series = picked.map((d, i) => {
    const s = deviceSeries(db, d.id, spec);
    return { key: `d${d.id}`, deviceId: d.id, label: d.name, type: d.type, slot: i, firstAt: d.firstAt, values: s.points.map((p) => p[metric] ?? null) };
  });
  return {
    metric, unit: metric === 'availability' ? '%' : UNITS[metric], resolutionSec: spec.res,
    t: frame(spec).map((b) => b * 1000), openedAt: inc.opened_at, closedAt: inc.closed_at,
    series, more: Math.max(0, devices.length - picked.length), cut: spec.cut, expired: spec.expired,
  };
}
