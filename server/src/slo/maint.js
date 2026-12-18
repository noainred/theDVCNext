// 장비 SLO 에서 점검 시간 빼기 — Datadog SLO 의 'status correction' 과 같은 뜻(계획된 작업이 오류 예산을 쓰지 않게).
//
//   점검 구간 = 1회성 점검 시간(downtimes — 끝난 뒤 30일 보관, SLO 기간 최대 30일과 같다) + 반복 일정(downtime_schedules)을 기간 안으로 펼친 창.
//   범위 판정은 무음과 같은 muteOf(장비 하나·하위 포함·태그 범위·법인 전체). 운영 상태 '점검'·vCenter 유지보수 모드는 지난 기록이 없어 넣지 않는다.
//   롤업 칸(1시간·5분)은 나눌 수 없으므로 점검 구간에 조금이라도 걸친 칸을 통째로 뺀다 — 뺀 표본 수를 함께 돌려준다(가리지 않게).
//   반복 일정은 지금 설정으로 펼친다(일정을 바꾸면 지난 기간도 바뀐다 — 서비스 상태 기록처럼 그때 적어 두지 않는다). 서머타임이 바뀌는 날은 한 시간 어긋날 수 있다.
import { muteOf, ancestorFn } from '../monitor/downtime.js';
import { localParts } from '../monitor/schedule.js';
import { parseTagFilter, colToTags } from '../tags.js';

const DAY = 86400000;
const MIN = 60000;
const parseDays = (col) => String(col || '').split(',').map(Number).filter((n) => n >= 1 && n <= 7);

/** 반복 일정 하나 → [from, to) 와 겹치는 창 [[start, end]] (start 순). 시간대를 못 읽으면 빈 목록. */
export function scheduleWindowsIn(s, from, to) {
  const days = Array.isArray(s.weekdays) ? s.weekdays : parseDays(s.weekdays);
  const out = [];
  const seen = new Set();
  // 하루씩 걸으며 그 현지 날짜의 자정을 구한다(창이 자정을 넘을 수 있으니 하루 앞부터).
  for (let t = from - DAY; t < to + DAY; t += DAY) {
    let p;
    try { p = localParts(t, s.timezone); } catch { return []; }
    const midnight = t - (t % MIN) - p.minute * MIN;
    if (!days.includes(p.weekday) || seen.has(midnight)) continue;
    seen.add(midnight);
    const start = midnight + s.start_minute * MIN;
    const end = start + s.duration_minutes * MIN;
    if (end > from && start < to) out.push([Math.max(start, from), Math.min(end, to)]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** 법인의 [from, to) 점검 구간 — [{ device_id, include_downstream, terms, start, end }] */
export function maintWindows(db, corpId, from, to) {
  const terms = (f) => (f ? parseTagFilter(f).terms || [] : null);
  const out = db.prepare('SELECT * FROM downtimes WHERE corp_id = ? AND starts_at < ? AND ends_at > ?').all(corpId, to, from)
    .map((d) => ({ id: d.id, device_id: d.device_id, include_downstream: d.include_downstream, terms: terms(d.tag_filter), start: Math.max(d.starts_at, from), end: Math.min(d.ends_at, to) }));
  for (const s of db.prepare('SELECT * FROM downtime_schedules WHERE corp_id = ? AND enabled = 1').all(corpId)) {
    for (const [start, end] of scheduleWindowsIn(s, from, to)) {
      out.push({ id: `s${s.id}`, device_id: s.device_id, include_downstream: s.include_downstream, terms: terms(s.tag_filter), start, end });
    }
  }
  return out;
}

/** 구간 목록 → res 칸으로 넓혀 합친 [[b0, b1)] (초, 걸친 칸 통째로, 겹치거나 맞닿으면 하나로). */
export function bucketRanges(intervals, res) {
  const r = intervals.map(([s, e]) => [Math.floor(s / 1000 / res) * res, Math.ceil(e / 1000 / res) * res]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const x of r) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([...x]);
  }
  return out;
}

/**
 * 대상 장비(ids)별 점검 구간 → { windows, devices, groups(res, lo, hi) } | null(걸린 것 없음).
 * groups 는 같은 칸 범위를 쓰는 장비끼리 묶는다(법인 전체 점검이면 한 묶음) — 범위마다 한 번만 읽게.
 */
export function maintPlan(db, corpId, ids, from, to) {
  const wins = maintWindows(db, corpId, from, to);
  if (!wins.length || !ids.size) return null;
  const rows = db.prepare('SELECT id, tags, upstream_id FROM devices WHERE corp_id = ?').all(corpId);
  const anc = wins.some((w) => w.include_downstream) ? ancestorFn(rows) : () => [];
  const perDev = new Map();
  for (const r of rows) {
    if (!ids.has(r.id)) continue;
    const dev = { id: r.id, tags: colToTags(r.tags), ancestors: anc(r.id) };
    const iv = wins.filter((w) => muteOf(dev, [{ ...w, ends_at: w.end }])).map((w) => [w.start, w.end]);
    if (iv.length) perDev.set(r.id, iv);
  }
  if (!perDev.size) return null;
  return {
    windows: wins.length,
    devices: perDev.size,
    /** res 칸·[lo, hi) 초 안으로 자른 묶음 → [{ devices:Set, ranges:[[b0,b1)] }] */
    groups(res, lo, hi) {
      const by = new Map();
      for (const [id, iv] of perDev) {
        const ranges = bucketRanges(iv, res).map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => b > a);
        if (!ranges.length) continue;
        const key = JSON.stringify(ranges);
        if (!by.has(key)) by.set(key, { devices: new Set(), ranges });
        by.get(key).devices.add(id);
      }
      return [...by.values()];
    },
    /** 장비 한 대가 이 칸(res, bucket 초)에서 빠지는가 — 일별 가용률용 */
    excludes(id, res, bucket) {
      const iv = perDev.get(id);
      if (!iv) return false;
      const s = bucket * 1000; const e = s + res * 1000;
      return iv.some(([a, b]) => a < e && b > s);
    },
  };
}
