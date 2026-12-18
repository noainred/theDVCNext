// VM 변경 기록 — 엣지가 vCenter 단위로 보내는 VM 목록(applyVms)을 앞 목록과 비교해 바뀐 것을 남긴다(Datadog 'change tracking' 처럼 '무엇이 바뀌었나').
//
//   종류: added(새로 보임 — 만들었거나 다른 vCenter 에서 옮겨 옴) · removed(목록에서 빠짐 — 지웠거나 옮겼거나 인벤토리에서 뺌) · power(전원) ·
//         host(놓인 호스트 — vMotion·DRS·HA 재시작) · cpu · mem · name(이름) · storage(쓰는 데이터스토어 — Storage vMotion·디스크 추가)
//         · network(붙은 포트그룹 — 엣지 0.17.0+, 이름 JSON 배열) · limit(자원 제한 — 엣지 0.24.0+, '메모리MB/CPUMHz' 글, -1 = 없음).
//   시각: at = 바뀐 것을 안 때(그 목록을 받은 때), since = 앞 목록을 받은 때 — 실제로 바뀐 때는 그 사이 어딘가(엣지는 바뀔 때·1시간마다 보낸다).
//   못 읽은 값(null)은 바뀐 것으로 보지 않는다. vCenter 의 첫 목록은 기준이라 '새로 보임' 을 남기지 않는다.
//   목록이 상한(MAX_VMS)에 닿아 잘렸으면 '빠짐' 을 남기지 않는다(잘린 것이 지워진 것으로 보이지 않게). 한 번에 MAX_PER_SYNC 줄까지, 넘으면 한 줄로 요약(kind many).
//   판정은 diffVms 하나(순수 함수). 쓰기는 applyVms 의 트랜잭션 안. 90일 보관.
const DAY = 86400000;
export const KEEP_DAYS = 90;
export const MAX_PER_SYNC = 500;
export const KINDS = Object.freeze({
  added: '새로 보임', removed: '목록에서 빠짐', power: '전원', host: '호스트 이동', cpu: 'vCPU', mem: '메모리', name: '이름', storage: '데이터스토어', network: '네트워크', limit: '자원 제한', many: '한꺼번에 많이 바뀜',
});

const limitKey = (mem, cpu) => (mem === null || mem === undefined || cpu === null || cpu === undefined ? null : `${mem}/${cpu}`);
const dsSet = (s) => (s === null || s === undefined ? null : s.split(' ').filter(Boolean).sort().join(' '));

/**
 * prev: Map(vm_key → { name, power, host_name, cpu, mem_mb, ds_keys, nets }) · items: sanitizeVms 결과 · opts { first, truncated }
 * → [{ key, name, kind, before, after }] (값은 문자열 또는 null)
 */
export function diffVms(prev, items, { first = false, truncated = false } = {}) {
  const out = [];
  if (first) return out;
  const seen = new Set();
  for (const v of items) {
    seen.add(v.key);
    const p = prev.get(v.key);
    if (!p) { out.push({ key: v.key, name: v.name, kind: 'added', before: null, after: v.host }); continue; }
    const push = (kind, a, b) => out.push({ key: v.key, name: v.name, kind, before: a === null ? null : String(a), after: b === null ? null : String(b) });
    if (p.name !== v.name) push('name', p.name, v.name);
    if (p.power !== null && v.power !== null && p.power !== v.power) push('power', p.power, v.power);
    if (p.host_name !== null && v.host !== null && p.host_name !== v.host) push('host', p.host_name, v.host);
    if (p.cpu !== null && v.cpu !== null && p.cpu !== v.cpu) push('cpu', p.cpu, v.cpu);
    if (p.mem_mb !== null && v.memMb !== null && p.mem_mb !== v.memMb) push('mem', p.mem_mb, v.memMb);
    const a = dsSet(p.ds_keys); const b = dsSet(v.dsKeys);
    if (a !== null && b !== null && a !== b) push('storage', a, b);
    // 네트워크 — 둘 다 알 때만(nets 는 정렬된 JSON 배열 글이라 글 비교로 충분)
    if (p.nets !== null && p.nets !== undefined && v.nets !== null && v.nets !== undefined && p.nets !== v.nets) push('network', p.nets, v.nets);
    // 자원 제한 — 둘 다 알 때만(옛 엣지 → 0.24.0 처음 받은 값은 바뀐 것이 아니다)
    const la = limitKey(p.mem_limit_mb, p.cpu_limit_mhz); const lb = limitKey(v.memLimitMb, v.cpuLimitMhz);
    if (la !== null && lb !== null && la !== lb) push('limit', la, lb);
  }
  if (!truncated) for (const [key, p] of prev) if (!seen.has(key)) out.push({ key, name: p.name, kind: 'removed', before: p.host_name, after: null });
  return out;
}

/** 부르는 쪽 트랜잭션 안에서. 넘치면 앞 MAX_PER_SYNC−1 줄 + 요약 한 줄. 반환 = 적은 줄 수. */
export function recordVmChanges(db, corpId, vcenterId, changes, at, since) {
  if (!changes.length) return 0;
  const ins = db.prepare('INSERT INTO vm_changes (corp_id, vcenter_id, vm_key, name, kind, before, after, at, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const list = changes.length > MAX_PER_SYNC ? changes.slice(0, MAX_PER_SYNC - 1) : changes;
  for (const c of list) ins.run(corpId, vcenterId, c.key, c.name, c.kind, c.before, c.after, at, since ?? null);
  if (changes.length > MAX_PER_SYNC) {
    const rest = changes.length - list.length;
    ins.run(corpId, vcenterId, '', `그 밖 ${rest}건`, 'many', null, String(rest), at, since ?? null);
    return list.length + 1;
  }
  return list.length;
}

export function pruneVmChanges(db, at = Date.now()) {
  return db.prepare('DELETE FROM vm_changes WHERE at < ?').run(at - KEEP_DAYS * DAY).changes;
}

/** 줄 → 응답 모양(데이터스토어 키는 이름으로, 없으면 키 그대로). */
const nets = (s) => { try { const a = JSON.parse(s); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; } };

export function changeOut(r, dsName = null) {
  const ds = (s) => (s ? s.split(' ').map((k) => dsName?.get(`${r.vcenter_id}|${k}`) || k) : []);
  return {
    id: r.id, corpId: r.corp_id, vcenterId: r.vcenter_id, key: r.vm_key, name: r.name, kind: r.kind,
    before: r.kind === 'storage' ? ds(r.before) : r.kind === 'network' ? nets(r.before) : r.before,
    after: r.kind === 'storage' ? ds(r.after) : r.kind === 'network' ? nets(r.after) : r.after,
    at: r.at, since: r.since,
  };
}

/** 데이터스토어 이름표(storage 종류가 있을 때만 읽는다) */
export function dsNamesFor(db, rows) {
  const vcs = [...new Set(rows.filter((r) => r.kind === 'storage').map((r) => r.vcenter_id))];
  if (!vcs.length) return null;
  return new Map(db.prepare('SELECT vcenter_id, ds_key, name FROM datastores WHERE vcenter_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(vcs))
    .map((d) => [`${d.vcenter_id}|${d.ds_key}`, d.name]));
}

/** VM 하나의 기록(최근 먼저) */
export function vmChanges(db, vcenterId, key, at = Date.now(), { days = KEEP_DAYS, limit = 50 } = {}) {
  const rows = db.prepare('SELECT * FROM vm_changes WHERE vcenter_id = ? AND vm_key = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT ?').all(vcenterId, key, at - days * DAY, limit + 1);
  const names = dsNamesFor(db, rows);
  return { rows: rows.slice(0, limit).map((r) => changeOut(r, names)), more: rows.length > limit };
}

/**
 * 범위 안 기록 — corpIds(볼 수 있는 법인) · 선택: vcenterId · datacenterIds(vCenter 장비의 데이터센터) · kind · q(이름 조각) ·
 * days(1·7·30·90) 또는 since·until(ms, 질문 칸의 '어제' 등). 최근 먼저 limit 줄과 종류별 수(같은 조건, kind 는 빼고).
 */
export function listVmChanges(db, corpIds, { days = 7, since = null, until = null, kind = null, q = null, vcenterId = null, datacenterIds = null, limit = 200 } = {}, at = Date.now()) {
  const where = ['corp_id IN (SELECT value FROM json_each(?))', 'at >= ?'];
  const args = [JSON.stringify(corpIds), since ?? at - days * DAY];
  if (until) { where.push('at < ?'); args.push(until); }
  if (vcenterId) { where.push('vcenter_id = ?'); args.push(vcenterId); }
  if (datacenterIds?.length) { where.push('vcenter_id IN (SELECT id FROM devices WHERE datacenter_id IN (SELECT value FROM json_each(?)))'); args.push(JSON.stringify(datacenterIds)); }
  if (q) { where.push("name LIKE ? ESCAPE '\\'"); args.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  const counts = Object.fromEntries(db.prepare(`SELECT kind, COUNT(*) AS n FROM vm_changes WHERE ${where.join(' AND ')} GROUP BY kind`).all(...args).map((r) => [r.kind, r.n]));
  if (kind) { where.push('kind = ?'); args.push(kind); }
  const rows = db.prepare(`SELECT * FROM vm_changes WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC LIMIT ?`).all(...args, limit + 1);
  const names = dsNamesFor(db, rows);
  return { rows: rows.slice(0, limit).map((r) => changeOut(r, names)), more: rows.length > limit, counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
}

/**
 * 서비스 하나의 VM 변경(최근 days 일) — 법인의 기록에서 소속 규칙(match = services.js vmServiceMatcher)으로 거른다.
 * 지금 규칙으로 판정하므로 '빠짐' 처럼 지금 목록에 없는 VM 도 이름·직접 지정으로 맞춘다. 법인 기록은 최근 SCAN 줄까지만 본다(capped).
 */
const SCAN = 5000;
export function serviceChanges(db, row, match, at = Date.now(), { days = 7, limit = 30 } = {}) {
  const rows = db.prepare("SELECT * FROM vm_changes WHERE corp_id = ? AND at >= ? AND kind != 'many' ORDER BY at DESC, id DESC LIMIT ?").all(row.corp_id, at - days * DAY, SCAN);
  const mine = rows.filter((r) => match(r).sid === row.id);
  const counts = {};
  for (const r of mine) counts[r.kind] = (counts[r.kind] || 0) + 1;
  const shown = mine.slice(0, limit);
  const names = dsNamesFor(db, shown);
  return { days, rows: shown.map((r) => changeOut(r, names)), total: mine.length, counts, capped: rows.length >= SCAN };
}
