// 흡기 온도 — 엣지 0.11.0+ 는 inletC(Redfish Intake)를 보낸다. 옛 엣지 보고는 온도 센서 이름으로 찾는다(엣지 redfish.js INLET_RE 와 같은 낱말).
// 중앙 정제(agentApi sanitizeHardware)와 화면 조회(compute.js) 가 이 하나를 쓴다 — 지표 롤업에 쌓이는 값과 화면 값이 갈리지 않게.
export const INLET_RE = /inlet|intake|ambient/i;

/** 하드웨어 요약 → 흡기 온도(°C) | null. 못 찾으면 null(최고 온도로 대신하지 않는다 — 대부분 CPU 온도라 뜻이 다르다). */
export function inletOf(data) {
  if (typeof data?.inletC === 'number' && Number.isFinite(data.inletC)) return data.inletC;
  const named = (Array.isArray(data?.components) ? data.components : [])
    .filter((c) => c && c.kind === 'temp' && typeof c.reading === 'number' && Number.isFinite(c.reading) && typeof c.name === 'string' && INLET_RE.test(c.name)).map((c) => c.reading);
  return named.length ? Math.max(...named) : null;
}
