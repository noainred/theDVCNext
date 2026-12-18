# 법인 엣지 에이전트

법인 네트워크 안에서 돌며 장비 상태를 모아 **중앙에 요약만** 보냅니다. 장비에 직접 붙는 일은 법인 안에서만 일어나고,
중앙은 고지연(800ms+) 구간을 장비 수만큼 왕복하지 않습니다. 의존성 없이 Node 22 만 있으면 됩니다.

## 실행

1. 중앙 포탈에서 중앙 관리자가 **법인 › 운영 › 엣지 › 토큰 발급**으로 토큰(`dvce_…`)을 받습니다. 토큰은 그때 한 번만 보입니다.
2. 법인 쪽 서버에서:

```bash
CENTRAL_URL=https://dvc.example.com AGENT_TOKEN=dvce_xxx node edge/agent.js
```

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `CENTRAL_URL` | (필수) | 중앙 포탈 주소. https 를 쓰세요(사설 CA 는 `NODE_EXTRA_CA_CERTS`) |
| `AGENT_TOKEN` | (필수) | 중앙에서 발급한 토큰 |
| `PROBE_PORT` | 443 | 관리 주소에 포트가 없을 때 TCP 연결을 시도할 포트 |
| `PROBE_TIMEOUT_MS` | 3000 | 장비당 연결 시한 |
| `PROBE_CONCURRENCY` | 32 | 동시에 확인할 장비 수 |
| `METRICS_FILE` | — | `{ "장비이름": { "cpu": 41, "memory": 63, "disk": 70 } }` 형식 JSON. 다른 수집기 결과를 넘길 때 |
| `VCENTERS_FILE` | — | vCenter 접속 정보 JSON(아래). 있으면 vSphere API 로 호스트·VM·데이터스토어를 읽는다 |
| `VC_DEADLINE_MS` | 120000 | vCenter 1대 수집 전체 시한. 넘으면 연결을 끊고 장애로 보고 |
| `VM_REFRESH_MIN` | 60 | VM 목록이 그대로여도 이 간격마다 다시 보낸다 |
| `REDFISH_FILE` | — | 서버 BMC(Redfish) 접속 정보 JSON(아래). 있으면 하드웨어 상태를 읽는다 |
| `RF_DEADLINE_MS` | 60000 | BMC 1대 수집 전체 시한 |
| `STORAGE_FILE` | — | 스토리지(Dell Unity · PowerStore) REST 접속 정보 JSON(아래). 있으면 용량·상태를 읽는다 |
| `ST_DEADLINE_MS` | 60000 | 스토리지 1대 수집 전체 시한 |
| `SNMP_FILE` | — | SNMP v2c 대상 JSON(아래). 있으면 표준 MIB 로 CPU·메모리·디스크·포트·재부팅을 읽는다 |
| `NETWORK_FILE` | — | 스위치(Arista eAPI · Cisco NX-API) 접속 정보 JSON(아래). 있으면 포트·오류·환경을 읽는다 |
| `NET_DEADLINE_MS` | 60000 | 스위치 1대 수집 전체 시한 |
| `HTTP_CHECK` | — | `0` 이면 서비스 점검(HTTP)을 하지 않는다 |
| `HTTP_CHECK_CONCURRENCY` | 16 | 서비스 점검 동시 개수 |
| `ONCE` | — | `1` 이면 한 번만 돌고 끝 |

## 하는 일

- 수집 주기마다 중앙 `GET /api/agent/v1/config` 로 이 법인의 장비 목록과 감시 설정(수집 주기·임계치)을 받습니다.
- 각 장비의 관리 주소로 TCP 연결을 시도해 `up`/`down` 을 정합니다. 주소가 없으면 `unknown`.
- `POST /api/agent/v1/report` 로 결과를 보냅니다. 다음 주기는 중앙 감시 정책의 수집 주기를 따릅니다(정책이 없으면 300초).
- 중앙 연결이 실패해도 멈추지 않고 60초 뒤 다시 시도합니다.

## vCenter 수집

`VCENTERS_FILE` 예:

```json
[
  { "device": "kr-vc-icn1", "url": "https://vc-icn1.corp.local", "username": "svc-monitor@vsphere.local",
    "passwordEnv": "VC_ICN1_PASSWORD", "caFile": "/etc/dvc/vmca-icn1.pem" }
]
```

- `device` 는 포탈에 등록한 vCenter 장비 이름입니다. 등록되지 않은 이름은 건너뜁니다.
- 비밀번호는 `passwordEnv`(환경 변수 이름)로 주는 것을 권장합니다. `password` 를 파일에 직접 쓸 수도 있지만 파일 권한을 600 으로 두세요.
  **자격증명은 이 파일에만 있고 중앙으로 가지 않습니다.**
- TLS 는 시스템 CA 또는 `caFile`(vCenter VMCA 루트 인증서 PEM — `https://<vcenter>/certs/download.zip`)로 검증합니다. 검증을 끄는 옵션은 없습니다.
- 계정은 읽기 전용 역할이면 충분합니다(호스트·VM·데이터스토어 속성 조회만 합니다).
- 결과: vCenter 장비에 전체 CPU·메모리 사용률(연결된 호스트 합)과 데이터스토어 사용률, 호스트·VM 수를 싣습니다.
  포탈에 **이름이 같은 ESXi 호스트 장비**가 있으면 호스트별 연결 상태·CPU·메모리 사용률도 싣습니다.
- 인증에 실패한 vCenter 는 계정 잠금을 피하려고 `VCENTERS_FILE` 을 고칠 때까지 다시 로그인하지 않습니다(상태는 '확인 불가').
- 끊긴 호스트의 사용률은 믿지 않고 빼며, 못 읽은 값은 0 이 아니라 빈 값으로 보냅니다.
- **성능 카운터**: 연결된 호스트마다 실시간(20초) 최신 표본으로 CPU 준비율(근사)·디스크 최대 지연·네트워크·패킷 드롭·벌룬·스왑 인·디스크 처리량을
  함께 보냅니다. 읽기 전용 계정이면 됩니다. 끄려면 항목에 `"perf": false`. 못 읽으면 기본 수집은 그대로 보내고 내용에 이유를 적습니다.
  실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).
- **데이터스토어별 용량**(엣지 0.4.0): vCenter 보고에 데이터스토어마다 이름·종류·용량·남은 양·씬 미할당·접근 가능·유지보수 상태를 함께 싣습니다.
  vCenter 장비의 디스크 사용률은 합계라 작은 데이터스토어 한 곳이 가득 차도 가려지므로, 중앙이 한 곳씩 판정합니다('데이터스토어 용량' 이벤트).
- **VM 목록**(엣지 0.4.0): VM 마다 이름·전원·호스트·vCPU·메모리·게스트 OS·IP·VMware Tools 상태·디스크 사용량·경보 상태·스냅숏(만든 시각)을 읽어
  `POST /api/agent/v1/vms` 로 따로 보냅니다. 목록이 바뀌었을 때나 `VM_REFRESH_MIN`(기본 60)분이 지났을 때만 보냅니다(디스크 사용량만 바뀐 것은 다시 보내지 않음).
  끄려면 항목에 `"vms": false`(그러면 VM 수만 셉니다). 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).

- **클러스터 N+1 여유**(엣지 0.5.0): 클러스터마다 이름·HA·승인 제어·DRS 설정과 소속 호스트(연결·유지보수·CPU/메모리 용량과 사용량)를 vCenter 보고에 싣습니다.
  설정은 30분마다(호스트 소속이 바뀌면 바로) 따로 읽어, 못 읽어도 기본 수집은 그대로 보냅니다. 끄려면 항목에 `"clusters": false`.
  실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).

- **vCenter 경보**(엣지 0.6.0): 데이터센터·클러스터·호스트·데이터스토어에 걸린 vCenter 경보(빨강·노랑, 경보 이름·대상·시작 시각·확인 여부)를 보고에 싣습니다.
  경보 이름은 1시간마다 다시 읽습니다. 못 읽어도 기본 수집은 그대로 보냅니다. 끄려면 항목에 `"alarms": false`. 실제 vCenter 로는 아직 시험하지 않았습니다.

- **ESXi 보안 구성**(엣지 0.13.0): 연결된 호스트마다 SSH(`TSM-SSH`)·ESXi Shell(`TSM`)·NTP 서비스(`ntpd`)의 실행 여부와 시작 정책, NTP 서버 목록, 잠금 모드를 읽어
  호스트 장비 보고의 `inventory` 에 싣습니다(vSphere `config.service.service` · `config.dateTimeInfo` · `config.lockdownMode`, 읽기 전용 계정이면 됩니다).
  30분마다(연결된 호스트가 바뀌면 바로) 읽고, 못 읽은 호스트·항목은 싣지 않습니다(중앙이 이전 값을 그대로 둡니다). 못 읽으면 기본 수집은 그대로 보내고 내용에 이유를 적습니다.
  끄려면 항목에 `"hostConfig": false`. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).
- **ESXi 고급 설정**(엣지 0.22.0): 보안 구성 가이드 항목 중 고급 설정으로만 보이는 원격 syslog(`Syslog.global.logHost`)·MOB(`Config.HostAgent.plugins.solo.enableMob`)·
  로그인 실패 계정 잠금(`Security.AccountLockFailures`)·ESXi Shell 유휴 종료(`UserVars.ESXiShellInteractiveTimeOut`)·자동 꺼짐(`UserVars.ESXiShellTimeOut`)을
  호스트의 `OptionManager.QueryOptions` 로 읽어 `inventory` 에 싣습니다(읽기 — 호스트 System.Read, 읽기 전용 계정이면 됩니다). 호스트마다 이름 다섯 번 호출이라
  한 수집에 16대까지, 30분 넘은 호스트부터 돌아가며 읽습니다. 없는 이름(옛 ESXi)은 그 값만 빼고, 권한 없음이면 그 vCenter 는 6시간 쉽니다.
  끄려면 항목에 `"hostAdvanced": false`(`"hostConfig": false` 면 함께 꺼짐). 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).
- **분산 포트그룹**(엣지 0.23.0): vCenter 의 `DistributedVirtualPortgroup` 이름·분산 스위치(`config.distributedVirtualSwitch` → 스위치 이름)·기본 포트 설정(`config.defaultPortConfig`)을
  읽어 VLAN(태그 하나 `VlanIdSpec` · 트렁크 범위 `TrunkVlanSpec` · 사설 VLAN `PvlanSpec`)과 보안 정책(무차별 모드·MAC 주소 변경·위조 전송 — `macManagementPolicy`(6.7+) 먼저,
  없으면 사용 중단 표시가 붙은 `securityPolicy`)을 vCenter 장비 보고의 `dvPortgroups` 로 보냅니다. VLAN 은 하위 형 속성이라 경로로 바로 집지 않고 기본 포트 설정을 통째로 읽습니다.
  업링크 포트그룹(태그 `SYSTEM/DVS.UPLINKPG`)은 뺍니다. 30분마다 읽고 읽은 회차에만 싣습니다(목록이 클 수 있어 매 보고에 되풀이하지 않음). 최대 2,000개.
  끄려면 항목에 `"dvPortgroups": false`. ESXi 에 직접 붙은 설정(`apiType` HostAgent)에서는 읽지 않습니다. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 SOAP 응답으로만 확인).

- **재부팅 필요·부팅 시각**(엣지 0.14.0): 연결된 호스트의 `summary.rebootRequired`(패치·구성이 재부팅 뒤 적용)와 `runtime.bootTime` 을 매 수집 호스트 장비 보고의 `inventory` 에 싣습니다.
  중앙은 부팅 시각이 바뀌면 재부팅으로 기록합니다. 따로 켤 설정은 없습니다. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 응답으로만 확인).

- **vCenter 어플라이언스 상태**(엣지 0.15.0): vSphere Automation REST(`/api`, vCenter 7.0U2 이상)로 어플라이언스 상태 색(시스템 전체·저장소·메모리·부하·스왑·DB 저장소·관리 서비스·업데이트 패키지 —
  `GET /api/appliance/health/*`)과 파일 백업(켜진 일정 수 `recovery/backup/schedules`, 마지막 작업·마지막 성공 `recovery/backup/job/details`)을 읽어 vCenter 장비 보고의 `appliance` 에 싣습니다.
  같은 계정·같은 TLS 설정으로 세션을 만들고(`POST /api/session`) 읽은 뒤 지웁니다 — GET 만 하고 vCenter 를 바꾸지 않습니다. 10분마다 읽습니다.
  읽기 전용 계정으로 어느 항목이 읽히는지는 vCenter 판·SSO 그룹에 따라 다를 수 있습니다(실제 vCenter 로 미검증) — 401·403 인 항목은 '권한 없음' 으로 보냅니다.
  세션 로그인이 401 이면 24시간, `/api` 가 없으면(404, 7.0U2 이전) 6시간, 그 밖의 오류는 30분 동안 다시 시도하지 않습니다(계정 잠금 방지). 끄려면 항목에 `"appliance": false`.

- **물리 NIC 링크·업링크**(엣지 0.16.0): ESXi 호스트마다 `config.network.pnic`(링크 속도 — 값이 없으면 링크 끊김)·`config.network.vswitch`·`config.network.proxySwitch`(업링크로 묶인 NIC)를
  10분에 한 번(연결된 호스트가 바뀌면 바로) 읽어 호스트 보고의 `nics` 에 싣습니다. 읽기만 합니다. 끄려면 항목에 `"hostNet": false`. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 응답으로만 확인).
  0.18.0 부터 `config.network.portgroup`(표준 포트그룹 이름·VLAN·스위치)도 같은 호출에 함께 읽어 `nics.portgroups` 로 싣습니다 — 중앙이 같은 클러스터 호스트끼리 비교합니다.
- **스토리지 경로(멀티패스)**(엣지 0.20.0): ESXi 호스트마다 `config.storageDevice.multipathInfo`(LUN 마다 경로 상태 active·standby·disabled·dead·unknown, 경로 이름 `vmhbaN:C:T:L`, 전송 방식 FC·FCoE·iSCSI·SAS·블록)를
  10분에 한 번(연결된 호스트가 바뀌면 바로) 읽어 호스트 보고의 `paths` 에 요약으로 싣습니다 — LUN 수·공유(FC·FCoE·iSCSI) LUN 수·공유인데 경로 하나뿐인 수·모든 경로 끊긴 LUN 수·일부 끊긴 LUN 수,
  그리고 끊기거나 꺼 둔 경로가 있는 LUN 만 32개까지(끊긴 경로 이름 4개씩). LUN 은 호스트당 1,024개까지 셉니다. 읽기만 합니다. 끄려면 항목에 `"hostStorage": false`.
  LUN 이 많은 호스트는 응답이 수백 KB 가 될 수 있습니다(그래서 10분 캐시). 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 응답으로만 확인).
- **하드웨어 센서(vCenter 경유)**(엣지 0.21.0): ESXi 호스트마다 `runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo`(IPMI 숫자 센서 — 상태 green·yellow·red·unknown, 값·단위·종류)와
  `runtime.healthSystemRuntime.hardwareStatusInfo`(메모리·CPU·저장 장치 요소 상태)를 10분에 한 번 읽어 호스트 보고의 `sensors` 에 싣습니다 — 상태별 수와 노랑·빨강 센서 24개·요소 16개만.
  vSphere 클라이언트 '하드웨어 상태' 탭과 같은 값이라 BMC(Redfish) 계정이 없어도 하드웨어 이상을 봅니다. 읽기만 합니다. 끄려면 항목에 `"hostSensors": false`. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 응답으로만 확인).

- **VM 네트워크**(엣지 0.17.0): VM 목록을 읽을 때 VM `network`(vNIC 이 붙은 포트그룹 참조)와 `Network` 개체 이름(표준·분산 포트그룹·NSX 네트워크)을 함께 읽어
  VM 마다 `networks`(이름, 10개까지)를 싣습니다. 따로 켤 설정은 없고 `"vms": false` 면 읽지 않습니다. 실제 vCenter 로는 아직 시험하지 않았습니다(가짜 응답으로만 확인).
- **VM 메모리 회수·디스크 통합·관리 연결**(엣지 0.19.0): 같은 VM 목록 호출에 `summary.quickStats.balloonedMemory`·`swappedMemory`(MB, 켜진 VM 만 `balloonMb`·`swapMb`),
  `runtime.consolidationNeeded`(`consolidate`), `runtime.connectionState`(`conn` — connected·disconnected·orphaned·inaccessible·invalid)를 더 읽습니다.
  벌룬·스왑 값은 VM 목록 해시에서 빼 조금씩 바뀔 때마다 다시 보내지 않습니다(1시간마다 다시 보낼 때 실림). 실제 vCenter 로는 시험하지 않았습니다(가짜 응답으로만).
- **VM 자원 제한**(엣지 0.24.0): 같은 VM 목록 호출에 `resourceConfig.memoryAllocation.limit`(MB → `memLimitMb`)·`resourceConfig.cpuAllocation.limit`(MHz → `cpuLimitMhz`)을
  더 읽습니다(-1 = 제한 없음, 못 읽으면 싣지 않음). 제한은 VM 목록 해시에 들어가 바꾸면 다음 회차에 다시 보냅니다. 실제 vCenter 로는 시험하지 않았습니다(가짜 응답으로만).

- **유지보수 모드**(엣지 0.7.0): ESXi 호스트 장비 보고에 `vcMaintenance`(vCenter `runtime.inMaintenanceMode`, 참/거짓)를 싣습니다. 못 읽은 호스트는 싣지 않습니다.
  중앙은 유지보수 모드인 동안 그 호스트의 알림을 보내지 않고(설정으로 끔), 오래 유지보수 모드인 호스트를 용량 화면에 보입니다. 따로 켤 설정은 없습니다.

- **클러스터 과할당**(엣지 0.8.0): 클러스터 호스트마다 물리 코어 수(`summary.hardware.numCpuCores`)를 `cores` 로 함께 싣습니다. 중앙은 VM 목록의 켜진 VM vCPU·메모리와
  맞춰 vCPU:pCPU 와 메모리 할당률을 계산합니다. 따로 켤 설정은 없습니다(0.7.0 이하 엣지는 코어가 없어 vCPU 비율이 '—').

- **VM 데이터스토어**(엣지 0.9.0): VM 목록에 VM 이 쓰는 데이터스토어 참조(`datastore` — `datastore-NN`, VM 당 16개까지)를 `datastores` 로 싣습니다.
  중앙은 데이터스토어 보고의 key 와 맞춰 컴퓨팅 › 서비스 상세의 '저장소' 열과 '가득 찬 데이터스토어에 있는 VM' 경고를 만듭니다(0.8.0 이하 엣지는 그 열이 비어 보임).

- **VM 사용률 표본**(엣지 0.10.0): VM 목록에 켜진 VM 의 그 순간 CPU·메모리 사용률을 `cpuPct`·`memPct` 로 싣습니다 — CPU 는 `summary.quickStats.overallCpuUsage`(MHz) ÷ (vCPU × 호스트 코어 MHz),
  메모리는 `summary.quickStats.guestMemoryUsage`(vCenter 가 추정한 활성 메모리) ÷ 설정 메모리. 사용률만 바뀐 것은 목록을 다시 보낼 이유로 치지 않으므로 1시간마다 한 표본입니다.
  중앙은 하루 최대·평균으로 모아 용량 화면 'VM 크기 맞추기' 를 만듭니다(0.9.0 이하 엣지는 표본이 없어 그 VM 은 판단하지 않음).

vCenter 에 없는 장비는 관리 주소 TCP 도달 여부로 판단합니다. 그 밖의 지표는 `METRICS_FILE` 로 넘길 수 있습니다.

## 서버 하드웨어 수집(Redfish)

`REDFISH_FILE` 예(Dell iDRAC · HPE iLO · Lenovo XCC · Supermicro 등 DMTF Redfish 를 지원하는 BMC):

```json
[
  { "device": "kr-esx-001", "url": "https://idrac-esx-001.corp.local", "username": "monitor", "passwordEnv": "IDRAC_PASSWORD", "caFile": "/etc/dvc/idrac-ca.pem" }
]
```

- 읽는 것: 전체 상태(HealthRollup) · 전원 상태 · 제조사/모델/시리얼/BIOS · BMC 펌웨어 · CPU 소켓 수·메모리 용량 ·
  온도 센서 · 팬 · 전원공급장치 · 소비 전력 · 스토리지 컨트롤러 · 디스크(최대 64개, 수명 % 가 있으면 함께).
- 흡기 온도(0.11.0+, `inletC`): `ThermalMetrics.TemperatureSummaryCelsius.Intake` 또는 `PhysicalContext: Intake` 센서. 둘 다 없으면 이름에 Inlet·Intake·Ambient 가 든 센서.
  '최고 온도'(`maxTempC`)는 CPU 같은 부품 온도가 대부분이라, 랙·항온항습 상태는 흡기 온도로 봅니다.
- 하드웨어 기록(0.12.0+, `logs`): BMC 이벤트 로그에서 경고·위험만 새것부터 10개(시각·심각도·글·MessageId·로그 이름). 읽는 로그는 이름으로 정해 둡니다 —
  iDRAC `Sel` · iLO `IML` · XCC `PlatformLog`·`StandardLog`·`ActiveLog` · OpenBMC `EventLog`. 수명 주기·감사 로그(`Lclog`·`AuditLog`·`IEL`)는 읽지 않습니다.
  항목 첫 쪽만 읽고, 항목이 링크뿐이면 BMC 가 `$expand` 를 지원할 때만 한 번 펼칩니다. 알려진 로그가 없거나 펼칠 수 없으면 `null`(중앙 화면에 카드를 띄우지 않음).
- 스키마 두 갈래를 모두 읽습니다. DMTF Redfish 2020.4 부터 Chassis 의 `Thermal`·`Power` 가 `ThermalSubsystem`·`PowerSubsystem`(+`EnvironmentMetrics`)으로
  바뀌었기 때문에, Chassis 에 새 링크가 있으면 새 방식, 없으면 옛 방식으로 읽습니다.
- 계정은 읽기 전용(iDRAC 'Read Only', iLO 'Login' 권한)이면 충분합니다. Basic 인증을 쓰고, 401/403 이면 계정 잠금을 피하려고 파일을 고칠 때까지 다시 시도하지 않습니다.
- 응답 안의 링크는 같은 BMC 의 `/redfish/v1` 경로만 따라갑니다. 리다이렉트는 따라가지 않습니다.
- 부속 하나를 못 읽어도 나머지는 보고하고 '일부 못 읽음' 으로 표시합니다. 전원이 꺼져 있으면(`PowerState: Off`) 장애로 보고합니다.
- 같은 장비가 vCenter(ESXi 호스트)로도 수집되면 상태·사용률은 vCenter 값을 쓰고 하드웨어 정보만 덧붙입니다.
- 실제 BMC 로는 아직 시험하지 않았습니다(가짜 BMC 로 두 스키마 방식을 시험).

## 스토리지 수집(Dell Unity · PowerStore REST)

`STORAGE_FILE` 예:

```json
[
  { "device": "kr-unity-01", "kind": "unity", "url": "https://unity01.corp.local", "username": "monitor", "passwordEnv": "UNITY_PASSWORD", "caFile": "/etc/dvc/unity-ca.pem" },
  { "device": "kr-ps-01", "kind": "powerstore", "url": "https://ps01.corp.local", "username": "monitor", "passwordEnv": "PS_PASSWORD" }
]
```

- Unity(Unisphere REST, `X-EMC-REST-CLIENT: true`): system(모델·시리얼·health) · systemCapacity(전체·사용) · pool(풀별 용량·health) ·
  storageProcessor(SP health) · installedSoftwareVersion(OS 버전). health 값 5·7 정상, 10·15 경고, 20 이상 심각, 0 은 '모름'.
- PowerStore(REST): 용량은 `POST /api/rest/metrics/generate`(`space_metrics_by_cluster`)로 뽑습니다. POST 에는 `login_session` 응답 헤더의
  `DELL-EMC-TOKEN` 을 싣습니다. 최신 점은 아직 집계 전이라 비어 있을 수 있어 하루 → 1시간 → 5분 간격 순으로 값이 있는 가장 최근 점을 씁니다.
  장비 전체 health 필드가 없어 미해결 경보(Critical → 심각, Major → 경고)로 상태를 정합니다. 풀 개념이 없어 풀 표는 비어 있습니다.
- 사용률은 `disk` 로도 보내므로 지표 추이·용량 예측·디스크 임계치가 그대로 적용됩니다. OS 버전은 구성 변경 추적에 들어갑니다.
- 계정은 읽기 전용(Unity 'Operator', PowerStore 'Operator')이면 충분합니다. 401/403 이면 파일을 고칠 때까지 다시 시도하지 않습니다.
- 실제 장비로는 아직 시험하지 않았습니다(벤더 API 문서 기준 + 가짜 서버로 시험). 응답 모양이 다르면 '일부 못 읽음' 으로 드러납니다.

## 네트워크 스위치 수집(Arista eAPI · Cisco NX-API)

`NETWORK_FILE` 예:

```json
[
  { "device": "kr-leaf-01", "kind": "arista", "url": "https://leaf01.corp.local", "username": "monitor", "passwordEnv": "EAPI_PASSWORD" },
  { "device": "kr-nx-01", "kind": "nxos", "url": "https://nx01.corp.local", "username": "monitor", "passwordEnv": "NXAPI_PASSWORD", "caFile": "/etc/dvc/nx-ca.pem" }
]
```

- 스위치 쪽 설정: Arista `management api http-commands` → `no shutdown`(HTTPS), Cisco `feature nxapi`. 읽기 전용 계정이면 충분합니다(show 명령만 씀).
- Arista: `show version`(모델·시리얼·OS·메모리) · `show interfaces status`(포트 상태) · `show interfaces counters errors` · `show system environment cooling/power/temperature`.
  eAPI 는 묶음 안 명령 하나가 실패하면 전체가 실패하므로 명령마다 따로 부르고, 못 읽은 것만 '일부 못 읽음' 으로 남깁니다.
- Cisco NX-OS: `show version` · `show system resources`(CPU = 100 − idle, 메모리) · `show interface brief` · `show interface counters errors`. 환경(팬·전원)은 아직 읽지 않습니다.
- 포트는 물리 포트(Ethernet·Management)만 셉니다: up · down(케이블 없음 등) · 관리자 끔 · err-disabled.
- 오류 카운터는 누적값이라 엣지가 직전 값을 기억해 **직전 수집 이후 증가분**만 보냅니다. 엣지를 다시 켠 첫 회와 카운터가 줄어든 경우(재부팅·clear)는 '모름'.
- 실제 스위치로는 아직 시험하지 않았습니다(벤더 API 문서 기준 + 가짜 서버로 시험).

## SNMP v2c 수집(UPS·방화벽·일반 스위치·서버)

전용 API 가 없는 장비는 `SNMP_FILE` 로 표준 MIB 만 읽습니다(벤더 MIB 는 읽지 않습니다).

```json
[
  { "device": "kr-fw-01", "host": "10.1.0.5", "communityEnv": "SNMP_COMMUNITY" },
  { "device": "kr-ups-01", "host": "10.1.0.9", "port": 161, "community": "읽기전용-커뮤니티" }
]
```

- `SNMPv2-MIB` 시스템 그룹(응답 = 정상, 업타임이 줄면 '재부팅 감지') · `HOST-RESOURCES-MIB` hrProcessorLoad(CPU 평균)·hrStorage(메모리 = RAM, 디스크 = 가장 찬 고정 디스크) · `IF-MIB` ifAdminStatus·ifOperStatus(관리자가 켠 포트의 up/down).
- 장비에는 **읽기 전용** 커뮤니티와 엣지 주소만 허용하는 ACL 을 두세요. 커뮤니티는 파일 대신 `communityEnv`(환경 변수 이름)로 줄 수 있습니다.
- v2c 는 커뮤니티가 틀려도 응답이 없어 '인증 실패' 와 '응답 없음' 을 구별하지 못합니다. 요청마다 2초 시한·한 번 재시도, 장비당 20초(`SNMP_DEADLINE_MS`).
- 값이 없는 표(예: 네트워크 장비의 hrStorage)는 '일부 못 읽음' 으로 남기고 그 칸은 비웁니다. vCenter·Redfish 결과가 있는 장비는 그쪽을 씁니다.
- 실제 장비로는 아직 시험하지 않았습니다(RFC 3416·1213·2790·2863 기준 + 같은 BER 로 만든 가짜 에이전트로 시험). SNMPv3 는 아직 없습니다.

## 서비스 점검(HTTP)

중앙 설정의 `checks`(장비 상세에서 법인 관리자·운영자가 추가한 URL)를 수집 주기마다 GET 으로 점검해 보고의 `checks` 에 싣습니다 —
`{ id, status, ms, error, keywordFound }`. 성공·실패 판정(기대 응답 코드·키워드)은 중앙이 합니다.
리디렉션은 따라가지 않고, 키워드는 본문 앞 256KB 에서만 찾으며, 본문 자체는 보내지 않습니다. 인증서는 기본 검증하고 점검에 `tlsVerify:false` 가 있으면 그 점검만 검증을 끕니다.

## TLS 인증서 점검

관리 주소로 TLS 핸드셰이크만 해서 서버 인증서의 만료일·CN·발급자·신뢰 여부를 읽어 보고에 싣습니다(데이터는 보내지 않음).
`TLS_CHECK=0` 끔 · `TLS_CHECK_HOURS`(기본 6) 장비별 점검 간격 · `TLS_TIMEOUT_MS`(기본 5000). 관리 포트가 TLS 가 아니면 '못 읽음' 으로만 남고 이벤트는 열리지 않습니다.
