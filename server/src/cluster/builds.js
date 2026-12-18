// 클러스터 ESXi 빌드 섞임 — 같은 클러스터 호스트의 ESXi 버전·빌드(엣지가 보낸 구성 device_config)를 묶어 본다(조회만, 저장 없음).
//
//   같은 클러스터 호스트는 보통 같은 빌드로 맞춘다(vSphere Lifecycle Manager 이미지로 관리하면 클러스터에 이미지 하나).
//   업그레이드를 한 대씩 하는 동안에는 잠깐 섞이는 것이 정상이므로, 마지막 빌드 변경(config_changes esxiBuild)이 BUILD_SETTLE_DAYS 안이면
//   '진행 중으로 보임'(info), 그보다 오래됐거나 변경 기록이 없으면(처음 수집 때부터 섞임) '멈춘 것으로 보임'(warn).
//   빌드를 모르는 호스트(옛 엣지 · 끊긴 호스트)는 판정에서 빼고 따로 센다 — 모르는 것을 같은 빌드로 치지 않는다.
export const BUILD_SETTLE_DAYS = 7;
const DAY = 86400000;
const MAX_NAMES = 10;

/** 빌드 번호 비교 — 둘 다 숫자면 수로, 아니면 숫자 섞인 글 비교. 큰 것이 새것. */
export function cmpBuild(a, b) {
  if (/^\d{1,15}$/.test(a) && /^\d{1,15}$/.test(b)) return Number(a) - Number(b);
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/**
 * hosts = [{ name, version, build, changedAt }] → { mixed, groups: [{ version, build, count, names }] 새것부터, unknown,
 *   (섞였으면) newest, behind(이름 MAX_NAMES), behindCount, lastChangeAt, days, level: 'info'|'warn' }.
 */
export function buildMixOf(hosts, at = Date.now()) {
  const groups = new Map();
  let unknown = 0;
  let lastChangeAt = null;
  for (const h of hosts) {
    if (!h.build) { unknown += 1; continue; }
    const k = `${h.version || ''}|${h.build}`;
    if (!groups.has(k)) groups.set(k, { version: h.version || null, build: h.build, count: 0, names: [] });
    const g = groups.get(k);
    g.count += 1;
    if (g.names.length < MAX_NAMES) g.names.push(h.name);
    if (typeof h.changedAt === 'number' && (lastChangeAt === null || h.changedAt > lastChangeAt)) lastChangeAt = h.changedAt;
  }
  const list = [...groups.values()].sort((a, b) => cmpBuild(b.build, a.build) || b.count - a.count);
  if (list.length < 2) return { mixed: false, groups: list, unknown };
  const behind = list.slice(1);
  const days = lastChangeAt === null ? null : Math.max(0, Math.floor((at - lastChangeAt) / DAY));
  return {
    mixed: true, groups: list, unknown, newest: { version: list[0].version, build: list[0].build },
    behind: behind.flatMap((g) => g.names).slice(0, MAX_NAMES), behindCount: behind.reduce((a, g) => a + g.count, 0),
    lastChangeAt, days, level: days !== null && days < BUILD_SETTLE_DAYS ? 'info' : 'warn',
  };
}

export const buildLabel = (g) => (g.version ? `${g.version} (${g.build})` : g.build);
