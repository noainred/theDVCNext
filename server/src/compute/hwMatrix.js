// 하드웨어 점검표 — 물리 서버(ESXi 호스트 · 서버 장비) 한 줄 × 칸(장비 · Redfish 부분 다섯 · 흡기 · BMC 기록 7일 · 보증 · EOL).
// 판정은 serversView(물리 서버 탭 칸과 같은 값)를 그대로 쓴다 — 새 수집·새 판정 없음. 흡기 경계는 hwFacts.js(ASHRAE 권장 27 · A1 허용 32)와 같다.
// compute.js 가 아니라 따로 두는 이유: hwFacts → refresh → compute 로 이어져 compute.js 에서 hwFacts 를 부르면 고리가 생긴다.
import { serversView, PARTS, PART_TEXT, SOON_DAYS } from './compute.js';
import { INLET_RECOMMENDED_MAX, INLET_ALLOWED_MAX } from './hwFacts.js';

export const HW_CELLS = Object.freeze([['state', '장비'], ...Object.keys(PARTS).map((p) => [p, PART_TEXT[p]]), ['inlet', '흡기'], ['logs', 'BMC 기록 7일'], ['warranty', '보증'], ['eol', 'EOL']]);
const RANK = { bad: 4, warn: 3, info: 2, ok: 1, stale: 0 };

/** 남은 날 → 칸(지남 = 주의, soonDays 안 = 참고). 날짜를 모르면 null */
function lifeCell(date, days, soonDays, what) {
  if (!date || days === null || days === undefined) return null;
  if (days < 0) return { tone: 'warn', text: `${-days}일 지남`, title: `${what} ${date} 지남` };
  if (days <= soonDays) return { tone: 'info', text: `${days}일 남음`, title: `${what} ${date}` };
  return { tone: 'ok', text: date.slice(0, 7), title: `${what} ${date}` };
}

/** 순수 — serversView 의 서버 한 대 → 칸들(못 받은 칸 null) */
export function serverCells(s, soonDays = SOON_DAYS) {
  const state = s.state === 'down' ? { tone: 'bad', text: '장애', title: '장비 장애로 보고됨' }
    : s.state === 'stale' ? { tone: 'bad', text: '보고 끊김', title: '엣지 보고가 끊김' }
      : s.maint ? { tone: 'info', text: '유지보수', title: `vCenter 유지보수 모드 ${s.maint.days}일째` }
        : s.state === 'up' ? { tone: 'ok', text: '정상', title: null }
          : s.state && s.state !== 'unreported' ? { tone: 'info', text: '상태 모름', title: `장비 상태 ${s.state}` } : null;
  const hw = s.hw;
  const out = { state };
  for (const p of Object.keys(PARTS)) {
    const t = hw?.parts?.[p] ?? null;
    out[p] = t === null ? null : t === 'bad' ? { tone: 'bad', text: '위험', title: `Redfish ${PART_TEXT[p]} 위험` }
      : t === 'warn' ? { tone: 'warn', text: '경고', title: `Redfish ${PART_TEXT[p]} 경고` } : { tone: 'ok', text: '정상', title: null };
  }
  const c = typeof hw?.inletC === 'number' && Number.isFinite(hw.inletC) ? hw.inletC : null;
  out.inlet = c === null ? null : c > INLET_ALLOWED_MAX ? { tone: 'bad', text: `${c}°C`, title: `흡기 ${c}°C — ASHRAE A1 허용 상한 ${INLET_ALLOWED_MAX}°C 넘음` }
    : c > INLET_RECOMMENDED_MAX ? { tone: 'warn', text: `${c}°C`, title: `흡기 ${c}°C — ASHRAE 권장 상한 ${INLET_RECOMMENDED_MAX}°C 넘음` }
      : { tone: 'ok', text: `${c}°C`, title: null };
  const l = hw?.logs7d ?? null;
  out.logs = !l ? null : l.critical ? { tone: 'bad', text: `위험 ${l.critical}`, title: `최근 7일 BMC 기록 위험 ${l.critical} · 경고 ${l.warning}` }
    : l.warning ? { tone: 'warn', text: `경고 ${l.warning}`, title: `최근 7일 BMC 기록 경고 ${l.warning}` } : { tone: 'ok', text: '없음', title: null };
  out.warranty = lifeCell(s.warrantyUntil, s.warrantyDays, soonDays, '보증 끝');
  out.eol = lifeCell(s.eolDate, s.eolDays, soonDays, 'EOL');
  return out;
}

/**
 * → { columns:[{ key, label }], rows:[{ deviceId, name, type, corpCode, datacenterCode, model, cluster, vcenterId, vcenter, worst, issues, cells }],
 *     counts:{ servers, bad, warn, byCell:{ key:{ bad, warn, known } } }, soonDays, inlet:{ recommendedMax, allowedMax } }
 * 나쁜 칸이 있는 서버 먼저(가장 나쁜 칸 → 문제·주의 칸 수 → 이름).
 */
export function hardwareMatrix(db, corps, at = Date.now()) {
  const v = serversView(db, corps, at);
  const rows = [];
  for (const dc of v.datacenters) {
    for (const s of dc.servers) {
      const cells = serverCells(s, v.soonDays);
      const tones = Object.values(cells).filter(Boolean).map((x) => x.tone);
      const worst = tones.length ? tones.reduce((m, t) => (RANK[t] > RANK[m] ? t : m), 'stale') : null;
      rows.push({ deviceId: s.id, name: s.name, type: s.type, corpCode: s.corpCode, datacenterCode: dc.code, model: [s.vendor, s.model].filter(Boolean).join(' ') || null,
        cluster: s.role.kind === 'esxi' ? s.role.cluster : null, vcenterId: s.role.kind === 'esxi' ? s.role.vcenterId : null, vcenter: s.role.kind === 'esxi' ? s.role.vcenter : null,
        worst, issues: tones.filter((t) => t === 'bad' || t === 'warn').length, cells });
    }
  }
  rows.sort((a, b) => (RANK[b.worst] ?? -1) - (RANK[a.worst] ?? -1) || b.issues - a.issues || a.name.localeCompare(b.name, 'en', { numeric: true }));
  const byCell = {};
  for (const [k] of HW_CELLS) {
    const xs = rows.map((r) => r.cells[k]).filter(Boolean);
    byCell[k] = { bad: xs.filter((x) => x.tone === 'bad').length, warn: xs.filter((x) => x.tone === 'warn').length, known: xs.length };
  }
  return { columns: HW_CELLS.map(([key, label]) => ({ key, label })), rows, soonDays: v.soonDays, inlet: { recommendedMax: INLET_RECOMMENDED_MAX, allowedMax: INLET_ALLOWED_MAX },
    counts: { servers: rows.length, bad: rows.filter((r) => r.worst === 'bad').length, warn: rows.filter((r) => r.worst === 'warn').length, byCell } };
}
