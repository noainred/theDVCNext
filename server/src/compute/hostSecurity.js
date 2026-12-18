// ESXi 보안 구성 점검 — 판정 하나(가상화 화면 · 물리 서버 한 대 · 전체 볼 것이 같이 쓴다).
//   기준: VMware vSphere 보안 구성 가이드 중 API 로 읽히는 것만 — SSH·ESXi Shell 은 평소 꺼 둔다 · NTP 서버가 있고 NTP 서비스(ntpd)가 돈다.
//   잠금 모드는 조직마다 쓰는 방식이 달라 점검하지 않고 값만 보인다.
//   값은 엣지 0.13.0 이 30분마다 읽어 구성(device_config)으로 보내고, 바뀌면 구성 변경 기록(config_changes)에 남는다 — 그래서 '언제 켰는지' 를 안다.
//   SSH·Shell 이 켜진 지 SECURE_SETTLE_HOURS 안이면 작업 중으로 보고 참고(info), 넘었거나 언제 켜졌는지 모르면(처음 수집 때부터) 주의(warn).
//   시작 정책이 '부팅 때 시작' 이면 시간과 상관없이 주의 — 재부팅해도 다시 켜진다.
//   NTP 서버 '없음' 은 PTP 로 시간을 맞추는 호스트면 오탐일 수 있다(문구에 적는다). 못 읽은 값(null)은 정상으로도 위반으로도 세지 않는다.
//   0.22.0 고급 설정: 원격 syslog 없음 · MOB 켜짐 · 로그인 실패 계정 잠금 꺼짐(0) = 주의. ESXi Shell 유휴 종료·자동 꺼짐 시간은 값만 보인다
//   (기본값 0 이 흔해 판정하면 모든 호스트가 걸린다 — 셸을 켜 두는 것 자체는 위 SSH·Shell 판정이 잡는다).
import { SEC } from '../inventory/inventory.js';

export const SECURE_SETTLE_HOURS = 24;
export const SECURE_FIELDS = Object.freeze(['sshRunning', 'sshPolicy', 'shellRunning', 'shellPolicy', 'ntpServers', 'ntpdRunning', 'lockdown',
  'syslogHost', 'mobEnabled', 'lockFailures', 'shellIdleTimeout', 'shellTimeout']);
/** 켜진 시각을 보는 필드 — 구성 변경 기록에서 이 필드의 마지막 변경 시각을 읽는다. */
export const SECURE_SINCE_FIELDS = Object.freeze(['sshRunning', 'shellRunning']);
const MIN = 60000;
const HOUR = 3600000;

const ago = (ms) => (ms < HOUR ? `${Math.max(1, Math.floor(ms / MIN))}분 전` : ms < 48 * HOUR ? `${Math.floor(ms / HOUR)}시간 전` : `${Math.floor(ms / (24 * HOUR))}일 전`);

/**
 * 호스트 1대. cfg = 구성 값(SECURE_FIELDS 키), changed = { 필드: 마지막 변경 시각 }.
 * → { known, values, issues:[{ key: ssh|shell|ntp|ntpd, level: warn|info, label, text, since?, boot? }] }
 */
export function hostSecurityOf(cfg, changed = {}, at = Date.now()) {
  const values = Object.fromEntries(SECURE_FIELDS.map((k) => [k, typeof cfg?.[k] === 'string' ? cfg[k] : null]));
  const known = SECURE_FIELDS.some((k) => values[k] !== null);
  const issues = [];
  for (const [key, label] of [['ssh', 'SSH'], ['shell', 'ESXi Shell']]) {
    if (values[`${key}Running`] !== SEC.ON) continue;
    const boot = values[`${key}Policy`] === SEC.BOOT;
    const ts = typeof changed[`${key}Running`] === 'number' ? changed[`${key}Running`] : null;
    const recent = ts !== null && at - ts < SECURE_SETTLE_HOURS * HOUR;
    issues.push({
      key, level: boot || !recent ? 'warn' : 'info', label: `${label} 켜짐`, since: ts, boot,
      text: `${label} 켜짐${boot ? '(부팅 때 시작)' : ''} — ${ts === null ? '처음 수집 때부터' : `${ago(Math.max(0, at - ts))} 켬`}`,
    });
  }
  if (values.ntpServers === SEC.NONE) issues.push({ key: 'ntp', level: 'warn', label: 'NTP 서버 없음', text: 'NTP 서버 없음(PTP 로 맞추면 무시)' });
  else if (values.ntpdRunning === SEC.OFF) issues.push({ key: 'ntpd', level: 'warn', label: 'NTP 멈춤', text: 'NTP 서비스(ntpd) 멈춤' });
  if (values.syslogHost === SEC.NONE) issues.push({ key: 'syslog', level: 'warn', label: '원격 syslog 없음', text: '원격 syslog 없음(Syslog.global.logHost) — 호스트가 멈추면 로그를 잃습니다' });
  if (values.mobEnabled === SEC.ON) issues.push({ key: 'mob', level: 'warn', label: 'MOB 켜짐', text: '관리 개체 브라우저(MOB) 켜짐 — 보안 구성 가이드는 끄기를 권장' });
  if (values.lockFailures === '0') issues.push({ key: 'lock', level: 'warn', label: '계정 잠금 꺼짐', text: '로그인 실패 계정 잠금 꺼짐(Security.AccountLockFailures = 0)' });
  return { known, values, issues };
}

/** 클러스터 안 NTP 서버 설정이 갈림 — 읽은 호스트(서버 있음)끼리 가장 많은 값과 다른 호스트. 한 가지뿐이거나 2대 미만이면 null. */
export function ntpDriftOf(hosts) {
  const known = hosts.filter((h) => typeof h.ntpServers === 'string' && h.ntpServers !== SEC.NONE);
  if (known.length < 2) return null;
  const count = new Map();
  for (const h of known) count.set(h.ntpServers, (count.get(h.ntpServers) || 0) + 1);
  if (count.size < 2) return null;
  const [common, n] = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  const odd = known.filter((h) => h.ntpServers !== common).map((h) => h.name).sort();
  return { kinds: count.size, common, commonCount: n, odd: odd.slice(0, 10), oddCount: odd.length };
}

const HEAD = { ssh: 'SSH 가 켜진 호스트', shell: 'ESXi Shell 이 켜진 호스트', ntp: 'NTP 서버가 없는 호스트', ntpd: 'NTP 서비스가 멈춘 호스트',
  syslog: '원격 syslog 가 없는 호스트', mob: 'MOB 가 켜진 호스트', lock: '로그인 실패 계정 잠금이 꺼진 호스트' };
const TAIL = { ntp: ' — 시간이 어긋나면 HA·인증·로그 시각이 틀어집니다(PTP 로 맞추면 무시)', ntpd: ' — 시간이 어긋날 수 있습니다',
  syslog: ' — 호스트가 멈추면 그 전 로그를 잃습니다', mob: ' — 보안 구성 가이드는 끄기를 권장합니다', lock: ' — 비밀번호 대입을 막지 못합니다' };
const names = (xs) => `${xs.slice(0, 3).join(', ')}${xs.length > 3 ? ' 외' : ''}`;

/**
 * 클러스터 볼 것 줄 — 종류마다 한 줄(호스트 수백 대가 SSH 를 켜 둬도 클러스터당 한 줄). hosts = [{ name, deviceId, sec }].
 * 한 대뿐이면 host·deviceId 를 붙여 화면이 그 서버로 데려간다.
 */
export function securityChecks(cluster, hosts, drift = null) {
  const out = [];
  const by = new Map();
  for (const h of hosts) for (const i of h.sec?.issues || []) {
    if (!by.has(i.key)) by.set(i.key, []);
    by.get(i.key).push({ h, i });
  }
  for (const key of ['ssh', 'shell', 'ntp', 'ntpd', 'syslog', 'mob', 'lock']) {
    const xs = by.get(key);
    if (!xs) continue;
    const warn = xs.some((x) => x.i.level === 'warn');
    const boot = xs.filter((x) => x.i.boot).length;
    const tail = key === 'ssh' || key === 'shell'
      ? (warn ? `${boot ? ` · 부팅 때 시작 ${boot}대` : ''} — 작업이 끝났으면 끄세요` : ` — ${SECURE_SETTLE_HOURS}시간 안에 켬(작업 중으로 보임)`)
      : TAIL[key];
    out.push({
      level: warn ? 'warn' : 'info', kind: 'secure', cluster: cluster.key,
      ...(xs.length === 1 ? { host: xs[0].h.name, deviceId: xs[0].h.deviceId ?? null } : {}),
      text: `${cluster.name}: ${HEAD[key]} ${xs.length}대(${names(xs.map((x) => x.h.name))})${tail}.`,
    });
  }
  if (drift) {
    out.push({ level: 'info', kind: 'secure', cluster: cluster.key, text: `${cluster.name}: NTP 서버 설정이 ${drift.kinds}가지 — ${names(drift.odd)}${drift.oddCount > 3 ? `(${drift.oddCount}대)` : ''} 가 다수(${drift.common}, ${drift.commonCount}대)와 다릅니다.` });
  }
  return out;
}

/** 법인들의 ESXi 호스트(퇴역 제외)마다 판정 — 구성을 읽은 호스트만. [{ row: { device_id, name, corp_id, datacenter_id, dc_code }, s }] */
function judgeHosts(db, corpIds, at, datacenterIds = []) {
  if (!corpIds.length) return [];
  const ids = JSON.stringify(corpIds);
  const changed = new Map();
  for (const r of db.prepare('SELECT device_id, field, MAX(ts) AS ts FROM config_changes WHERE corp_id IN (SELECT value FROM json_each(?)) AND field IN (SELECT value FROM json_each(?)) GROUP BY device_id, field')
    .all(ids, JSON.stringify(SECURE_SINCE_FIELDS))) {
    if (!changed.has(r.device_id)) changed.set(r.device_id, {});
    changed.get(r.device_id)[r.field] = r.ts;
  }
  const out = [];
  for (const r of db.prepare(`SELECT c.device_id, c.data, d.name, d.corp_id, d.datacenter_id, dc.code AS dc_code FROM device_config c JOIN devices d ON d.id = c.device_id
    JOIN datacenters dc ON dc.id = d.datacenter_id WHERE d.type = 'esxi_host' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(ids)) {
    if (datacenterIds.length && !datacenterIds.includes(r.datacenter_id)) continue;
    let cfg = null;
    try { cfg = JSON.parse(r.data); } catch { cfg = null; }
    const s = hostSecurityOf(cfg, changed.get(r.device_id) || {}, at);
    if (s.known) out.push({ row: r, s });
  }
  return out;
}

/**
 * 보안 구성이 걸린 ESXi 호스트 목록(질문 '보안 구성'·'SSH 켜진 호스트'·'NTP 없는 호스트'). key = ssh|shell|ntp(ntp·ntpd 둘 다)|null(전부).
 * 주의 먼저, 이름 순. → { rows:[{ corpId, deviceId, name, dc, level, issues }], total, known(구성을 읽은 호스트) }
 */
export function hostSecurityList(db, corpIds, { key = null, datacenterIds = [], names = [], limit = 200 } = {}, at = Date.now()) {
  const judged = judgeHosts(db, corpIds, at, datacenterIds);
  const want = (i) => !key || i.key === key || (key === 'ntp' && i.key === 'ntpd');
  const all = [];
  for (const { row, s } of judged) {
    if (names.length && !names.some((n) => row.name.toLowerCase().includes(n))) continue;
    const issues = s.issues.filter(want);
    if (!issues.length) continue;
    all.push({ corpId: row.corp_id, deviceId: row.device_id, name: row.name, dc: row.dc_code, level: issues.some((i) => i.level === 'warn') ? 'warn' : 'info',
      issues: issues.map((i) => ({ key: i.key, level: i.level, text: i.text })) });
  }
  all.sort((a, b) => (a.level === b.level ? 0 : a.level === 'warn' ? -1 : 1) || a.name.localeCompare(b.name));
  return { rows: all.slice(0, limit), total: all.length, known: judged.length };
}

/**
 * 법인들의 ESXi 호스트 보안 구성 수(아침 요약·컴퓨팅 요약) — 호스트마다 hostSecurityOf 그대로.
 * → { known(구성을 읽은 호스트), warn(주의 항목이 있는 호스트), info(참고만 있는 호스트), byKey:{ ssh, shell, ntp, ntpd }(그 항목이 걸린 호스트) }
 */
export function securityCounts(db, corpIds, at = Date.now()) {
  const out = { known: 0, warn: 0, info: 0, byKey: { ssh: 0, shell: 0, ntp: 0, ntpd: 0, syslog: 0, mob: 0, lock: 0 } };
  for (const { s } of judgeHosts(db, corpIds, at)) {
    out.known += 1;
    if (s.issues.some((i) => i.level === 'warn')) out.warn += 1;
    else if (s.issues.length) out.info += 1;
    for (const k of new Set(s.issues.map((i) => i.key))) out.byKey[k] += 1;
  }
  return out;
}
