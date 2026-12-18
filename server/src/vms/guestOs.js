// 게스트 OS 지원 종료 — VM 설정의 게스트 OS 이름(vCenter summary.config.guestFullName)으로 벤더 지원이 끝났는지 판정한다.
//
//   기준: 벤더가 **무상 보안 업데이트**를 끝내는 날. 유상 연장(ESU·ELS·ESM·LTSS 등)은 넣지 않는다 — 연장 계약이 있으면 화면 문구대로 무시하면 된다.
//   날짜 출처(GUEST_OS_ASOF 에 확인):
//     Windows Server — Microsoft Lifecycle 연장 지원 종료일(2012·2012 R2 = 2023-10-10, 2016 = 2027-01-12, 2019 = 2029-01-09, 2022 = 2031-10-14,
//       2025 = 2034-11-14 — Lifecycle 표는 '11/15/2034 6:59:59 AM(태평양)' 처럼 다음 날 아침으로 적지만 패치 화요일 11-14 하루 끝까지).
//     Oracle Linux — Oracle Lifetime Support Policy 의 Premier Support 종료 월 말일(6 = 2021-03, 7 = 2024-12, 8 = 2029-07, 9 = 2032-06, 10 = 2035-06).
//       그 뒤는 유상 Extended Support 라 넣지 않는다. Premier 뒤 공개 errata 가 끊기는지는 문서로 확인하지 못했다(추정 — RHEL 유지 지원과 같은 자리로 본다).
//     Windows 7·8.x·XP·Vista — Microsoft Lifecycle(널리 알려진 종료일). Windows 10 은 에디션(LTSB·LTSC)마다 종료일이 달라 판정하지 않는다.
//     RHEL — 유지 지원(Maintenance Support) 종료 · CentOS — 프로젝트 종료일(Stream 은 판정하지 않음) · SLES — 일반 지원 종료(LTSS 제외)
//     Debian — LTS 종료(무상 커뮤니티) · Ubuntu LTS — 표준 지원 종료(ESM 제외, 월만 공개되어 그 달 말일).
//   판을 적지 않은 이름('Windows Server 2016 or later', 'Ubuntu Linux (64-bit)', 'CentOS 4/5 or later', 'Other Linux')은 판정하지 않는다(null).
//   표에 없는 새 판은 모름(null), 표의 가장 오래된 판보다 오래된 판은 '그 날짜 이전에 끝남'(older).
//   판정은 이 파일 하나 — 점검 항목(vms.js osEol·osEolSoon)·VM 화면·질문이 같은 함수를 쓴다.

const DAY = 86400000;
export const GUEST_OS_ASOF = '2026-12-18';
export const OS_SOON_DAYS = 180;

const FAMILIES = {
  winsrv: { label: (v) => `Windows Server ${v}`, ends: { 2003: '2015-07-14', 2008: '2020-01-14', 2012: '2023-10-10', 2016: '2027-01-12', 2019: '2029-01-09', 2022: '2031-10-14', 2025: '2034-11-14' } },
  win: { label: (v) => `Windows ${v}`, ends: { 7: '2020-01-14', 8: '2023-01-10' } },
  rhel: { label: (v) => `RHEL ${v}`, ends: { 5: '2017-03-31', 6: '2020-11-30', 7: '2024-06-30', 8: '2029-05-31', 9: '2032-05-31', 10: '2035-05-31' } },
  oracle: { label: (v) => `Oracle Linux ${v}`, ends: { 6: '2021-03-31', 7: '2024-12-31', 8: '2029-07-31', 9: '2032-06-30', 10: '2035-06-30' } },
  centos: { label: (v) => `CentOS ${v}`, ends: { 6: '2020-11-30', 7: '2024-06-30', 8: '2021-12-31' } },
  sles: { label: (v) => `SLES ${v}`, ends: { 11: '2019-03-31', 12: '2024-10-31', 15: '2031-07-31' } },
  debian: { label: (v) => `Debian ${v}`, ends: { 8: '2020-06-30', 9: '2022-07-01', 10: '2024-06-30', 11: '2026-08-31', 12: '2028-06-30', 13: '2030-06-30' } },
  ubuntu: { label: (v) => `Ubuntu ${v} LTS`, ends: { '14.04': '2019-04-30', '16.04': '2021-04-30', '18.04': '2023-05-31', '20.04': '2025-05-31', '22.04': '2027-05-31', '24.04': '2029-05-31', '26.04': '2031-05-31' } },
};
// 이름이 아닌 판(XP·Vista)은 따로 — 날짜만 있으면 된다.
const NAMED = { xp: ['Windows XP', '2014-04-08'], vista: ['Windows Vista', '2017-04-11'] };

// 앵커 있는 짧은 패턴만(입력은 정제 때 128자로 잘림). 판 뒤에는 공백·괄호·점·끝만 — '4/5'·'4/5/6' 처럼 판이 여럿이면 맞지 않는다.
const RULES = [
  [/windows server (\d{4})(?= |\(|$)/, 'winsrv'],
  [/windows (2000)(?= )/, 'winsrv'], // 'Microsoft Windows 2000 Server' — 표의 가장 오래된 판(2003)보다 오래됨
  [/windows (7|8)(?:\.x|\.1)?(?= |\(|$)/, 'win'],
  [/red hat enterprise linux (?:server )?(\d{1,2})(?= |\(|\.|$)/, 'rhel'],
  [/oracle linux (?:server )?(\d{1,2})(?= |\(|\.|$)/, 'oracle'],
  [/centos (?:linux )?(\d{1,2})(?= |\(|\.|$)/, 'centos'],
  [/suse linux enterprise (?:server )?(\d{1,2})(?= |\(|$)/, 'sles'],
  [/debian gnu\/linux (\d{1,2})(?= |\(|\.|$)/, 'debian'],
  [/ubuntu (\d{2}\.\d{2})(?= |\(|\.|$)/, 'ubuntu'],
];

const cache = new Map(); // 이름 → 판(시각과 무관) — VM 수천 대가 이름 수십 가지를 나눠 쓴다
const CACHE_MAX = 5000;

/** 이름 → { family, version, product, endDate, older } | null(판정하지 않음). 시각과 무관. */
export function guestOsRelease(name) {
  if (typeof name !== 'string' || !name) return null;
  if (cache.has(name)) return cache.get(name);
  const out = parse(name);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(name, out);
  return out;
}

function parse(name) {
  const s = name.slice(0, 128).toLowerCase().replace(/\s+/g, ' ');
  if (/\bor (?:later|newer)\b/.test(s)) return null; // 'Windows Server 2016 or later' — 판이 여럿
  if (/(?:^| )windows (?:xp|vista)(?= |\(|$)/.test(s)) {
    const [product, endDate] = NAMED[/vista/.test(s) ? 'vista' : 'xp'];
    return { family: 'win', version: null, product, endDate, older: false };
  }
  for (const [re, fam] of RULES) {
    const m = re.exec(s);
    if (!m) continue;
    const f = FAMILIES[fam];
    const version = m[1];
    const end = f.ends[version];
    if (end) return { family: fam, version, product: f.label(version), endDate: end, older: false };
    // 표에 없는 판 — 가장 오래된 판보다 오래됐으면 그 날짜 이전에 끝남, 아니면 모름(새 판일 수 있다).
    const keys = Object.keys(f.ends).map(Number);
    const min = Math.min(...keys);
    if (Number(version) < min) return { family: fam, version, product: f.label(version), endDate: f.ends[keys.find((k) => k === min)], older: true };
    return null;
  }
  return null;
}

/**
 * 이름 + 시각 → { product, endDate, older, state: 'ended'|'soon'|'ok', days } | null(판정하지 않음).
 * 종료일은 그날 하루 끝(UTC)까지 지원으로 본다. days = 종료까지 남은 날(지났으면 음수, older 면 null).
 */
export function guestOsLife(name, at = Date.now()) {
  const r = guestOsRelease(name);
  if (!r) return null;
  const end = Date.parse(`${r.endDate}T23:59:59Z`);
  const state = r.older || at > end ? 'ended' : end - at <= OS_SOON_DAYS * DAY ? 'soon' : 'ok';
  return { product: r.product, endDate: r.endDate, older: r.older, state, days: r.older ? null : Math.ceil((end - at) / DAY) };
}
