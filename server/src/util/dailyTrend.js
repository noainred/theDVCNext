// 하루 한 점 추이 + 추정선 — 클러스터 N+1(cluster/forecast.js)·데이터스토어(datastore/datastores.js)가 같이 쓴다.
//   점: [오늘−days+1, 오늘] KST 날짜마다 하나, 기록 없는 날은 null(0 으로 채우지 않는다).
//   추정선: 예측이 있으면 오늘 점(= 예측의 지금 값)에서 시작해 하루 기울기만큼, 100 에 닿는 날 + 2일까지(최대 60일).
const DAY = 86400000;
export const TREND_DAYS = [30, 90];
export const PROJ_MAX_DAYS = 60;
export const kstDay = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
export const firstDay = (days, at) => kstDay(at - (days - 1) * DAY);

/** byDay: Map(day → 행), pick(행|undefined) → 그날 값 객체(없으면 null 들). */
export function dailyPoints(byDay, days, at, pick) {
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = kstDay(at - i * DAY);
    out.push({ t: Date.parse(`${day}T00:00:00+09:00`), ...pick(byDay.get(day)) });
  }
  return out;
}

/** fc: { current, slopePerDay, daysToFull } — points 를 그 자리에서 늘린다. blank: 미래 칸의 실제 값 자리(null 들). */
export function addProjection(points, key, fc, blank) {
  if (!fc || !points.length) return points;
  const last = points[points.length - 1];
  last[key] = fc.current;
  const ahead = Math.min(PROJ_MAX_DAYS, Math.ceil(Math.max(0, fc.daysToFull)) + 2);
  for (let i = 1; i <= ahead; i += 1) points.push({ t: last.t + i * DAY, ...blank, [key]: Math.round((fc.current + fc.slopePerDay * i) * 10) / 10 });
  return points;
}
