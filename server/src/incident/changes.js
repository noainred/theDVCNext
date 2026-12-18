// 사건 직전 변경 — '무엇이 바뀐 뒤 장애가 났나'. 사건이 열리기 전 LOOKBACK 부터 열린 뒤 AFTER 까지의
//   · 구성 변경(config_changes — 펌웨어·OS 버전 등 엣지가 관측한 것): 영향 장비 + 같은 데이터센터 장비
//   · 사람의 변경(감사 로그 device.*·check.*·transfer.* — 이름으로 남아 있어 같은 법인·지금 이름으로 맞춘다, 일괄 수정은 id 로)
//   · VM 변경(vm_changes — VM 목록 비교): 범위 안 호스트로 옮겨 오거나 떠난 VM, 그 호스트에서 새로 보이거나 빠진 VM(장비 = 그 호스트, 최대 VM_MAX 줄).
//     시각은 바뀐 것을 안 때(앞 목록 이후 어느 때) — 전원·크기 변경은 그때의 호스트를 몰라 넣지 않는다.
// 를 모은다. 원인 '추정' 의 근거로만 쓰고 단정하지 않는다.
import { CONFIG_FIELDS } from '../inventory/inventory.js';

export const LOOKBACK_MS = 2 * 3600000;
const AFTER_MS = 10 * 60000;
const MAX = 30;
const VM_MAX = 10;
const AUDIT_ACTIONS = ['device.update', 'device.bulk_update', 'device.fix_applied', 'check.create', 'check.update', 'check.delete', 'transfer.accept'];
const AUDIT_KO = { 'device.update': '장비 정보 수정', 'device.bulk_update': '장비 일괄 수정', 'device.fix_applied': '수정 제안 적용', 'check.create': '서비스 점검 추가', 'check.update': '서비스 점검 수정', 'check.delete': '서비스 점검 삭제', 'transfer.accept': '장비 이관' };

/**
 * inc: incidents 행, affected: Set(device_id), ref: 기준 시각(사건의 첫 이벤트 시작 — 보고 끊김은 사건이 열린 시각보다 앞선다)
 * → [{ ts, offsetMs(ts - ref), deviceId, deviceName, affected, source: 'config'|'audit'|'vm', title, detail, user }] 영향 장비 먼저·최신순, 최대 30
 */
export function changesAround(db, inc, affected, ref = inc.opened_at) {
  const from = ref - LOOKBACK_MS;
  const to = ref + AFTER_MS;
  // 범위 장비: 같은 법인 · 같은 데이터센터(사건에 데이터센터가 없으면 영향 장비만)
  const scope = new Map(db.prepare('SELECT id, name FROM devices WHERE corp_id = ? AND (datacenter_id IS ? AND ? IS NOT NULL)').all(inc.corp_id, inc.datacenter_id, inc.datacenter_id).map((d) => [d.id, d.name]));
  for (const id of affected) {
    if (!scope.has(id)) { const d = db.prepare('SELECT name FROM devices WHERE id = ?').get(id); if (d) scope.set(id, d.name); }
  }
  const out = [];
  for (const c of db.prepare('SELECT device_id, ts, field, old_value, new_value FROM config_changes WHERE corp_id = ? AND ts >= ? AND ts <= ?').all(inc.corp_id, from, to)) {
    if (!scope.has(c.device_id)) continue;
    out.push({ ts: c.ts, deviceId: c.device_id, deviceName: scope.get(c.device_id), affected: affected.has(c.device_id), source: 'config',
      title: `${CONFIG_FIELDS[c.field] || c.field} 변경`, detail: `${String(c.old_value ?? '—').slice(0, 80)} → ${String(c.new_value ?? '—').slice(0, 80)}`, user: null });
  }
  const byName = new Map([...scope].map(([id, name]) => [name, id]));
  const rows = db.prepare(`SELECT ts, username, action, target, detail FROM audit_log WHERE ts >= ? AND ts <= ? AND corp_id = ?
    AND action IN (${AUDIT_ACTIONS.map(() => '?').join(',')})`).all(from, to, inc.corp_id, ...AUDIT_ACTIONS);
  for (const a of rows) {
    let ids = [];
    if (a.action === 'device.bulk_update') {
      try { ids = (JSON.parse(a.detail).ids || []).filter((id) => scope.has(id)); } catch { ids = []; }
    } else if (byName.has(a.target)) ids = [byName.get(a.target)];
    for (const id of ids.slice(0, 10)) {
      out.push({ ts: a.ts, deviceId: id, deviceName: scope.get(id), affected: affected.has(id), source: 'audit', title: AUDIT_KO[a.action] || a.action, detail: '', user: a.username || null });
    }
  }
  const vmOut = [];
  for (const c of db.prepare("SELECT name, kind, before, after, at FROM vm_changes WHERE corp_id = ? AND at >= ? AND at <= ? AND kind IN ('host', 'added', 'removed')").all(inc.corp_id, from, to)) {
    const to2 = c.kind !== 'removed' && byName.has(c.after) ? byName.get(c.after) : null;
    const fromId = c.kind !== 'added' && byName.has(c.before) ? byName.get(c.before) : null;
    const id = to2 ?? fromId;
    if (id === null) continue;
    const title = c.kind === 'host' ? (to2 !== null ? 'VM 옮겨 옴' : 'VM 떠남') : c.kind === 'added' ? 'VM 새로 보임' : 'VM 목록에서 빠짐';
    const detail = c.kind === 'host' ? `${c.name}: ${c.before} → ${c.after}` : c.name;
    vmOut.push({ ts: c.at, deviceId: id, deviceName: scope.get(id), affected: affected.has(id), source: 'vm', title, detail: detail.slice(0, 160), user: null });
  }
  vmOut.sort((x, y) => (y.affected - x.affected) || (y.ts - x.ts));
  out.push(...vmOut.slice(0, VM_MAX));
  // 영향 장비 먼저, 그 안에서 최신순
  out.sort((x, y) => (y.affected - x.affected) || (y.ts - x.ts));
  return out.slice(0, MAX).map((c) => ({ ...c, offsetMs: c.ts - ref }));
}
