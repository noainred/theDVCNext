// 데모 지표 값(합성) — 낮에 오르는 CPU · 천천히 차는 디스크 · 법인마다 한 대는 최근 40분 동안 응답 없음.
const rnd = (k) => { const x = Math.sin(k) * 10000; return x - Math.floor(x); };
const STEP = 5 * 60000;

/** names 의 장비마다 보고 한 줄. end 는 '지금' 기준(장애 구간 계산용). */
export function demoDevices(names, seed, at, end = at, { outage = true } = {}) {
  const hour = new Date(at).getUTCHours() + new Date(at).getUTCMinutes() / 60;
  return names.map((name, i) => {
    const k = seed * 1000 + i * 31 + Math.floor(at / STEP);
    const daily = 25 * Math.sin(((hour + seed * 8) / 24) * Math.PI * 2);
    const down = outage && i === 3 && at > end - 40 * 60000;
    return {
      name, state: down ? 'down' : 'up', detail: down ? 'TCP 443 연결 거부' : 'ok',
      cpu: down ? null : Math.round(Math.max(2, Math.min(98, 45 + daily + (i % 5) * 6 + rnd(k) * 12))),
      memory: down ? null : Math.round(55 + (i % 4) * 7 + rnd(k + 1) * 6),
      disk: down ? null : Math.round(40 + i * 1.5 + rnd(k + 2) * 2),
    };
  });
}
