// 구성 변경 추적 — 엣지 보고에 실린 버전·펌웨어·하드웨어 식별 값을 장비별 '마지막 구성' 과 비교해 바뀐 항목을 이력으로 남긴다.
//
//   출처: inventory(vCenter 버전·빌드, ESXi 버전·빌드, 호스트 제조사·모델) · hardware(Redfish BIOS·BMC 펌웨어·모델·시리얼·CPU·메모리)
//         · tls(인증서 지문 — 바뀌면 '인증서 교체').
//   이번 보고에 없는 값(null)은 '모름' 이다 — 바뀐 것으로도, 지워진 것으로도 보지 않고 이전 값을 그대로 둔다.
//   처음 보는 항목은 기준값으로만 적고 변경으로 세지 않는다.
import { numOrNull } from '../numOrNull.js';
import { now } from '../db.js';
import { nicLinksText } from '../hostnet/nics.js';
import { storPathsText } from '../hoststor/paths.js';

const DAY = 86400000;

export const CONFIG_FIELDS = Object.freeze({
  vcVersion: 'vCenter 버전', vcBuild: 'vCenter 빌드', storageVersion: '스토리지 OS 버전', netVersion: '네트워크 OS 버전', esxiVersion: 'ESXi 버전', esxiBuild: 'ESXi 빌드',
  bios: 'BIOS', bmcFirmware: 'BMC 펌웨어', vendor: '제조사', model: '모델', serial: '시리얼',
  cpuCount: 'CPU 수', memoryGiB: '메모리(GiB)', certFingerprint: '인증서(지문)',
  rebootRequired: '재부팅 필요', bootTime: '부팅 시각',
  sshRunning: 'SSH', sshPolicy: 'SSH 시작 정책', shellRunning: 'ESXi Shell', shellPolicy: 'ESXi Shell 시작 정책', ntpServers: 'NTP 서버', ntpdRunning: 'NTP 서비스', lockdown: '잠금 모드',
  syslogHost: '원격 syslog', mobEnabled: 'MOB(관리 개체 브라우저)', lockFailures: '계정 잠금(로그인 실패 횟수)', shellIdleTimeout: 'ESXi Shell 유휴 종료', shellTimeout: 'ESXi Shell 자동 꺼짐',
  nicLinks: '업링크 링크', storPaths: '스토리지 경로',
});

// ESXi 보안 구성(엣지 0.13.0) — 저장값은 화면·변경 기록에 그대로 보이는 말로 바꿔 둔다(판정은 compute/hostSecurity.js 가 이 상수로 비교).
export const SEC = Object.freeze({ ON: '켜짐', OFF: '꺼짐', NONE: '없음', BOOT: '부팅 때 시작', NEEDED: '필요' });
const POLICY_KO = { on: SEC.BOOT, off: '수동', automatic: '방화벽 포트 따라' };
const LOCKDOWN_KO = { lockdownDisabled: '꺼짐', lockdownNormal: '일반', lockdownStrict: '엄격' };
const NTP_RE = /^[A-Za-z0-9._:%-]{1,128}$/;
const pick = (map, v) => (typeof v === 'string' && Object.hasOwn(map, v) ? map[v] : null); // 'constructor' 같은 이름이 원형 값을 꺼내지 않게
const onOff = (v) => (v === true ? SEC.ON : v === false ? SEC.OFF : null);
/** NTP 서버 목록 — 이름·주소 모양만, 중복 없이 정렬(순서만 바뀐 것은 변경이 아니다), 8개. 빈 목록 = '없음', 모양이 다 틀리면 모름(null). */
function ntpList(v) {
  if (!Array.isArray(v)) return null;
  const xs = [...new Set(v.slice(0, 16).filter((x) => typeof x === 'string').map((x) => x.trim()).filter((x) => NTP_RE.test(x)))].sort().slice(0, 8);
  if (!xs.length) return v.length ? null : SEC.NONE;
  return xs.join(', ');
}
// 원격 syslog 대상(엣지 0.22.0, Syslog.global.logHost) — 쉼표로 여럿. 'udp://10.0.0.5:514'·'ssl://log.example:1514'·'10.0.0.5' 모양만, 4개, 순서 그대로.
//   빈 문자열 = '없음'(설정 안 함), 모양이 다 틀리면 모름(null). 사용자·비밀번호가 끼는 모양(@)은 받지 않는다.
const SYSLOG_RE = /^(?:(?:udp|tcp|ssl):\/\/)?[A-Za-z0-9._%\[\]:-]{1,200}$/;
function syslogList(v) {
  if (typeof v !== 'string' || v.length > 1024) return null;
  const parts = v.split(',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return SEC.NONE;
  const xs = parts.slice(0, 8).filter((x) => SYSLOG_RE.test(x)).slice(0, 4);
  return xs.length ? xs.join(', ') : null;
}
/** 0 이상 정수만(초·횟수) → 문자열(구성 비교용). 상한 밖·소수·문자열은 모름 */
const intText = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? String(v) : null);
export const CHANGE_RETENTION_MS = 365 * 24 * 3600 * 1000;

const str = (v, n = 64) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

const Y2000 = Date.UTC(2000, 0, 1);
/** 부팅 시각(엣지 0.14.0, vSphere runtime.bootTime) — 분 단위 UTC 'YYYY-MM-DDTHH:MMZ'. 받은 시각보다 5분 넘게 미래거나 2000년 전이면 모름(지어내지 않는다). */
function bootTimeOf(v, receivedAt) {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t) || t < Y2000 || t > receivedAt + 300000) return null;
  return `${new Date(t).toISOString().slice(0, 16)}Z`;
}

/** 엣지 inventory 정제 — 아는 필드만, 문자열만. 모두 비면 null. */
export function sanitizeInventory(i, receivedAt = Date.now()) {
  if (!i || typeof i !== 'object' || Array.isArray(i)) return null;
  const out = {
    vcVersion: str(i.vcVersion, 32), vcBuild: str(i.vcBuild, 32), esxiVersion: str(i.esxiVersion, 32), esxiBuild: str(i.esxiBuild, 32),
    hwVendor: str(i.hwVendor), hwModel: str(i.hwModel), storageVersion: str(i.storageVersion, 32), netVersion: str(i.netVersion, 32),
    sshRunning: onOff(i.sshRunning), sshPolicy: pick(POLICY_KO, i.sshPolicy), shellRunning: onOff(i.shellRunning), shellPolicy: pick(POLICY_KO, i.shellPolicy),
    ntpServers: ntpList(i.ntpServers), ntpdRunning: onOff(i.ntpdRunning), lockdown: pick(LOCKDOWN_KO, i.lockdown),
    rebootRequired: i.rebootRequired === true ? SEC.NEEDED : i.rebootRequired === false ? SEC.NONE : null, bootTime: bootTimeOf(i.bootTime, receivedAt),
    syslogHost: syslogList(i.syslogHost), mobEnabled: onOff(i.mobEnabled), lockFailures: intText(i.lockFailures, 1000),
    shellIdleTimeout: intText(i.shellIdleTimeout, 86400 * 7), shellTimeout: intText(i.shellTimeout, 86400 * 7),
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
    sshRunning: inv.sshRunning ?? null, sshPolicy: inv.sshPolicy ?? null, shellRunning: inv.shellRunning ?? null, shellPolicy: inv.shellPolicy ?? null,
    ntpServers: inv.ntpServers ?? null, ntpdRunning: inv.ntpdRunning ?? null, lockdown: inv.lockdown ?? null,
    rebootRequired: inv.rebootRequired ?? null, bootTime: inv.bootTime ?? null,
    syslogHost: inv.syslogHost ?? null, mobEnabled: inv.mobEnabled ?? null, lockFailures: inv.lockFailures ?? null, shellIdleTimeout: inv.shellIdleTimeout ?? null, shellTimeout: inv.shellTimeout ?? null,
    // 업링크 NIC 링크(엣지 0.16.0, hostnet/nics.js) — 끊기거나 속도가 바뀌면 변경 기록에 남는다
    nicLinks: rep.nics ? nicLinksText(rep.nics) : null,
    // 스토리지 경로(엣지 0.20.0, hoststor/paths.js) — 경로가 끊기거나 LUN 수가 바뀌면 변경 기록에 남는다
    storPaths: rep.paths ? storPathsText(rep.paths) : null,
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

