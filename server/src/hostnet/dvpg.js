// 분산 포트그룹(엣지 0.23.0+, DistributedVirtualPortgroup) — vCenter 장비마다 마지막으로 읽은 목록 한 줄(vcenter_dvpg).
//   VLAN(태그 하나 · 트렁크 범위 · PVLAN)과 보안 정책(무차별 모드 · MAC 주소 변경 · 위조 전송 — 허용/거부)을
//   가상화 화면 네트워크 칸·네트워크 패널·VM 화면에 붙인다. 표준 포트그룹 VLAN 은 호스트 NIC 수집(hostnet/nics.js portgroups)에서 온다.
//
//   엣지는 30분마다 읽고 매 보고에 같은 목록을 싣는다 — 중앙은 읽은 시각(readAt)이 더 새로울 때만 쓴다(같은 목록을 매분 다시 쓰지 않게).
//   readAt 이 DVPG_STALE_MIN 넘게 지났으면 쓰지 않는다(화면·판정 모두 '모름').
//   보안 정책: vSphere 보안 구성 가이드는 분산 포트그룹의 세 정책을 모두 '거부(Reject)' 로 권한다. 허용인 포트그룹은 '볼 것' —
//   켜진 VM 이 붙어 있으면 주의, 없으면 참고. 중첩 ESXi·네트워크 장비 VM 처럼 일부러 허용한 경우가 있어 이벤트·알림은 만들지 않는다.
const MIN = 60000;
export const DVPG_STALE_MIN = 120;
export const MAX_DVPG = 2000;
export const MAX_DVPG_LINES = 5; // vCenter 하나에서 볼 것으로 내보내는 보안 정책 줄 수(넘으면 한 줄로 요약)
const MAX_RANGES = 16;
const MIN_TIME = Date.UTC(2015, 0, 1);
const NAME_RE = /^[^\u0000-\u001f\u007f]{1,80}$/; // VM 목록 nets 와 같은 규칙(vms.js NET_RE) — 이름으로 맞춘다
export const SEC_KEYS = ['promiscuous', 'forged', 'macChanges'];
export const SEC_TEXT = { promiscuous: '무차별 모드', forged: '위조 전송', macChanges: 'MAC 주소 변경' };

const vlanN = (v) => (Number.isInteger(v) && v >= 0 && v <= 4095 ? v : null);
const bool = (v) => (typeof v === 'boolean' ? v : null);
const obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** VLAN 정제 — { type: vlan|pvlan, id } | { type: trunk, ranges:[[a,b]] } | null */
export function sanitizeVlan(v) {
  if (!obj(v)) return null;
  if (v.type === 'vlan' || v.type === 'pvlan') { const id = vlanN(v.id); return id === null ? null : { type: v.type, id }; }
  if (v.type === 'trunk' && Array.isArray(v.ranges)) {
    const ranges = v.ranges.filter((r) => Array.isArray(r) && r.length === 2 && vlanN(r[0]) !== null && vlanN(r[1]) !== null && r[0] <= r[1]).slice(0, MAX_RANGES).map((r) => [r[0], r[1]]);
    return ranges.length ? { type: 'trunk', ranges } : null;
  }
  return null;
}

/** 엣지 보고 정제 — 객체만·아는 필드만·이름 중복 제거·상한. 형식이 다르면 null(기록을 건드리지 않음). */
export function sanitizeDvPortgroups(x, receivedAt = Date.now()) {
  if (!obj(x) || !Array.isArray(x.list)) return null;
  const readAt = typeof x.readAt === 'number' && Number.isFinite(x.readAt) && x.readAt >= MIN_TIME ? Math.min(Math.round(x.readAt), receivedAt) : receivedAt;
  const seen = new Set();
  const list = [];
  for (const p of x.list) {
    if (list.length >= MAX_DVPG) break;
    if (!obj(p) || typeof p.name !== 'string') continue;
    const name = p.name.trim();
    if (!NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const dvs = typeof p.dvs === 'string' && NAME_RE.test(p.dvs.trim()) ? p.dvs.trim() : null;
    const s = obj(p.sec) ? { promiscuous: bool(p.sec.promiscuous), macChanges: bool(p.sec.macChanges), forged: bool(p.sec.forged) } : null;
    list.push({ name, dvs, vlan: sanitizeVlan(p.vlan), sec: s && Object.values(s).some((v) => v !== null) ? s : null });
  }
  return { readAt, list };
}

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서. 더 새로 읽은 목록일 때만 쓴다. */
export function dvpgWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO vcenter_dvpg (device_id, corp_id, data, read_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET corp_id = excluded.corp_id, data = excluded.data, read_at = excluded.read_at
    WHERE excluded.read_at > vcenter_dvpg.read_at`);
  return (deviceId, x) => up.run(deviceId, corpId, JSON.stringify(x.list), x.readAt);
}

/** vCenter 장비 하나의 분산 포트그룹 → Map(이름 → { name, dvs, vlan, sec }) · 못 받았거나 오래됐으면 null(모름). */
export function dvpgMap(db, deviceId, at = Date.now()) {
  const r = db.prepare('SELECT data, read_at FROM vcenter_dvpg WHERE device_id = ?').get(deviceId);
  if (!r || at - r.read_at > DVPG_STALE_MIN * MIN) return null;
  let list = null;
  try { list = JSON.parse(r.data); } catch { return null; }
  return Array.isArray(list) ? new Map(list.map((p) => [p.name, p])) : null;
}

/** VLAN → 화면 글 — 'VLAN 20' · '태그 없음' · '트렁크 0-4094' · 'PVLAN 101'. 모르면 null. */
export function vlanText(v) {
  if (!v) return null;
  if (v.type === 'vlan') return v.id === 0 ? '태그 없음' : `VLAN ${v.id}`;
  if (v.type === 'pvlan') return `PVLAN ${v.id}`;
  if (v.type === 'trunk') {
    const shown = v.ranges.slice(0, 4).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(',');
    return `트렁크 ${shown}${v.ranges.length > 4 ? ` 외 ${v.ranges.length - 4}` : ''}`;
  }
  return null;
}

/** 허용된 보안 정책 키 — 무차별 모드·위조 전송·MAC 주소 변경 순 */
export const secOpen = (sec) => (sec ? SEC_KEYS.filter((k) => sec[k] === true) : []);

/** 네트워크 칸 한 줄에 붙일 분산 포트그룹 정보 — 아니면 null */
export function dvpgInfo(p) {
  if (!p) return null;
  return { dvs: p.dvs ?? null, vlanText: vlanText(p.vlan), vlan: p.vlan ?? null, secOpen: secOpen(p.sec).map((k) => SEC_TEXT[k]), secKnown: !!p.sec };
}

/**
 * '이 vCenter 에서 볼 것' 줄(kind 'dvpgsec') — 보안 정책을 허용한 분산 포트그룹. usage: Map(이름 → 켜진 VM 수).
 * 켜진 VM 이 붙은 것은 주의(최대 MAX_DVPG_LINES 줄, 넘으면 요약 한 줄), 붙은 VM 이 없는 것은 참고 한 줄로 묶는다.
 */
export function dvpgChecks(map, usage = new Map()) {
  if (!map) return [];
  const open = [...map.values()].map((p) => ({ p, keys: secOpen(p.sec), on: usage.get(p.name) || 0 })).filter((x) => x.keys.length)
    .sort((a, b) => b.on - a.on || (a.p.name < b.p.name ? -1 : a.p.name > b.p.name ? 1 : 0));
  const used = open.filter((x) => x.on > 0);
  const idle = open.filter((x) => !x.on);
  const out = used.slice(0, MAX_DVPG_LINES).map((x) => ({ level: 'warn', kind: 'dvpgsec', net: x.p.name,
    text: `분산 포트그룹 ${x.p.name}${x.p.dvs ? `(${x.p.dvs})` : ''}: ${x.keys.map((k) => SEC_TEXT[k]).join('·')} 허용 — 켜진 VM ${x.on}대가 붙어 있습니다. 일부러 허용한 것(중첩 ESXi·네트워크 장비)이 아니면 거부로 바꾸세요(보안 구성 가이드 권장).` }));
  if (used.length > MAX_DVPG_LINES) {
    const rest = used.slice(MAX_DVPG_LINES);
    out.push({ level: 'warn', kind: 'dvpgsec', text: `보안 정책을 허용한 분산 포트그룹이 ${rest.length}곳 더 있습니다(${rest.slice(0, 3).map((x) => x.p.name).join(', ')}${rest.length > 3 ? ' 외' : ''}).` });
  }
  if (idle.length) out.push({ level: 'info', kind: 'dvpgsec', ...(idle.length === 1 ? { net: idle[0].p.name } : {}), text: `VM 이 붙지 않은 분산 포트그룹 ${idle.length}곳이 보안 정책(무차별 모드·위조 전송·MAC 주소 변경)을 허용합니다(${idle.slice(0, 3).map((x) => x.p.name).join(', ')}${idle.length > 3 ? ' 외' : ''}).` });
  return out;
}
