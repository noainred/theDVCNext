// 엣지 수집 설정 초안 — 등록한 장비 목록으로 엣지의 *_FILE JSON 을 만든다. 순수 함수(서버 시험이 직접 부른다).
//   비밀번호·커뮤니티는 절대 넣지 않는다 — passwordEnv·communityEnv(환경 변수 이름)만. 주소는 관리 주소로 채운다(서버의 관리 주소가 BMC 가 아닐 수 있으니 사람이 고친다).
//   장비 종류·제조사로 수집 방식을 고르고, 고를 수 없는 장비는 SNMP(표준 MIB)로 둔다. 사람이 고쳐 쓰는 초안이다.

export const FILES = {
  VCENTERS_FILE: { path: '/etc/dvc/vcenters.json', title: 'vCenter (vSphere API)' },
  REDFISH_FILE: { path: '/etc/dvc/redfish.json', title: '서버 BMC (Redfish)' },
  STORAGE_FILE: { path: '/etc/dvc/storage.json', title: '스토리지 (Unity·PowerStore REST)' },
  NETWORK_FILE: { path: '/etc/dvc/network.json', title: '스위치 (Arista eAPI·Cisco NX-API)' },
  SNMP_FILE: { path: '/etc/dvc/snmp.json', title: 'SNMP v2c (표준 MIB)' },
};

const lc = (s) => String(s || '').toLowerCase();
/** 관리 주소 → URL(이미 스킴이 있으면 그대로). 주소가 없으면 자리표시. */
const urlOf = (addr) => {
  const a = String(addr || '').trim();
  if (!a) return 'https://<관리 주소>';
  return /^https?:\/\//i.test(a) ? a : `https://${a.includes(':') && !a.startsWith('[') && a.split(':').length > 2 ? `[${a}]` : a}`;
};
const hostOf = (addr) => String(addr || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '') || '<관리 주소>';

/** 장비 하나 → [파일 키, 항목] 또는 null(수집 설정이 필요 없음 — ESXi 는 vCenter 로 읽는다). */
export function entryFor(d, { esxiRedfish = false } = {}) {
  const v = `${lc(d.vendor)} ${lc(d.model)}`;
  if (d.type === 'vcenter') return ['VCENTERS_FILE', { device: d.name, url: urlOf(d.mgmtAddress), username: 'svc-monitor@vsphere.local', passwordEnv: 'VC_PASSWORD' }];
  if (d.type === 'esxi_host') return esxiRedfish ? ['REDFISH_FILE', { device: d.name, url: 'https://<BMC 주소>', username: 'monitor', passwordEnv: 'BMC_PASSWORD' }] : null;
  if (d.type === 'server') return ['REDFISH_FILE', { device: d.name, url: urlOf(d.mgmtAddress), username: 'monitor', passwordEnv: 'BMC_PASSWORD' }];
  if (d.type === 'storage') {
    if (/unity/.test(v)) return ['STORAGE_FILE', { device: d.name, kind: 'unity', url: urlOf(d.mgmtAddress), username: 'monitor', passwordEnv: 'STORAGE_PASSWORD' }];
    if (/powerstore/.test(v)) return ['STORAGE_FILE', { device: d.name, kind: 'powerstore', url: urlOf(d.mgmtAddress), username: 'monitor', passwordEnv: 'STORAGE_PASSWORD' }];
  }
  if (d.type === 'network') {
    if (/arista/.test(v)) return ['NETWORK_FILE', { device: d.name, kind: 'arista', url: urlOf(d.mgmtAddress), username: 'monitor', passwordEnv: 'SWITCH_PASSWORD' }];
    if (/nexus|nx-?os/.test(v) || (/cisco/.test(v) && /nexus|n[3579]k/.test(v))) return ['NETWORK_FILE', { device: d.name, kind: 'nxos', url: urlOf(d.mgmtAddress), username: 'monitor', passwordEnv: 'SWITCH_PASSWORD' }];
  }
  return ['SNMP_FILE', { device: d.name, host: hostOf(d.mgmtAddress), communityEnv: 'SNMP_COMMUNITY' }];
}

/** 장비 목록 → { 파일키: 항목[] } (비어 있는 파일은 뺀다) + 이유 없이 건너뛴 장비 수 */
export function buildEdgeConfig(devices, opts = {}) {
  const files = {};
  let skipped = 0;
  for (const d of [...devices].sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
    if (d.status === 'retired') { skipped += 1; continue; }
    const e = entryFor(d, opts);
    if (!e) continue;
    (files[e[0]] ||= []).push(e[1]);
  }
  // 파일 순서는 FILES 순서로 고정(화면·환경 변수가 장비 이름에 따라 뒤섞이지 않게)
  const ordered = {};
  for (const k of Object.keys(FILES)) if (files[k]) ordered[k] = files[k];
  return { files: ordered, skipped };
}

/** 엣지 실행 환경 변수 초안 — 토큰은 자리표시(발급할 때 한 번만 보인다). */
export function envText(origin, files) {
  const secrets = new Set();
  for (const list of Object.values(files)) for (const e of list) { if (e.passwordEnv) secrets.add(e.passwordEnv); if (e.communityEnv) secrets.add(e.communityEnv); }
  return [
    `CENTRAL_URL=${origin}`,
    'AGENT_TOKEN=<발급받은 dvce_ 토큰>',
    ...Object.keys(files).map((k) => `${k}=${FILES[k].path}`),
    ...[...secrets].sort().map((s) => `${s}=<값 — 이 PC 에만 두세요>`),
  ].join('\n');
}
