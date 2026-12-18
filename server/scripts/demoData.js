// 데모 지표 값(합성) — 낮에 오르는 CPU · 천천히 차는 디스크 · 법인마다 한 대는 최근 40분 동안 응답 없음.
const rnd = (k) => { const x = Math.sin(k) * 10000; return x - Math.floor(x); };
const STEP = 5 * 60000;

// 버전 분포·버전 기준선을 볼 수 있게 — 호스트 셋 중 하나는 한 단계 낮은 빌드(합성 값, 실제 배포 현황이 아님).
const ESXI = [['8.0.3', '24022510'], ['8.0.2', '22380479']];
function inventoryOf(name, seed, i) {
  if (name.includes('-esx-')) {
    const [v, b] = ESXI[(i + seed) % 3 === 0 ? 1 : 0];
    return { esxiVersion: v, esxiBuild: b, hwVendor: 'Dell Inc.', hwModel: 'PowerEdge R750' };
  }
  if (name.includes('-vc-')) return { vcVersion: '8.0.3', vcBuild: seed === 2 ? '23319993' : '24091160' };
  return null;
}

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
      ...(inventoryOf(name, seed, i) ? { inventory: inventoryOf(name, seed, i) } : {}),
    };
  });
}
