// 데모 지표 값(합성) — 낮에 오르는 CPU · 천천히 차는 디스크 · 법인마다 한 대는 최근 40분 동안 응답 없음.
const rnd = (k) => { const x = Math.sin(k) * 10000; return x - Math.floor(x); };
const STEP = 5 * 60000;

// 버전 분포·버전 기준선을 볼 수 있게 — 호스트 셋 중 하나는 한 단계 낮은 빌드(합성 값, 실제 배포 현황이 아님).
const ESXI = [['8.0.3', '24022510'], ['8.0.2', '22380479']];
// 데모 ESXi 보안 구성(엣지 0.13.0 모양) — 대부분 SSH·Shell 꺼짐·NTP 2대. us-iad1-esx-02 SSH 켜짐, kr-icn1-esx-05 SSH 부팅 때 시작,
// pl-waw1-esx-04 NTP 서버 없음, us-sjc1-esx-03 NTP 서비스 멈춤, kr-pus1-esx-02 NTP 서버가 다른 호스트와 다름(클러스터 'NTP 설정 2가지').
function securityOf(name, seed, i) {
  const cc = name.slice(0, 2);
  const sshOn = (seed === 1 && i === 2) || (seed === 0 && i === 5);
  return {
    sshRunning: sshOn, sshPolicy: seed === 0 && i === 5 ? 'on' : 'off', shellRunning: false, shellPolicy: 'off',
    ntpdRunning: !(seed === 1 && i === 15),
    ntpServers: seed === 2 && i === 4 ? [] : seed === 0 && i === 14 ? ['10.20.0.123'] : [`ntp1.${cc}.corp.local`, `ntp2.${cc}.corp.local`],
    lockdown: seed === 0 ? 'lockdownNormal' : 'lockdownDisabled',
    // 고급 설정(엣지 0.22.0 모양) — pl-krk1-esx-02·kr-icn1-esx-06 원격 syslog 없음, us-sjc1-esx-06 MOB 켜짐, pl-waw1-esx-05 계정 잠금 꺼짐
    syslogHost: (seed === 2 && i === 14) || (seed === 0 && i === 6) ? '' : `udp://syslog.${cc}.corp.local:514`,
    mobEnabled: seed === 1 && i === 18, lockFailures: seed === 2 && i === 5 ? 0 : 5,
    shellIdleTimeout: seed === 0 ? 600 : 0, shellTimeout: seed === 0 ? 900 : 0,
  };
}

// 데모 재부팅(엣지 0.14.0 모양) — 부팅 시각은 2026-09 이후 고정(호스트마다 다름), kr-icn1-esx-02 는 재부팅 필요,
// us-sjc1-esx-05 는 6시간마다 다시 부팅한 것처럼(가상화 화면 '최근 재부팅'·구성 변경 '부팅 시각' 데모).
function bootOf(seed, i, at) {
  const recent = seed === 1 && i === 17;
  const t = recent ? Math.floor(at / (6 * 3600000)) * 6 * 3600000 : Date.UTC(2026, 8, 1) + ((seed * 7 + i * 13) % 90) * 86400000 + i * 3600000;
  return { rebootRequired: seed === 0 && i === 2, bootTime: new Date(t).toISOString() };
}

// 데모 물리 NIC(엣지 0.16.0 모양) — vSwitch0(관리) vmnic0·1 10G, 분산 스위치 vmnic2·3 25G, 안 쓰는 온보드 vmnic4·5 끊김(판정 안 함).
//   pl-waw1-esx-06 vmnic3 끊김(이중화 끊김), us-sjc1-esx-04 vmnic1 1G 로 협상(속도 다름), kr-pus1-esx-06 vSwitch0 업링크 하나뿐(참고).
// 표준 포트그룹(엣지 0.18.0 모양) — 클러스터 네트워크 일관성 데모: pl-waw1-esx-02 에 'VM Network' 없음(운영 VM 이 쓰는 포트그룹 — 주의),
// us-sjc1-esx-02 의 'VM Network' VLAN 21(다른 호스트는 20 — 주의), kr-pus1-esx-05 에 'vMotion' 없음(VM 이 쓰지 않음 — 참고).
function portgroupsOf(seed, i) {
  const pg = (name, vlan) => ({ name, vlan, vswitch: 'vSwitch0' });
  return [
    pg('Management Network', 10),
    ...(seed === 2 && i === 2 ? [] : [pg('VM Network', seed === 1 && i === 14 ? 21 : 20)]),
    ...(seed === 0 && i === 17 ? [] : [pg('vMotion', 30)]),
  ];
}

function nicsOf(name, seed, i, at) {
  const n = (device, speedMb, driver = 'ixgben') => ({ device, up: speedMb !== null, speedMb, duplex: speedMb !== null ? true : null, driver });
  const mgmt = seed === 0 && i === 18 ? ['vmnic0'] : ['vmnic0', 'vmnic1'];
  return {
    nics: [n('vmnic0', 10000), n('vmnic1', seed === 1 && i === 16 ? 1000 : 10000), n('vmnic2', 25000, 'bnxtnet'), n('vmnic3', seed === 2 && i === 6 ? null : 25000, 'bnxtnet'), n('vmnic4', null, 'ntg3'), n('vmnic5', null, 'ntg3')],
    switches: [{ name: 'vSwitch0', kind: 'vss', uplinks: mgmt }, { name: `dvs-${name.slice(0, 7)}`, kind: 'vds', uplinks: ['vmnic2', 'vmnic3'] }],
    portgroups: portgroupsOf(seed, i),
    readAt: Math.floor(at / 600000) * 600000,
  };
}

// 데모 스토리지 경로(엣지 0.20.0 모양) — 부팅 장치 1 + FC 공유 LUN 18~22개, 문제 없는 LUN 은 수만.
//   kr-icn1-esx-04 vmhba3 끊김(경로 두 개짜리 LUN 이 모두 하나만 남음 — 이중화 끊김), pl-krk1-esx-04 iSCSI LUN 9 모든 경로 끊김(문제),
//   us-sjc1-esx-03 공유 LUN 하나가 경로 하나뿐(참고).
function pathsOf(seed, i, at) {
  const shared = 18 + (i % 3) * 2;
  const out = { luns: shared + 1, shared, single: 0, downLuns: 0, degradedLuns: 0, problems: [], readAt: Math.floor(at / 600000) * 600000 };
  const lunId = (k) => `020000${String(k).padStart(4, '0')}60060e8012a3b4005040a3b4000000${String(100 + k)}4f50454e2d56`;
  if (seed === 0 && i === 4) {
    out.degradedLuns = shared;
    out.problems = Array.from({ length: Math.min(shared, 32) }, (_, k) => ({ id: lunId(k), lunNo: k, transport: 'fc', total: 2, active: 1, standby: 0, dead: 1, disabled: 0, unknown: 0, downPaths: [`vmhba3:C0:T0:L${k}`] }));
  }
  if (seed === 2 && i === 16) {
    out.downLuns = 1;
    out.problems = [{ id: lunId(9), lunNo: 9, transport: 'iscsi', total: 2, active: 0, standby: 0, dead: 2, disabled: 0, unknown: 0, downPaths: ['vmhba64:C0:T1:L9', 'vmhba64:C1:T1:L9'] }];
  }
  if (seed === 1 && i === 15) out.single = 1;
  return out;
}

// 데모 vCenter 하드웨어 센서(엣지 0.21.0 모양) — 센서 118개 중 상태 모름 26개, 나머지 정상.
//   kr-pus1-esx-02 전원 공급 장치 2 AC 끊김(빨강), us-iad1-esx-05 흡기 온도 41°C(노랑), pl-waw1-esx-01 메모리 DIMM_A2 정정 가능 ECC(하드웨어 상태 노랑).
function sensorsOf(seed, i, at) {
  const out = { total: 118, green: 92, yellow: 0, red: 0, unknown: 26, problems: [], parts: [], readAt: Math.floor(at / 600000) * 600000 };
  if (seed === 0 && i === 14) {
    out.green -= 1; out.red = 1;
    out.problems = [{ name: 'Power Supply 2 PS2 Status --- Power Supply AC lost', type: 'power', state: 'red', reading: 0, unit: null }];
  }
  if (seed === 1 && i === 5) {
    out.green -= 1; out.yellow = 1;
    out.problems = [{ name: 'System Board 1 Inlet Temp --- Upper Non-critical - going high', type: 'temperature', state: 'yellow', reading: 41, unit: 'Degrees C' }];
  }
  if (seed === 2 && i === 1) out.parts = [{ part: 'memory', name: 'Memory Device 2 DIMM_A2 --- Correctable ECC', state: 'yellow' }];
  return out;
}

function inventoryOf(name, seed, i, at = Date.now()) {
  if (name.includes('-esx-')) {
    // 둘째 법인 첫 데이터센터 prod 의 esx-03·04 만 옛 빌드 — 클러스터 빌드 섞임(가상화 화면 'ESXi 빌드 2종') 데모
    const [v, b] = ESXI[seed === 1 && (i === 3 || i === 4) ? 1 : 0];
    return { esxiVersion: v, esxiBuild: b, hwVendor: 'Dell Inc.', hwModel: 'PowerEdge R750', ...securityOf(name, seed, i), ...bootOf(seed, i, at) };
  }
  if (name.includes('-vc-')) return { vcVersion: '8.0.3', vcBuild: seed === 2 ? '23319993' : '24091160' };
  return null;
}

// 데모 데이터스토어(합성) — vCenter 마다 4곳. 첫 법인 첫 vCenter 의 작은 로컬 데이터스토어 한 곳은 90% 넘게 차 있다(합계로는 가려지는 예).
function datastoresOf(name, seed, vi, at) {
  const grow = ((at / 86400000) % 30) / 30; // 30일 주기로 조금씩 차오름
  const list = [['vsan', 'vsan', 40960, 0.55], ['nfs-01', 'NFS', 10240, 0.62], ['vmfs-01', 'VMFS', 20480, 0.48], ['local-01', 'VMFS', 900, seed === 0 && vi === 0 ? 0.9 : 0.35]];
  return list.map(([n, type, cap, base], i) => {
    const used = Math.min(0.99, base + grow * 0.04 + rnd(seed * 13 + i) * 0.02);
    return { key: `datastore-${seed}${vi}${i}`, name: `${name.replace('-vc-01', '')}-${n}`, type, capacityGb: cap, freeGb: Math.round(cap * (1 - used) * 10) / 10, uncommittedGb: Math.round(cap * 0.3), accessible: true, maintenance: 'normal' };
  });
}

// 데모 클러스터(합성) — vCenter 마다 prod(ESXi 4대)·mgmt(나머지). 첫 법인 첫 vCenter 의 prod 는 호스트 1대 장애 시 메모리가 넘치고(승인 제어 꺼짐),
// 둘째 법인 첫 vCenter 의 prod 는 빠듯하다. 셋째 법인 둘째 vCenter 의 mgmt 는 한 대가 유지보수라 '1대만 일함'.
// 호스트 사용 비율(0~1) — 클러스터 보고(clustersOf)와 ESXi 장비 지표(demoDevices)가 같은 값을 쓴다(실제 엣지는 둘 다 같은 호스트 quickStats).
//   j = 그 데이터센터 ESXi 중 순서(앞 4대 prod · 나머지 mgmt), vi = 법인 안 vCenter 순서.
function hostFrac(seed, vi, j, at) {
  const wobble = (k) => (rnd(seed * 31 + vi * 7 + k + Math.floor(at / STEP)) - 0.5) * 0.02;
  // 셋째 법인 둘째 vCenter(pl-krk1) prod 는 한가한 클러스터 — '줄일 수 있는 것' 의 여유 호스트를 바로 볼 수 있게
  const light = seed === 2 && vi === 1;
  const memF = j >= 4 ? 0.35 : seed === 0 && vi === 0 ? 0.8 : seed === 1 && vi === 0 ? 0.7 : light ? 0.25 : 0.55;
  // 둘째 법인 둘째 vCenter(us-sjc1) mgmt 는 CPU 가 한 호스트로 쏠렸다(esx-05 86% ↔ esx-06 22%, DRS 수동) — 보고서 VM 3대가 esx-05 에 있다(demoVms).
  const tilt = seed === 1 && vi === 1 ? { 4: 0.86, 5: 0.22 } : {};
  return { cpu: (tilt[j] ?? (light && j < 4 ? 0.18 : 0.42)) + wobble(j + 50), mem: memF + wobble(j), tilt: tilt[j] !== undefined };
}

/** ESXi 장비 이름 → 클러스터 사용 비율(hostFrac) | null(그 데이터센터 vCenter 를 못 찾음) */
function esxFrac(name, seed, names, at) {
  const prefix = name.split('-esx-')[0];
  const vi = names.filter((n) => n.includes('-vc-')).findIndex((v) => v.startsWith(`${prefix}-vc-`));
  if (vi < 0) return null;
  return hostFrac(seed, vi, names.filter((n) => n.startsWith(`${prefix}-esx-`)).indexOf(name), at);
}

function clustersOf(name, seed, vi, names, at) {
  const prefix = name.split('-vc-')[0];
  const esx = names.filter((n) => n.startsWith(`${prefix}-esx-`));
  const host = (h, j, cores, mhz, memMb, maint = false) => {
    const fr = hostFrac(seed, vi, j, at);
    return {
      name: h, connection: 'connected', maintenance: maint, cores, cpuTotal: cores * mhz, cpuUsed: maint ? 0 : Math.round(cores * mhz * fr.cpu),
      memTotalMb: memMb, memUsedMb: maint ? 0 : Math.round(memMb * fr.mem),
    };
  };
  return [
    { key: `domain-c${seed}${vi}1`, name: `${prefix}-prod`, ha: true, admission: !(seed === 0 && vi === 0), drs: true, drsMode: 'fullyAutomated',
      hosts: esx.slice(0, 4).map((h, j) => host(h, j, 64, 2600, 524288)) },
    { key: `domain-c${seed}${vi}2`, name: `${prefix}-mgmt`, ha: !(seed === 1 && vi === 1), admission: true, drs: true, drsMode: seed === 1 ? 'manual' : 'fullyAutomated',
      hosts: esx.slice(4).map((h, j) => host(h, j + 4, 32, 2400, 262144, seed === 2 && vi === 1 && j === 1)) },
  ];
}

// 데모 vCenter 어플라이언스 상태(합성, 엣지 0.15.0 모양) — 셋째 법인 첫 vCenter 저장소 주황(이벤트), 둘째 법인 둘째 vCenter 지난밤 파일 백업 실패,
// 첫 법인 둘째 vCenter 백업 일정 없음, 첫 법인 첫 vCenter 업데이트 패키지 있음(시스템 주황 — 이벤트 아님). 나머지는 정상·매일 02시(KST) 백업 성공.
function applianceOf(seed, vi, at) {
  const day = Math.floor((at + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000; // KST 자정
  const ok = day + 2 * 3600000 + 600000 <= at ? day + 2 * 3600000 + 600000 : day - 86400000 + 2 * 3600000 + 600000;
  const h = { system: 'green', storage: 'green', mem: 'green', load: 'green', swap: 'green', databaseStorage: 'green', applmgmt: 'green', softwarePackages: 'green' };
  let backup = { schedules: 1, last: { status: 'SUCCEEDED', type: 'SCHEDULED', startAt: ok - 600000, endAt: ok }, lastSuccessAt: ok };
  if (seed === 2 && vi === 0) Object.assign(h, { system: 'orange', storage: 'orange' });
  if (seed === 0 && vi === 0) Object.assign(h, { system: 'orange', softwarePackages: 'orange' });
  if (seed === 1 && vi === 1) backup = { schedules: 1, last: { status: 'FAILED', type: 'SCHEDULED', startAt: ok - 600000, endAt: ok - 540000 }, lastSuccessAt: ok - 3 * 86400000 };
  if (seed === 0 && vi === 1) backup = { schedules: 0, last: null, lastSuccessAt: null };
  return { readAt: at - 120000, health: h, backup, denied: [], error: null };
}

// 데모 vCenter 경보(합성) — 첫 법인 첫 vCenter 에 데이터스토어 사용량 빨강(확인 안 됨)·호스트 센서 노랑, 둘째 법인 첫 vCenter 에 확인된 HA 빨강.
function alarmsOf(name, seed, vi, at) {
  const prefix = name.split('-vc-')[0];
  const day = Math.floor(at / 86400000) * 86400000;
  if (seed === 0 && vi === 0) {
    return [
      { key: `alarm-12.datastore-${seed}${vi}3`, entityType: 'Datastore', entity: `${prefix}-local-01`, alarm: 'Datastore usage on disk', status: 'red', time: new Date(day - 3 * 3600000).toISOString(), acknowledged: false },
      { key: `alarm-5.host-${seed}${vi}2`, entityType: 'HostSystem', entity: `${prefix}-esx-02`, alarm: 'Host hardware sensor status', status: 'yellow', time: new Date(day - 26 * 3600000).toISOString(), acknowledged: false },
    ];
  }
  if (seed === 1 && vi === 0) return [{ key: `alarm-30.host-${seed}${vi}3`, entityType: 'HostSystem', entity: `${prefix}-esx-03`, alarm: 'vSphere HA host status', status: 'red', time: new Date(day - 5 * 3600000).toISOString(), acknowledged: true }];
  return [];
}

// 데모 하드웨어(합성, Redfish 모양) — ESXi 호스트·서버마다 온도·팬·전원·디스크·메모리 부속. 법인마다 이상 한 곳:
// 첫 법인 첫 데이터센터 서버 02 는 전원 공급 장치 하나가 꺼짐(빨강), 둘째 법인 ESXi 05 는 디스크 고장 예측(노랑), 셋째 법인 서버 01 은 흡기 온도 높음(노랑).
function hardwareOf(name, seed, i, at) {
  const srv = name.includes('-srv-');
  if (!srv && !name.includes('-esx-')) return null;
  const firstDc = i < 12; // names 는 데이터센터 순서(장비 12대씩) — 앞 12대가 첫 데이터센터
  const psuDown = seed === 0 && firstDc && name.endsWith('-srv-02');
  const drivePred = seed === 1 && firstDc && name.endsWith('-esx-05');
  const hot = seed === 2 && firstDc && name.endsWith('-srv-01');
  // 첫 법인 둘째 데이터센터 ESXi 03 — 상태는 정상인데 BMC 에 '전원 입력 잠깐 끊김' 위험 기록이 매일 KST 03시에 남는다(BMC 새 위험 기록 이벤트 데모)
  const blip = seed === 0 && !firstDc && name.endsWith('-esx-03');
  const k = seed * 1000 + i * 31 + Math.floor(at / STEP);
  // 흡기는 열(랙) 끝으로 갈수록 조금 더 따뜻하게(데이터센터 안 12대 순서) — 흡기 온도 보기에서 차이가 보이게
  const inlet = hot ? 41 + Math.round(rnd(k + 5) * 2) : 20 + Math.round((i % 12) * 0.6 + rnd(k + 5) * 2);
  const comps = [
    { kind: 'temp', name: 'System Board Inlet Temp', health: hot ? 'warning' : 'ok', reading: inlet, unit: 'C', threshold: 40 },
    { kind: 'temp', name: 'CPU1 Temp', health: 'ok', reading: 52 + Math.round(rnd(k + 6) * 10), unit: 'C', threshold: 90 },
    { kind: 'fan', name: 'Fan 1', health: 'ok', reading: 7200 + Math.round(rnd(k + 7) * 600), unit: 'RPM', threshold: null },
    { kind: 'fan', name: 'Fan 2', health: 'ok', reading: 7100 + Math.round(rnd(k + 8) * 600), unit: 'RPM', threshold: null },
    { kind: 'psu', name: 'PS1 Status', health: 'ok', reading: null, unit: '', threshold: null },
    { kind: 'psu', name: 'PS2 Status', health: psuDown ? 'critical' : 'ok', reading: null, unit: '', threshold: null },
    { kind: 'drive', name: 'Disk 0 in Backplane 1', health: drivePred ? 'warning' : 'ok', reading: null, unit: '', threshold: null },
    { kind: 'drive', name: 'Disk 1 in Backplane 1', health: 'ok', reading: null, unit: '', threshold: null },
    { kind: 'controller', name: 'PERC H755 Front', health: 'ok', reading: null, unit: '', threshold: null },
    { kind: 'memory', name: 'DIMM A1-A8', health: 'ok', reading: null, unit: '', threshold: null },
  ];
  return {
    health: psuDown ? 'critical' : drivePred || hot ? 'warning' : 'ok', powerState: 'On', manufacturer: 'Dell Inc.', model: srv ? 'PowerEdge R660' : 'PowerEdge R750',
    serial: `${srv ? 'SV' : 'HX'}${seed}${String(i).padStart(3, '0')}K`, bios: '1.12.3', bmcFirmware: '7.10.30.00', cpuCount: 2, memoryGiB: srv ? 256 : 512,
    // 최고 온도 = 온도 센서 중 가장 높은 값(엣지와 같은 규칙), 흡기 = Inlet 센서(엣지 0.11.0+ inletC)
    powerWatts: (srv ? 310 : 520) + Math.round(rnd(k + 9) * 60), maxTempC: Math.max(...comps.filter((c) => c.kind === 'temp').map((c) => c.reading)), inletC: inlet, components: comps,
    logs: demoLogs({ psuDown, drivePred, hot, blip, i, seed }, at),
  };
}

// 데모 BMC 하드웨어 기록(엣지 0.12.0 logs 모양, 합성) — 이상 있는 장비는 그 원인, 몇 대는 열흘 전 지나간 경고, 나머지는 경고 없음([]).
// 시각은 KST 그날 0시 기준이라 하루 동안 움직이지 않는다. 문구는 데모용으로 지은 것이다(벤더 메시지 원문 아님).
function demoLogs({ psuDown, drivePred, hot, blip, i, seed }, at) {
  const day0 = Math.floor((at + 9 * 3600000) / 86400000) * 86400000 - 9 * 3600000;
  const h = (hours) => Math.min(at, day0 - hours * 3600000);
  const out = [];
  if (psuDown) out.push({ at: h(3), severity: 'critical', message: 'Power supply PS2: input power lost.', msgId: null, source: 'Sel' },
    { at: h(3.1), severity: 'warning', message: 'Power supply redundancy lost.', msgId: null, source: 'Sel' });
  if (drivePred) out.push({ at: h(30), severity: 'warning', message: 'Disk 0 in Backplane 1: predictive failure reported.', msgId: null, source: 'Sel' });
  if (hot) for (const x of [2, 9, 26]) out.push({ at: h(x), severity: 'warning', message: 'System Board Inlet Temp above upper warning threshold.', msgId: null, source: 'Sel' });
  if (blip) {
    for (const t of [day0 + 3 * 3600000, day0 - 21 * 3600000]) {
      if (t <= at) out.push({ at: t, severity: 'critical', message: 'Power supply PS1: input power lost (restored after 40 seconds).', msgId: null, source: 'Sel' });
    }
  }
  if ((i + seed) % 7 === 3) out.push({ at: h(24 * 10 + 5), severity: 'warning', message: 'Correctable memory errors on DIMM A2 (logging resumed).', msgId: null, source: 'Sel' });
  return out.sort((a, b) => b.at - a.at);
}

// 데모 유지보수 모드 호스트 — clustersOf 가 유지보수로 둔 호스트(셋째 법인 둘째 vCenter mgmt 의 둘째 호스트)와 같은 장비.
function maintHostOf(names, seed) {
  if (seed !== 2) return null;
  const vc = names.filter((n) => n.includes('-vc-'))[1];
  if (!vc) return null;
  return names.filter((n) => n.startsWith(`${vc.split('-vc-')[0]}-esx-`))[5] || null;
}


/** names 의 장비마다 보고 한 줄. end 는 '지금' 기준(장애 구간 계산용). */
// 분산 포트그룹(엣지 0.23.0 모양) — VM 이 쓰는 dvpg-* 의 VLAN(이름의 v 뒤 숫자) · 보안 정책 모두 거부가 기본.
//   us-sjc1: dvpg-app-v120 무차별 모드 허용(패킷 캡처하려고 켜 둔 채 — 켜진 VM 이 붙어 있어 주의) ·
//   kr-icn1: dvpg-lab-trunk 트렁크 0-4094 세 정책 모두 허용(중첩 ESXi 실습망, VM 없음 — 참고) · pl-waw1: dvpg-dmz-pvlan PVLAN 301.
function dvPortgroupsOf(name, seed, vi, at) {
  const dvs = `dvs-${name.split('-vc-')[0]}`;
  const shut = { promiscuous: false, macChanges: false, forged: false };
  const one = (n, vlan, sec = shut) => ({ name: n, dvs, vlan, sec });
  const list = [['dvpg-web-v110', 110], ['dvpg-app-v120', 120], ['dvpg-db-v130', 130], ['dvpg-dev-v200', 200], ['dvpg-backup-v900', 900]]
    .map(([n, id]) => one(n, { type: 'vlan', id }, seed === 1 && vi === 1 && n === 'dvpg-app-v120' ? { ...shut, promiscuous: true } : shut));
  if (seed === 0 && vi === 0) list.push(one('dvpg-lab-trunk', { type: 'trunk', ranges: [[0, 4094]] }, { promiscuous: true, macChanges: true, forged: true }));
  if (seed === 2 && vi === 0) list.push(one('dvpg-dmz-pvlan', { type: 'pvlan', id: 301 }));
  return { readAt: at, list: list.sort((a, b) => (a.name < b.name ? -1 : 1)) };
}

export function demoDevices(names, seed, at, end = at, { outage = true } = {}) {
  const hour = new Date(at).getUTCHours() + new Date(at).getUTCMinutes() / 60;
  const maintHost = maintHostOf(names, seed);
  return names.map((name, i) => {
    const k = seed * 1000 + i * 31 + Math.floor(at / STEP);
    const daily = 25 * Math.sin(((hour + seed * 8) / 24) * Math.PI * 2);
    const down = outage && i === 3 && at > end - 40 * 60000;
    if (name === maintHost) {
      // 유지보수 모드 — VM 이 다 빠져 사용률이 거의 없다
      return { name, state: 'up', detail: 'vCenter · connected · 유지보수 모드', cpu: 1 + Math.round(rnd(k) * 2), memory: 3 + Math.round(rnd(k + 1) * 2), disk: null,
        inventory: inventoryOf(name, seed, i, at), hardware: hardwareOf(name, seed, i, at), vcMaintenance: true, nics: nicsOf(name, seed, i, at), paths: pathsOf(seed, i, at), sensors: sensorsOf(seed, i, at) };
    }
    // ESXi 는 클러스터 보고와 같은 사용 비율에 하루 주기를 조금 얹는다(쏠린 호스트는 평평하게) — 두 출처가 어긋나지 않게
    const fr = name.includes('-esx-') ? esxFrac(name, seed, names, at) : null;
    const clamp = (v) => Math.round(Math.max(1, Math.min(99, v)));
    return {
      name, state: down ? 'down' : 'up', detail: down ? 'TCP 443 연결 거부' : 'ok',
      cpu: down ? null : fr ? clamp(fr.cpu * 100 + (fr.tilt ? 0 : daily * 0.3) + (rnd(k) - 0.5) * 4) : Math.round(Math.max(2, Math.min(98, 45 + daily + (i % 5) * 6 + rnd(k) * 12))),
      memory: down ? null : fr ? clamp(fr.mem * 100 + (rnd(k + 1) - 0.5) * 2) : Math.round(55 + (i % 4) * 7 + rnd(k + 1) * 6),
      disk: down ? null : Math.round(40 + i * 1.5 + rnd(k + 2) * 2),
      ...(inventoryOf(name, seed, i, at) ? { inventory: inventoryOf(name, seed, i, at) } : {}),
      ...(hardwareOf(name, seed, i, at) ? { hardware: hardwareOf(name, seed, i, at) } : {}),
      ...(name.includes('-esx-') ? { vcMaintenance: name === maintHost } : {}),
      ...(name.includes('-esx-') && !down ? { nics: nicsOf(name, seed, i, at), paths: pathsOf(seed, i, at), sensors: sensorsOf(seed, i, at) } : {}),
      ...(name.includes('-vc-') && !down ? { datastores: datastoresOf(name, seed, names.filter((n) => n.includes('-vc-')).indexOf(name), at) } : {}),
      ...(name.includes('-vc-') && !down ? { clusters: clustersOf(name, seed, names.filter((n) => n.includes('-vc-')).indexOf(name), names, at) } : {}),
      ...(name.includes('-vc-') && !down ? { alarms: alarmsOf(name, seed, names.filter((n) => n.includes('-vc-')).indexOf(name), at) } : {}),
      ...(name.includes('-vc-') && !down ? { appliance: applianceOf(seed, names.filter((n) => n.includes('-vc-')).indexOf(name), at) } : {}),
      ...(name.includes('-vc-') && !down ? { dvPortgroups: dvPortgroupsOf(name, seed, names.filter((n) => n.includes('-vc-')).indexOf(name), at) } : {}),
    };
  });
}

// VM 사용률(합성, 엣지 0.10.0 모양 — CPU %·활성 메모리 %) — 역할마다 성격을 달리해 'VM 크기 맞추기' 를 바로 볼 수 있게 한다.
//   web 홀수 번·개발·운영 도구 VM 은 한가(줄일 후보), app·db 는 낮에 바쁨,
//   첫 법인 batch 홀수 번은 밤마다 CPU 90% 넘게(늘릴 후보), 나머지 batch 는 메모리를 거의 안 씀, 둘째 법인 crm db 는 활성 메모리가 늘 90% 언저리(늘릴 후보). t 는 표본 시각(KST 시간대로 모양을 만든다).
const nameKey = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 100003, 7);
export function vmLoad(name, t) {
  const kh = Math.floor((t + 9 * 3600000) / 3600000);
  const h = kh % 24;
  const r = rnd(nameKey(name) * 13 + kh);
  const day = Math.max(0, Math.sin(((h - 8) / 24) * 2 * Math.PI)); // 14시 언저리에 가장 바쁨, 밤엔 0
  const night = h >= 1 && h < 4;
  const odd = Number((name.match(/(\d+)$/) || [0, 0])[1]) % 2 === 1;
  let cpu; let mem;
  if (name.includes('-dev-')) { cpu = 2 + 4 * r + 2 * day; mem = 8 + 4 * r; }
  else if (name.includes('-web-')) { cpu = odd ? 5 + 3 * r + 10 * day : 20 + 8 * r + 30 * day; mem = odd ? 11 + 5 * r : 40 + 10 * r; }
  else if (name.includes('-app-')) { cpu = 15 + 6 * r + 25 * day; mem = 35 + 10 * r; }
  else if (name.includes('-db-')) { cpu = 22 + 6 * r + 35 * day; mem = name.startsWith('us-') && name.includes('-crm-') ? 87 + 9 * r : 60 + 10 * r; }
  else if (name.includes('-report-')) { cpu = 78 + 10 * r; mem = 40 + 10 * r; } // 둘째 법인 보고서 VM — 하루 종일 바쁨(클러스터 쏠림 데모)
  else if (name.includes('-batch-')) { cpu = night ? (name.startsWith('kr-') && odd ? 86 + 12 * r : 35 + 10 * r) : 4 + 3 * r; mem = 9 + 6 * r; }
  else { cpu = 8 + 6 * r + 4 * day; mem = 28 + 10 * r; } // 운영 도구(log·mon)
  return { cpuPct: Math.round(Math.min(cpu, 100) * 10) / 10, memPct: Math.round(Math.min(mem, 100) * 10) / 10 };
}

// 데모 VM 목록(합성) — vCenter 마다 같은 데이터센터 ESXi 호스트에 나눠 둔다. 몇 대는 오래된 스냅숏·Tools 꺼짐·업그레이드 필요·경보로 만든다.
// 데모 서비스(합성) — 법인마다 둘. 이름 규칙 <법인>-<데이터센터>-<서비스>-<역할>-NN 이라 서비스 패턴 '<법인>-*-<서비스>-*' 로 묶인다.
export const DEMO_SERVICES = [['erp', 'shop'], ['shop', 'crm'], ['mes', 'erp']];
const ROLES = [['web', 'Ubuntu Linux (64-bit)', 2, 4096], ['app', 'Red Hat Enterprise Linux 9 (64-bit)', 4, 8192], ['db', 'Microsoft Windows Server 2022 (64-bit)', 8, 32768], ['batch', 'Rocky Linux (64-bit)', 4, 16384]];
// 운영 도구 VM(서비스 미지정)은 오래된 OS 가 섞여 있다 — '지원 끝난 OS'·'OS 지원 곧 끝남'(vms/guestOs.js)을 바로 볼 수 있게.
// VM 네트워크(엣지 0.17.0 모양 — 붙은 포트그룹 이름). 역할마다 분산 포트그룹, db 는 백업망을 하나 더, 운영 도구는 기본 표준 포트그룹 'VM Network'.
const NET_OF = { web: ['dvpg-web-v110'], app: ['dvpg-app-v120'], db: ['dvpg-backup-v900', 'dvpg-db-v130'], batch: ['dvpg-app-v120'], ops: ['VM Network'] };
const OPS_OS = ['CentOS 7 (64-bit)', 'Microsoft Windows Server 2016 (64-bit)', 'Debian GNU/Linux 12 (64-bit)', 'Microsoft Windows Server 2012 (64-bit)'];
export function demoVms(names, seed, at) {
  const out = {};
  for (const [vi, vc] of names.filter((n) => n.includes('-vc-')).entries()) {
    const prefix = vc.split('-vc-')[0];
    const mh = maintHostOf(names, seed);
    const hosts = names.filter((n) => n.startsWith(`${prefix}-esx-`) && n !== mh); // 유지보수 모드 호스트에는 VM 을 두지 않는다(DRS 가 옮긴 상태)
    const vms = [];
    const [svcA, svcB] = DEMO_SERVICES[seed] || ['app', 'web'];
    for (let i = 0; i < 28; i += 1) {
      const [role, roleOs, cpu, mem] = ROLES[i % ROLES.length];
      // 첫 법인 첫 vCenter 의 첫 서비스 app-01 은 RHEL 7(지원 끝남) — 서비스 상세 '지원 끝난 OS' 줄
      const os = i >= 24 ? OPS_OS[(i + seed + vi) % OPS_OS.length] : seed === 0 && vi === 0 && i === 1 ? 'Red Hat Enterprise Linux 7 (64-bit)' : roleOs;
      const r = rnd(seed * 97 + i);
      const off = i % 11 === 7;
      // 앞 16대 = 첫 서비스, 다음 8대 = 둘째 서비스, 마지막 4대 = 운영 도구(서비스 미지정 — '서비스로 만들기' 후보)
      const svc = i < 16 ? svcA : i < 24 ? svcB : 'ops';
      const n = i < 16 ? Math.floor(i / ROLES.length) + 1 : i < 24 ? Math.floor((i - 16) / ROLES.length) + 1 : i - 23;
      // 첫 법인 첫 vCenter 의 둘째 서비스 web 은 모두 같은 호스트에 — '한 호스트에 몰림' 경고를 바로 볼 수 있게
      const host = !hosts.length ? null : seed === 0 && vi === 0 && svc === svcB && role === 'web' ? hosts[1] : hosts[i % hosts.length];
      // 쓰는 데이터스토어(엣지 0.9.0 모양) — 첫 법인 첫 vCenter 의 db 는 거의 찬 로컬 데이터스토어도 쓴다
      const datastores = [`datastore-${seed}${vi}${i % 3}`, ...(seed === 0 && vi === 0 && role === 'db' ? [`datastore-${seed}${vi}3`] : [])];
      // 셋째 법인 첫 vCenter 의 운영 도구 하나(log-02)는 켜져 있는데 네트워크가 없다 — VM 화면 '네트워크 없음' 참고 줄
      const networks = seed === 2 && vi === 0 && i === 25 ? [] : NET_OF[svc === 'ops' ? 'ops' : role];
      vms.push({
        key: `${vc}-${String(i).padStart(3, '0')}`, name: `${prefix}-${svc}-${svc === 'ops' ? (i % 2 ? 'log' : 'mon') : role}-${String(n).padStart(2, '0')}`, datastores, networks,
        power: off ? 'off' : 'on', host, cpu, memMb: mem, guestOs: os,
        ip: off || !networks.length ? null : `10.${seed + 1}.${100 + vi * 10 + (i % 4)}.${20 + i}`,
        tools: off ? 'guestToolsNotRunning' : i % 9 === 4 ? 'guestToolsNotRunning' : 'guestToolsRunning',
        toolsVersion: i % 7 === 3 ? 'guestToolsNeedUpgrade' : 'guestToolsCurrent',
        committedGb: Math.round((40 + r * 200) * 10) / 10, status: i % 13 === 5 ? 'yellow' : 'green',
        ...(i % 6 === 1 ? { snapshots: 1 + (i % 3), oldestSnapshotAt: at - Math.round((1 + r * 20) * 86400000) } : { snapshots: 0 }),
        // 엣지 0.19.0 모양 — 관리 연결·디스크 통합(첫 법인 첫 vCenter 의 14번째 VM 은 스냅숏을 지웠는데 통합이 남음)·메모리 회수(켜진 VM 은 0)
        conn: 'connected', consolidate: seed === 0 && vi === 0 && i === 13, ...(off ? {} : { balloonMb: 0, swapMb: 0 }),
        // 엣지 0.24.0 모양 — 자원 제한(-1 = 없음). kr-pus1 첫 db 는 메모리 제한 16GB(설정 32GB), pl-krk1 첫 batch 는 CPU 제한 4,000MHz
        memLimitMb: seed === 0 && vi === 1 && i === 2 ? 16384 : -1, cpuLimitMhz: seed === 2 && vi === 1 && i === 3 ? 4000 : -1,
      });
      if (!off) Object.assign(vms[vms.length - 1], vmLoad(vms[vms.length - 1].name, at));
    }
    // 둘째 법인 첫 vCenter 의 mgmt 클러스터(코어 32 × 2)에는 개발 VM 을 몰아 두어 과할당(vCPU 약 5:1)으로 보이게 한다.
    if (seed === 1 && vi === 0) {
      const mgmt = names.filter((n) => n.startsWith(`${prefix}-esx-`)).slice(4).filter((n) => n !== mh);
      for (let i = 0; i < 36 && mgmt.length; i += 1) {
        vms.push({
          key: `${vc}-dev-${String(i).padStart(3, '0')}`, name: `${prefix}-dev-${String(i + 1).padStart(2, '0')}`,
          power: 'on', host: mgmt[i % mgmt.length], cpu: 8, memMb: 8192, guestOs: 'Ubuntu Linux (64-bit)', networks: ['dvpg-dev-v200'],
          ip: `10.${seed + 1}.${180 + vi}.${10 + i}`, tools: 'guestToolsRunning', toolsVersion: 'guestToolsCurrent',
          committedGb: 60, status: 'green', snapshots: 0, conn: 'connected', consolidate: false,
          // 과할당 클러스터 — 몇 대는 호스트가 메모리를 회수 중(벌룬), 한 대는 호스트 스왑까지(합성)
          balloonMb: i % 6 === 0 ? 768 + i * 32 : 0, swapMb: i === 12 ? 384 : 0,
          // 벌룬 중인 개발 VM 은 메모리 제한 4GB(설정 8GB) — 호스트 부족이 아니라 제한 때문임을 보여 준다(엣지 0.24.0 모양)
          memLimitMb: i % 6 === 0 ? 4096 : -1, cpuLimitMhz: -1,
        });
        Object.assign(vms[vms.length - 1], vmLoad(vms[vms.length - 1].name, at));
      }
    }
    // 둘째 법인 둘째 vCenter 는 보고서 VM 3대(8 vCPU·하루 종일 바쁨)를 mgmt 첫 호스트에 모아 둔다 — 클러스터 CPU 쏠림·역할 몰림을 바로 볼 수 있게.
    if (seed === 1 && vi === 1) {
      const hot = names.filter((n) => n.startsWith(`${prefix}-esx-`))[4];
      for (let i = 0; i < 3 && hot; i += 1) {
        vms.push({
          key: `${vc}-rpt-${String(i).padStart(3, '0')}`, name: `${prefix}-${svcB}-report-${String(i + 1).padStart(2, '0')}`, datastores: [`datastore-${seed}${vi}${i % 3}`],
          power: 'on', host: hot, cpu: 8, memMb: 16384, guestOs: 'Microsoft Windows Server 2022 (64-bit)', networks: ['dvpg-app-v120'],
          ip: `10.${seed + 1}.${190 + vi}.${10 + i}`, tools: 'guestToolsRunning', toolsVersion: 'guestToolsCurrent',
          committedGb: 120, status: 'green', snapshots: 0, conn: 'connected', consolidate: false, balloonMb: 0, swapMb: 0, memLimitMb: -1, cpuLimitMhz: -1,
        });
        Object.assign(vms[vms.length - 1], vmLoad(vms[vms.length - 1].name, at));
      }
    }
    // 셋째 법인 둘째 vCenter — 데이터스토어를 잃어 '접근 불가' 로 남은 옛 VM 하나(관리 연결 이상 데모, 합성)
    if (seed === 2 && vi === 1 && hosts.length) {
      vms.push({ key: `${vc}-lost-000`, name: `${prefix}-ops-old-01`, power: 'off', host: hosts[2 % hosts.length], cpu: 2, memMb: 4096, guestOs: null, networks: [],
        ip: null, tools: null, toolsVersion: null, committedGb: null, status: 'gray', snapshots: 0, conn: 'inaccessible' });
    }
    out[vc] = vms;
  }
  return out;
}

// 데모 구성 변경 기록(합성, config_changes) — 컴퓨팅 › 물리 서버 › 구성 변경을 바로 볼 수 있게. 지금 구성(device_config)과 맞는 이야기만 만든다:
//   us-iad1 ESXi 8.0.2 → 8.0.3 롤링 업그레이드(호스트마다 부팅 시각에 — esx-03/04 는 아직 8.0.2), 호스트마다 부팅 시각 변경,
//   us-sjc1-esx-05 6시간마다 재부팅(지난 3일), kr/us vCenter 빌드 올림(12일 전), kr-icn1 NTP 서버 일괄 변경(3일 전),
//   kr-pus1-esx-02 NTP 를 IP 하나로(5일 전), pl-waw1-esx-04 NTP 지움(2일 전), pl-krk1-esx-02 원격 syslog 지움(1일 전),
//   kr-icn1-esx-02 재부팅 필요(2일 전), us 호스트 BMC 펌웨어 올림(4일 전 — 호스트 재부팅 없음), kr 서버 BIOS 올림(6일 전), pl-waw1-esx-05 계정 잠금 끔(4일 전).
export function demoConfigChanges(db, end) {
  const DAY = 86400000; const H = 3600000; const M = 60000;
  const kstMidnight = Math.floor((end + 9 * H) / DAY) * DAY - 9 * H;
  const dev = new Map(db.prepare("SELECT d.id, d.name, d.corp_id, c.data FROM devices d LEFT JOIN device_config c ON c.device_id = d.id WHERE d.type IN ('vcenter', 'esxi_host', 'server')").all()
    .map((r) => { let cfg = {}; try { cfg = JSON.parse(r.data || '{}'); } catch { cfg = {}; } return [r.name, { id: r.id, corp: r.corp_id, cfg }]; }));
  const ins = db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)');
  const add = (name, ts, field, old, nu) => { const d = dev.get(name); if (d && ts < end) ins.run(d.corp, d.id, ts, field, old, nu); };
  const boot = (iso) => (iso ? Date.parse(iso.replace(/Z$/, ':00Z')) : null);
  const iso = (ms) => new Date(ms).toISOString().slice(0, 16) + 'Z';
  for (const [name, d] of dev) {
    const b = boot(d.cfg.bootTime);
    if (!b || /us-sjc1-esx-05/.test(name)) continue;
    add(name, b + 8 * M, 'bootTime', iso(b - 91 * DAY), iso(b));
    if (/^us-iad1-esx-0[1256]$/.test(name)) { add(name, b + 8 * M, 'esxiVersion', '8.0.2', '8.0.3'); add(name, b + 8 * M, 'esxiBuild', '22380479', '24022510'); }
  }
  const sjc = boot(dev.get('us-sjc1-esx-05')?.cfg.bootTime);
  if (sjc) for (let k = 0; k < 12; k += 1) add('us-sjc1-esx-05', sjc - k * 6 * H + 6 * M, 'bootTime', iso(sjc - (k + 1) * 6 * H), iso(sjc - k * 6 * H));
  for (const vc of ['kr-icn1-vc-01', 'kr-pus1-vc-01', 'us-iad1-vc-01', 'us-sjc1-vc-01'].map((n, k) => [n, k])) add(vc[0], kstMidnight - 12 * DAY + 2 * H + vc[1] * 50 * M, 'vcBuild', '23319993', dev.get(vc[0])?.cfg.vcBuild ?? '24091160');
  for (let i = 1; i <= 6; i += 1) {
    const n = `kr-icn1-esx-0${i}`;
    add(n, kstMidnight - 3 * DAY + 14 * H + 20 * M + i * M, 'ntpServers', 'ntp.kr-old.corp.local', dev.get(n)?.cfg.ntpServers ?? 'ntp1.kr.corp.local, ntp2.kr.corp.local');
  }
  add('kr-pus1-esx-02', kstMidnight - 5 * DAY + 11 * H + 42 * M, 'ntpServers', 'ntp1.kr.corp.local, ntp2.kr.corp.local', '10.20.0.123');
  add('pl-waw1-esx-04', kstMidnight - 2 * DAY + 17 * H + 5 * M, 'ntpServers', 'ntp1.pl.corp.local, ntp2.pl.corp.local', '없음');
  add('pl-krk1-esx-02', kstMidnight - DAY + 16 * H + 5 * M, 'syslogHost', 'udp://syslog.pl.corp.local:514', '없음');
  add('pl-waw1-esx-05', kstMidnight - 4 * DAY + 15 * H + 30 * M, 'lockFailures', '5', '0');
  add('kr-icn1-esx-02', kstMidnight - 2 * DAY + 10 * H + 12 * M, 'rebootRequired', '없음', '필요');
  let k = 0;
  for (const n of ['us-iad1', 'us-sjc1'].flatMap((p) => [1, 2, 3, 4, 5, 6].map((i) => `${p}-esx-0${i}`))) { add(n, kstMidnight - 4 * DAY + 10 * H + k * 3 * M, 'bmcFirmware', '7.00.60.00', dev.get(n)?.cfg.bmcFirmware ?? '7.10.30.00'); k += 1; }
  k = 0;
  for (const n of ['kr-icn1-srv-01', 'kr-icn1-srv-02', 'kr-pus1-srv-01', 'kr-pus1-srv-02']) { add(n, kstMidnight - 6 * DAY + 22 * H + k * 25 * M, 'bios', '1.11.0', dev.get(n)?.cfg.bios ?? '1.12.3'); k += 1; }
}
