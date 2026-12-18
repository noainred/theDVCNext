// 클러스터 쏠림(불균형) — 같은 클러스터의 일하는 호스트끼리 CPU·메모리 사용률 차이가 큰지.
//
//   판정(balanceOf, 순수): 연결됨·유지보수 아님인 호스트 중 값을 읽은 것이 2대 이상일 때, 가장 높은 − 가장 낮은 ≥ SPREAD_PP(30%p)
//     이고 가장 높은 ≥ HOT_PCT(70%) 이면 쏠림. 못 읽은 호스트는 빼고 partial 로 표시한다(0 으로 세지 않음).
//   이동안(어느 VM 을 어디로)은 compute/rebalance.js balancePlan.

export const SPREAD_PP = 30;
export const HOT_PCT = 70;
const r1 = (v) => Math.round(v * 10) / 10;
export const METRIC_TEXT = Object.freeze({ cpu: 'CPU', mem: '메모리' });

/** hosts: [{ name, connection, maintenance, cpuPct, memPct }] → { cpu, mem, imbalanced, metric } (값 읽은 일하는 호스트 2대 미만이면 그 지표 null). */
export function balanceOf(hosts) {
  const working = hosts.filter((h) => h.connection === 'connected' && h.maintenance !== true);
  const one = (key) => {
    const known = working.filter((h) => typeof h[key] === 'number');
    if (known.length < 2) return null;
    const sorted = [...known].sort((a, b) => b[key] - a[key] || a.name.localeCompare(b.name));
    const hot = sorted[0]; const cool = sorted[sorted.length - 1];
    const spread = r1(hot[key] - cool[key]);
    return { hot: hot.name, max: hot[key], cool: cool.name, min: cool[key], spread, imbalanced: spread >= SPREAD_PP && hot[key] >= HOT_PCT, partial: known.length < working.length };
  };
  const cpu = one('cpuPct'); const mem = one('memPct');
  const metric = cpu?.imbalanced && (!mem?.imbalanced || cpu.spread >= mem.spread) ? 'cpu' : mem?.imbalanced ? 'mem' : null;
  return { cpu, mem, imbalanced: metric !== null, metric };
}

/** 쏠림 한 줄 글 — '호스트 간 CPU 사용률 차이 64%p (a 86% ↔ b 22%)'. */
export function balanceText(b) {
  const x = b[b.metric];
  return `호스트 간 ${METRIC_TEXT[b.metric]} 사용률 차이 ${x.spread}%p (${x.hot} ${x.max}% ↔ ${x.cool} ${x.min}%)`;
}
