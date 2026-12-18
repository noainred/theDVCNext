// 구성 변경 추적 — 엣지 보고에 실린 버전·펌웨어·하드웨어 식별 값을 장비별 '마지막 구성' 과 비교해 바뀐 항목을 이력으로 남긴다.
//
//   출처: inventory(vCenter 버전·빌드, ESXi 버전·빌드, 호스트 제조사·모델) · hardware(Redfish BIOS·BMC 펌웨어·모델·시리얼·CPU·메모리)
//         · tls(인증서 지문 — 바뀌면 '인증서 교체').
//   이번 보고에 없는 값(null)은 '모름' 이다 — 바뀐 것으로도, 지워진 것으로도 보지 않고 이전 값을 그대로 둔다.
//   처음 보는 항목은 기준값으로만 적고 변경으로 세지 않는다.
import { numOrNull } from '../numOrNull.js';
import { now } from '../db.js';

const DAY = 86400000;

export const CONFIG_FIELDS = Object.freeze({
  vcVersion: 'vCenter 버전', vcBuild: 'vCenter 빌드', storageVersion: '스토리지 OS 버전', netVersion: '네트워크 OS 버전', esxiVersion: 'ESXi 버전', esxiBuild: 'ESXi 빌드',
  bios: 'BIOS', bmcFirmware: 'BMC 펌웨어', vendor: '제조사', model: '모델', serial: '시리얼',
  cpuCount: 'CPU 수', memoryGiB: '메모리(GiB)', certFingerprint: '인증서(지문)',
});
export const CHANGE_RETENTION_MS = 365 * 24 * 3600 * 1000;

const str = (v, n = 64) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/** 엣지 inventory 정제 — 아는 필드만, 문자열만. 모두 비면 null. */
export function sanitizeInventory(i) {
  if (!i || typeof i !== 'object' || Array.isArray(i)) return null;
  const out = {
    vcVersion: str(i.vcVersion, 32), vcBuild: str(i.vcBuild, 32), esxiVersion: str(i.esxiVersion, 32), esxiBuild: str(i.esxiBuild, 32),
    hwVendor: str(i.hwVendor), hwModel: str(i.hwModel), storageVersion: str(i.storageVersion, 32), netVersion: str(i.netVersion, 32),
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

/** 정제된 보고 1건 → 추적 값(null = 이번 보고에서 모름). */
export function trackedFrom(rep) {
  const inv = rep.inventory || {};
  const hw = rep.hardware || {};
  const n = (v) => { const x = numOrNull(v); return x === null ? null : String(x); };
  return {
    vcVersion: inv.vcVersion ?? null, vcBuild: inv.vcBuild ?? null, esxiVersion: inv.esxiVersion ?? null, esxiBuild: inv.esxiBuild ?? null, storageVersion: inv.storageVersion ?? null, netVersion: inv.netVersion ?? null,
    bios: hw.bios || null, bmcFirmware: hw.bmcFirmware || null,
    vendor: hw.manufacturer || inv.hwVendor || null, model: hw.model || inv.hwModel || null, serial: hw.serial || null,
    cpuCount: n(hw.cpuCount), memoryGiB: n(hw.memoryGiB),
    certFingerprint: rep.tls && !rep.tls.error && rep.tls.fingerprint ? rep.tls.fingerprint : null,
  };
}

/** 순수 함수 — 이전 구성 + 새 값 → { next, changes:[{field, old, new}] } */
export function diffConfig(prev, cur) {
  const next = { ...(prev || {}) };
  const changes = [];
  for (const k of Object.keys(CONFIG_FIELDS)) {
    const v = cur[k];
    if (v === null || v === undefined) continue;
    if (next[k] === undefined || next[k] === null) { next[k] = v; continue; }
    if (next[k] !== v) { changes.push({ field: k, old: next[k], new: v }); next[k] = v; }
  }
  return { next, changes };
}

/** 보고 트랜잭션 안에서 쓰는 기록기 — 법인 장비의 마지막 구성을 한 번에 읽어 둔다. */
export function configWriter(db, corpId) {
  const rows = db.prepare('SELECT device_id, data, updated_at FROM device_config WHERE corp_id = ?').all(corpId);
  const lastAt = new Map(rows.map((r) => [r.device_id, r.updated_at]));
  const prev = new Map(rows.map((r) => {
    try { return [r.device_id, JSON.parse(r.data)]; } catch { return [r.device_id, {}]; }
  }));
  const up = db.prepare(
    `INSERT INTO device_config (device_id, corp_id, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  );
  const ins = db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)');
  let changed = 0;
  const write = (deviceId, rep, at) => {
    if (at < (lastAt.get(deviceId) ?? -Infinity)) return; // 늦게 온 옛 보고로 되돌리지 않는다
    const cur = trackedFrom(rep);
    if (Object.values(cur).every((v) => v === null)) return;
    const before = prev.get(deviceId);
    const { next, changes } = diffConfig(before, cur);
    if (before && !changes.length && Object.keys(next).length === Object.keys(before).length) return; // 그대로면 쓰지 않는다
    up.run(deviceId, corpId, JSON.stringify(next), at);
    prev.set(deviceId, next);
    lastAt.set(deviceId, at);
    for (const c of changes) { ins.run(corpId, deviceId, at, c.field, c.old, c.new); changed += 1; }
  };
  write.count = () => changed;
  return write;
}

export function pruneConfigChanges(db, at = Date.now()) {
  return db.prepare('DELETE FROM config_changes WHERE id IN (SELECT id FROM config_changes WHERE ts < ? LIMIT 5000)').run(at - CHANGE_RETENTION_MS).changes;
}

/** 법인(또는 장비) 구성 변경 이력 — 최신순. */
export function changesFor(db, corpId, { days = 30, deviceId = null, limit = 500, at = now() } = {}) {
  const args = [corpId, at - days * DAY];
  let extra = '';
  if (deviceId) { extra = ' AND c.device_id = ?'; args.push(deviceId); }
  args.push(limit);
  return db.prepare(
    `SELECT c.id, c.ts, c.field, c.old_value, c.new_value, c.device_id, d.name, d.type
       FROM config_changes c JOIN devices d ON d.id = c.device_id
      WHERE c.corp_id = ? AND c.ts >= ?${extra} ORDER BY c.ts DESC, c.id DESC LIMIT ?`,
  ).all(...args).map((r) => ({
    id: r.id, ts: r.ts, field: r.field, fieldLabel: CONFIG_FIELDS[r.field] || r.field, old: r.old_value, new: r.new_value,
    deviceId: r.device_id, deviceName: r.name, deviceType: r.type,
  }));
}

