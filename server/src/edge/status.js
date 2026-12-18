// 장비 최신 상태 읽기 — 법인 단위로 한 번에 읽어 Map 으로 돌려준다(장비마다 따로 조회하지 않는다).
export function loadStatusMap(db, corpId) {
  const rows = db.prepare('SELECT * FROM device_status WHERE corp_id = ?').all(corpId);
  return new Map(rows.map((s) => [s.device_id, {
    state: s.state, cpu: s.cpu, memory: s.memory, disk: s.disk, detail: s.detail, observedAt: s.observed_at, receivedAt: s.received_at,
    perf: parsePerf(s.perf),
  }]));
}

function parsePerf(t) {
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}
