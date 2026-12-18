// 장비 상태 판정 — 순수 함수. 엣지가 올린 최신 상태 + 중앙 감시 설정으로 화면에 보일 상태를 정한다.
//
//   up / down / unknown : 엣지가 보고한 상태
//   stale               : 마지막 보고가 '수집 주기 × STALE_FACTOR' 보다 오래됨 — 정상에도 장애에도 넣지 않고 따로 센다
//   unreported          : 한 번도 보고되지 않음
// 임계치 초과(breaches)는 값이 있는(null 아님) 지표만 비교한다. 오래된 값으로는 판정하지 않는다.

export const DEFAULT_POLL_SEC = 300;
export const STALE_FACTOR = 3;
export const METRICS = Object.freeze(['cpu', 'memory', 'disk']);
// 임계 감시 대상 — 사용률 3종 + vCenter 성능 카운터(CPU 준비율 %, 디스크 최대 지연 ms)
export const COND_METRICS = Object.freeze(['cpu', 'memory', 'disk', 'ready', 'latency']);
const PERF_FIELD = { ready: 'cpuReadyPct', latency: 'diskLatencyMs' };
/** 보고·상태에서 감시 지표 값(없으면 null) */
export function condValue(src, m) {
  const v = PERF_FIELD[m] ? src?.perf?.[PERF_FIELD[m]] : src?.[m];
  return v === undefined ? null : v;
}

export function staleAfterMs(monitoring) {
  const sec = monitoring?.pollIntervalSec || DEFAULT_POLL_SEC;
  return sec * STALE_FACTOR * 1000;
}

/** status 행(없으면 null) → { state, breaches:[{metric,value,threshold}] } */
export function deviceHealth(status, monitoring, nowMs) {
  if (!status) return { state: 'unreported', breaches: [] };
  if (nowMs - status.observedAt > staleAfterMs(monitoring)) return { state: 'stale', breaches: [] };
  const th = monitoring?.thresholds || {};
  const breaches = [];
  for (const m of COND_METRICS) {
    const v = condValue(status, m);
    if (v !== null && v !== undefined && th[m] != null && v >= th[m]) breaches.push({ metric: m, value: v, threshold: th[m] });
  }
  return { state: status.state, breaches };
}

export function emptyHealthCounts() {
  return { up: 0, down: 0, unknown: 0, stale: 0, unreported: 0, breaching: 0 };
}

/** 엣지 에이전트 온라인 여부(마지막 접속이 수집 주기 × STALE_FACTOR 안). */
export function agentOnline(lastSeenAt, monitoring, nowMs) {
  return !!lastSeenAt && nowMs - lastSeenAt <= staleAfterMs(monitoring);
}
