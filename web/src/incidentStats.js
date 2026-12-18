// 사건 전후 지표의 요약 수치 — 화면(IncidentMetrics)과 서버 테스트가 같은 함수를 쓴다.

const round1 = (x) => Math.round(x * 10) / 10;
/**
 * 사건 직전(시작 전) 평균과 사건 중 가장 나쁜 값 — 가용률은 낮을수록 나쁘다.
 * t 는 버킷 시작 시각, resMs 는 버킷 길이 — 시작 시각이 걸친 버킷은 '사건 중' 으로 센다(직전 평균에 사건 값이 섞이지 않게).
 */
export function beforeDuring(t, values, openedAt, closedAt, metric, resMs) {
  const before = []; const during = [];
  const end = closedAt ?? Infinity;
  t.forEach((ts, i) => {
    const v = values[i];
    if (typeof v !== 'number') return;
    if (ts + resMs <= openedAt) before.push(v);
    else if (ts <= end) during.push(v);
  });
  const worst = during.length ? (metric === 'availability' ? Math.min(...during) : Math.max(...during)) : null;
  return { before: before.length ? round1(before.reduce((a, b) => a + b, 0) / before.length) : null, worst };
}
