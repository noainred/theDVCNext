// 데이터 저장소 — node:sqlite(동기 API). 모든 다건 쓰기는 tx() 로 묶는다(이벤트 루프 블로킹 최소화).
//
// 계층: 법인(corporations) 1 ─ N 데이터센터(datacenters) 1 ─ N 장비(devices)
//   · vCenter 도 장비의 한 종류(type='vcenter')다 — 한 법인에 데이터센터·vCenter 가 여러 개일 수 있다.
//   · 사용자(users)는 중앙에서만 만든다. 법인 소속은 memberships(사용자 × 법인 × 법인 역할)로 표현한다.
//   · 정책(policies)은 중앙이 내리고, 법인은 확인(policy_acks)만 한다.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS corporations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS datacenters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (corp_id, code)
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE RESTRICT,
  datacenter_id INTEGER NOT NULL REFERENCES datacenters(id) ON DELETE RESTRICT,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  mgmt_address TEXT NOT NULL DEFAULT '',
  vendor TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  serial TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  updated_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (corp_id, name)
);
CREATE INDEX IF NOT EXISTS idx_devices_dc ON devices(datacenter_id);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  global_role TEXT NOT NULL DEFAULT 'none',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memberships (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  PRIMARY KEY (user_id, corp_id)
);
CREATE INDEX IF NOT EXISTS idx_memberships_corp ON memberships(corp_id);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enforcement TEXT NOT NULL DEFAULT 'audit',
  rules TEXT NOT NULL DEFAULT '{}',
  target_all INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS policy_targets (
  policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  PRIMARY KEY (policy_id, corp_id)
);
CREATE TABLE IF NOT EXISTS policy_acks (
  policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  acked_by INTEGER,
  acked_at INTEGER NOT NULL,
  PRIMARY KEY (policy_id, corp_id)
);
CREATE TABLE IF NOT EXISTS edge_agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_report_at INTEGER,
  last_ip TEXT NOT NULL DEFAULT '',
  last_version TEXT NOT NULL DEFAULT '',
  last_summary TEXT NOT NULL DEFAULT '',
  UNIQUE (corp_id, name)
);
-- 장비별 '최신' 상태만 둔다(키별 최신값을 GROUP BY + MAX(ts) 로 만들지 않기 위해 최신 전용 표).
CREATE TABLE IF NOT EXISTS device_status (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  cpu REAL,
  memory REAL,
  disk REAL,
  detail TEXT NOT NULL DEFAULT '',
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  agent_id INTEGER,
  perf TEXT
);
CREATE INDEX IF NOT EXISTS idx_device_status_corp ON device_status(corp_id);
-- 지표 롤업 — 해상도(res 초)별 버킷에 합·표본 수·최대를 쌓는다. 못 읽은 값(null)은 표본으로 세지 않는다.
--   res 300(5분, 짧게 보관) · 3600(1시간, 길게 보관). 원본 시점 값은 두지 않는다(device_status 가 최신값).
CREATE TABLE IF NOT EXISTS metrics_rollup (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  res INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  corp_id INTEGER NOT NULL,
  cpu_sum REAL NOT NULL DEFAULT 0, cpu_n INTEGER NOT NULL DEFAULT 0, cpu_max REAL,
  mem_sum REAL NOT NULL DEFAULT 0, mem_n INTEGER NOT NULL DEFAULT 0, mem_max REAL,
  disk_sum REAL NOT NULL DEFAULT 0, disk_n INTEGER NOT NULL DEFAULT 0, disk_max REAL,
  up_n INTEGER NOT NULL DEFAULT 0, down_n INTEGER NOT NULL DEFAULT 0, unknown_n INTEGER NOT NULL DEFAULT 0,
  temp_sum REAL NOT NULL DEFAULT 0, temp_n INTEGER NOT NULL DEFAULT 0, temp_max REAL,
  power_sum REAL NOT NULL DEFAULT 0, power_n INTEGER NOT NULL DEFAULT 0, power_max REAL,
  rdy_sum REAL NOT NULL DEFAULT 0, rdy_n INTEGER NOT NULL DEFAULT 0, rdy_max REAL,
  lat_sum REAL NOT NULL DEFAULT 0, lat_n INTEGER NOT NULL DEFAULT 0, lat_max REAL,
  net_sum REAL NOT NULL DEFAULT 0, net_n INTEGER NOT NULL DEFAULT 0, net_max REAL,
  inlet_sum REAL NOT NULL DEFAULT 0, inlet_n INTEGER NOT NULL DEFAULT 0, inlet_max REAL,
  PRIMARY KEY (device_id, res, bucket)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_metrics_corp ON metrics_rollup(corp_id, res, bucket);
CREATE INDEX IF NOT EXISTS idx_metrics_prune ON metrics_rollup(res, bucket);
-- 묶음 지표 롤업 — (법인 · 데이터센터 · 장비 종류) 단위로 미리 합쳐 둔다(지표 탐색의 법인·데이터센터·종류별 보기가 장비 수와 무관하게 빠르게).
--   보고 때 metrics_rollup 과 같이 쌓는다(그때의 데이터센터·종류 기준 — 장비가 옮겨 가도 과거 칸은 그대로). 이 표를 만들기 전 기록은 없다.
CREATE TABLE IF NOT EXISTS metrics_group (
  res INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  corp_id INTEGER NOT NULL,
  datacenter_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  cpu_sum REAL NOT NULL DEFAULT 0, cpu_n INTEGER NOT NULL DEFAULT 0, cpu_max REAL,
  mem_sum REAL NOT NULL DEFAULT 0, mem_n INTEGER NOT NULL DEFAULT 0, mem_max REAL,
  disk_sum REAL NOT NULL DEFAULT 0, disk_n INTEGER NOT NULL DEFAULT 0, disk_max REAL,
  up_n INTEGER NOT NULL DEFAULT 0, down_n INTEGER NOT NULL DEFAULT 0, unknown_n INTEGER NOT NULL DEFAULT 0,
  temp_sum REAL NOT NULL DEFAULT 0, temp_n INTEGER NOT NULL DEFAULT 0, temp_max REAL,
  power_sum REAL NOT NULL DEFAULT 0, power_n INTEGER NOT NULL DEFAULT 0, power_max REAL,
  rdy_sum REAL NOT NULL DEFAULT 0, rdy_n INTEGER NOT NULL DEFAULT 0, rdy_max REAL,
  lat_sum REAL NOT NULL DEFAULT 0, lat_n INTEGER NOT NULL DEFAULT 0, lat_max REAL,
  net_sum REAL NOT NULL DEFAULT 0, net_n INTEGER NOT NULL DEFAULT 0, net_max REAL,
  inlet_sum REAL NOT NULL DEFAULT 0, inlet_n INTEGER NOT NULL DEFAULT 0, inlet_max REAL,
  PRIMARY KEY (res, bucket, corp_id, datacenter_id, type)
) WITHOUT ROWID;
-- 묶음 롤업의 좁은 판 — 같은 값을 종류를 합쳐(법인·데이터센터) / 데이터센터를 합쳐(종류·법인) 둔다.
-- 법인 30곳이면 칸마다 metrics_group 행이 수백 개라 법인·데이터센터·종류별 보기가 그만큼 읽는다 — 묶는 단위에 맞는 표를 읽게.
CREATE TABLE IF NOT EXISTS metrics_group_dc (
  res INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  corp_id INTEGER NOT NULL,
  datacenter_id INTEGER NOT NULL,
  cpu_sum REAL NOT NULL DEFAULT 0, cpu_n INTEGER NOT NULL DEFAULT 0, cpu_max REAL,
  mem_sum REAL NOT NULL DEFAULT 0, mem_n INTEGER NOT NULL DEFAULT 0, mem_max REAL,
  disk_sum REAL NOT NULL DEFAULT 0, disk_n INTEGER NOT NULL DEFAULT 0, disk_max REAL,
  up_n INTEGER NOT NULL DEFAULT 0, down_n INTEGER NOT NULL DEFAULT 0, unknown_n INTEGER NOT NULL DEFAULT 0,
  temp_sum REAL NOT NULL DEFAULT 0, temp_n INTEGER NOT NULL DEFAULT 0, temp_max REAL,
  power_sum REAL NOT NULL DEFAULT 0, power_n INTEGER NOT NULL DEFAULT 0, power_max REAL,
  rdy_sum REAL NOT NULL DEFAULT 0, rdy_n INTEGER NOT NULL DEFAULT 0, rdy_max REAL,
  lat_sum REAL NOT NULL DEFAULT 0, lat_n INTEGER NOT NULL DEFAULT 0, lat_max REAL,
  net_sum REAL NOT NULL DEFAULT 0, net_n INTEGER NOT NULL DEFAULT 0, net_max REAL,
  inlet_sum REAL NOT NULL DEFAULT 0, inlet_n INTEGER NOT NULL DEFAULT 0, inlet_max REAL,
  PRIMARY KEY (res, bucket, corp_id, datacenter_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS metrics_group_type (
  res INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  type TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  cpu_sum REAL NOT NULL DEFAULT 0, cpu_n INTEGER NOT NULL DEFAULT 0, cpu_max REAL,
  mem_sum REAL NOT NULL DEFAULT 0, mem_n INTEGER NOT NULL DEFAULT 0, mem_max REAL,
  disk_sum REAL NOT NULL DEFAULT 0, disk_n INTEGER NOT NULL DEFAULT 0, disk_max REAL,
  up_n INTEGER NOT NULL DEFAULT 0, down_n INTEGER NOT NULL DEFAULT 0, unknown_n INTEGER NOT NULL DEFAULT 0,
  temp_sum REAL NOT NULL DEFAULT 0, temp_n INTEGER NOT NULL DEFAULT 0, temp_max REAL,
  power_sum REAL NOT NULL DEFAULT 0, power_n INTEGER NOT NULL DEFAULT 0, power_max REAL,
  rdy_sum REAL NOT NULL DEFAULT 0, rdy_n INTEGER NOT NULL DEFAULT 0, rdy_max REAL,
  lat_sum REAL NOT NULL DEFAULT 0, lat_n INTEGER NOT NULL DEFAULT 0, lat_max REAL,
  net_sum REAL NOT NULL DEFAULT 0, net_n INTEGER NOT NULL DEFAULT 0, net_max REAL,
  inlet_sum REAL NOT NULL DEFAULT 0, inlet_n INTEGER NOT NULL DEFAULT 0, inlet_max REAL,
  PRIMARY KEY (res, bucket, type, corp_id)
) WITHOUT ROWID;
-- 묶음 감시 — 법인·데이터센터·종류별 묶음 지표(metrics_group)가 임계를 정한 시간 넘으면 알림. corp_id NULL = 전 법인(중앙 관리자).
CREATE TABLE IF NOT EXISTS group_monitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER REFERENCES corporations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  metric TEXT NOT NULL,
  by_kind TEXT NOT NULL,
  agg TEXT NOT NULL,
  op TEXT NOT NULL,
  threshold REAL NOT NULL,
  for_minutes INTEGER NOT NULL,
  type_filter TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 울리는 묶음만(복구되면 지운다). since = 넘기 시작한 칸, muted = 법인 전체 점검 시간 중에 열림(복구 알림도 없음).
CREATE TABLE IF NOT EXISTS group_monitor_states (
  monitor_id INTEGER NOT NULL REFERENCES group_monitors(id) ON DELETE CASCADE,
  group_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  since INTEGER NOT NULL,
  value REAL,
  peak REAL,
  muted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (monitor_id, group_key)
);
-- 서버 하드웨어(Redfish) 최신값 — 장비별 하나. data 는 정제된 JSON(부속 목록 포함).
CREATE TABLE IF NOT EXISTS device_hardware (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  health TEXT,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_hardware_corp ON device_hardware(corp_id);
-- 장애 이벤트 — 상태가 바뀐 순간(발생)과 돌아온 순간(복구). ended_at 이 NULL 이면 열린 이벤트.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  value REAL,
  threshold REAL,
  detail TEXT NOT NULL DEFAULT '',
  acked_by INTEGER,
  acked_at INTEGER,
  muted INTEGER NOT NULL DEFAULT 0
);
-- 사건(incident) — 같은 데이터센터에서 짧은 간격으로 이어 열린 이벤트 묶음. 알림 묶기와 장애 요약의 단위.
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  datacenter_id INTEGER,
  opened_at INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL,
  closed_at INTEGER,
  event_count INTEGER NOT NULL DEFAULT 0,
  notified_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_incidents_corp ON incidents(corp_id, closed_at);
-- 데이터스토어별 용량 — vCenter 보고에 실린 목록(보고마다 vCenter 단위로 통째 바꿈)과 날마다 가장 높은 사용률(120일, 추세용).
CREATE TABLE IF NOT EXISTS datastores (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ds_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT,
  capacity_gb REAL, free_gb REAL, uncommitted_gb REAL, used_pct REAL,
  accessible INTEGER,
  maintenance TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, ds_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_datastores_corp ON datastores(corp_id);
CREATE TABLE IF NOT EXISTS datastore_daily (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ds_key TEXT NOT NULL,
  day TEXT NOT NULL,
  used_pct REAL NOT NULL,
  PRIMARY KEY (vcenter_id, ds_key, day)
) WITHOUT ROWID;
-- 데이터스토어 가득 참 예측 — 인사이트 주기(10분)가 datastore_daily(최근 30일)로 다시 맞춘 직선. 법인 단위로 통째 바꾼다.
CREATE TABLE IF NOT EXISTS datastore_forecasts (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ds_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  current REAL NOT NULL, slope_per_day REAL NOT NULL, r2 REAL NOT NULL, days INTEGER NOT NULL,
  days_to_full REAL, last_day REAL NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, ds_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_datastore_forecasts_corp ON datastore_forecasts(corp_id);
-- 클러스터 N+1 — vCenter 보고에 실린 클러스터(보고마다 vCenter 단위로 통째 바꿈). 판단 결과(status·N+1 %)는 받을 때 계산해 둔다.
CREATE TABLE IF NOT EXISTS clusters (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  cl_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  ha INTEGER, admission INTEGER, drs INTEGER, drs_mode TEXT,
  host_count INTEGER NOT NULL, active_count INTEGER NOT NULL,
  cpu_pct REAL, cpu_n1 REAL, mem_pct REAL, mem_n1 REAL,
  status TEXT NOT NULL,
  hosts_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, cl_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_clusters_corp ON clusters(corp_id);
-- 클러스터 N+1 하루 최고값(KST 날짜) — 보고마다 그날 값과 큰 쪽을 남긴다(못 읽은 값은 덮지 않음). 120일 보관. 여유가 바닥나는 날 예측용.
CREATE TABLE IF NOT EXISTS cluster_daily (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  cl_key TEXT NOT NULL,
  day TEXT NOT NULL,
  cpu_n1 REAL, mem_n1 REAL,
  PRIMARY KEY (vcenter_id, cl_key, day)
) WITHOUT ROWID;
-- 클러스터 N+1 100% 예측 — 인사이트 주기(10분)가 cluster_daily(최근 30일)로 다시 맞춘 직선(CPU·메모리 중 먼저 닿는 쪽). 법인 단위로 통째 바꾼다.
CREATE TABLE IF NOT EXISTS cluster_forecasts (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  cl_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  resource TEXT NOT NULL,
  current REAL NOT NULL, slope_per_day REAL NOT NULL, r2 REAL NOT NULL, days INTEGER NOT NULL,
  days_to_full REAL NOT NULL, last_day REAL NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, cl_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_cluster_forecasts_corp ON cluster_forecasts(corp_id);
-- vCenter 경보 — vCenter 가 직접 띄운 경보(빨강·노랑). 보고마다 이번 목록에 없는 것은 지우고, 있던 것은 처음 본 시각을 지킨다.
CREATE TABLE IF NOT EXISTS vc_alarms (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  a_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  entity_type TEXT, entity TEXT, alarm TEXT NOT NULL,
  status TEXT NOT NULL,
  since INTEGER,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, a_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_vc_alarms_corp ON vc_alarms(corp_id, entity_type, entity);
-- vCenter 어플라이언스 상태(엣지 0.15.0+, REST /api/appliance) — vCenter 장비마다 마지막 보고 한 줄(appliance/appliance.js).
CREATE TABLE IF NOT EXISTS vcenter_appliance (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
-- 분산 포트그룹(엣지 0.23.0+, DistributedVirtualPortgroup 이름·분산 스위치·VLAN·보안 정책) — vCenter 장비마다 마지막으로 읽은 목록(hostnet/dvpg.js).
CREATE TABLE IF NOT EXISTS vcenter_dvpg (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  read_at INTEGER NOT NULL
);
-- ESXi 물리 NIC 링크·업링크(엣지 0.16.0+, config.network.pnic·vswitch·proxySwitch) — 호스트 장비마다 마지막 보고 한 줄(hostnet/nics.js).
CREATE TABLE IF NOT EXISTS host_nics (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
-- ESXi 스토리지 경로(멀티패스, 엣지 0.20.0+, config.storageDevice.multipathInfo 요약) — 호스트 장비마다 마지막 보고 한 줄(hoststor/paths.js).
CREATE TABLE IF NOT EXISTS host_paths (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
-- ESXi 하드웨어 센서(엣지 0.21.0+, vCenter runtime.healthSystemRuntime 요약) — 호스트 장비마다 마지막 보고 한 줄(hosthw/sensors.js).
CREATE TABLE IF NOT EXISTS host_sensors (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
-- BMC 하드웨어 기록에서 본 항목(엣지 0.12.0+ logs) — 장비·서명(BMC 시각|MessageId|글)마다 처음·마지막으로 본 때. 새 위험 기록 알림(hwlog/bmcNew.js)의 근거.
-- alert = 처음 볼 때 알림 대상이었는지(기준선·시각 모름·7일 넘은 기록은 0). 마지막으로 본 지 7일 지나면 지운다.
CREATE TABLE IF NOT EXISTS bmc_log_seen (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  sig TEXT NOT NULL,
  severity TEXT NOT NULL,
  at INTEGER,
  message TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  alert INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, sig)
);
CREATE INDEX IF NOT EXISTS idx_bmc_log_seen_last ON bmc_log_seen(last_seen_at);
-- BMC 기록 서명을 적기 시작한 장비 — 줄이 없으면 기준선(처음 받는 장비·이 기능이 생기기 전부터 기록을 받던 장비 모두). 7일 못 받으면 지우고 다시 기준선.
CREATE TABLE IF NOT EXISTS bmc_log_track (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  since INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);
-- vCenter 유지보수 모드 호스트 — 엣지가 ESXi 호스트 보고에 싣는 vcMaintenance. 참인 동안 처음 본 시각(since)을 지키고, 거짓이 오면 지운다.
CREATE TABLE IF NOT EXISTS host_maintenance (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  since INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
-- 가상 머신 목록 — 엣지가 vCenter 에서 읽어 보낸 VM(바뀌었을 때·1시간마다). vCenter 장비 단위로 통째 바꾼다(없어진 VM 은 지움).
-- power_since 는 전원 상태가 바뀌는 것을 본 시각(처음 본 VM 은 NULL — '처음 본 때부터' 로 센다).
CREATE TABLE IF NOT EXISTS vms (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  vm_key TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  power TEXT,
  power_since INTEGER,
  host_name TEXT,
  host_id INTEGER,
  cpu INTEGER, mem_mb INTEGER, guest_os TEXT, ip TEXT, tools TEXT, tools_version TEXT, committed_gb REAL, status TEXT,
  snapshots INTEGER NOT NULL DEFAULT 0,
  oldest_snapshot_at INTEGER,
  first_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vcenter_id, vm_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_vms_corp ON vms(corp_id, name);
CREATE INDEX IF NOT EXISTS idx_vms_host ON vms(host_id);
-- VM 변경 기록(vms/changes.js) — VM 목록을 받을 때 앞 목록과 비교. at = 안 때, since = 앞 목록을 받은 때. 90일 보관.
CREATE TABLE IF NOT EXISTS vm_changes (
  id INTEGER PRIMARY KEY,
  corp_id INTEGER NOT NULL,
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  vm_key TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  before TEXT,
  after TEXT,
  at INTEGER NOT NULL,
  since INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vm_changes_vm ON vm_changes(vcenter_id, vm_key, at);
CREATE INDEX IF NOT EXISTS idx_vm_changes_corp ON vm_changes(corp_id, at);
CREATE INDEX IF NOT EXISTS idx_vm_changes_at ON vm_changes(at);
-- VM 사용률 일별(KST 날짜) — 엣지 0.10.0 이 VM 목록에 싣는 그 순간 사용률 표본(켜진 VM, 보통 1시간에 하나)을 하루 최대·합으로 모은다. 40일 보관.
CREATE TABLE IF NOT EXISTS vm_usage_daily (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  vm_key TEXT NOT NULL,
  day TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  cpu_n INTEGER NOT NULL DEFAULT 0, cpu_max REAL, cpu_sum REAL NOT NULL DEFAULT 0,
  mem_n INTEGER NOT NULL DEFAULT 0, mem_max REAL, mem_sum REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (vcenter_id, vm_key, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_vm_usage_corp ON vm_usage_daily(corp_id, day);
CREATE INDEX IF NOT EXISTS idx_vm_usage_day ON vm_usage_daily(day);
CREATE TABLE IF NOT EXISTS vm_sync (
  vcenter_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  count INTEGER NOT NULL
);
-- 사건 메모 — 대응 중 남기는 진행 기록(무엇을 봤고 무엇을 하기로 했나). 사건 타임라인과 회고 초안에 실린다.
CREATE TABLE IF NOT EXISTS incident_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_notes_inc ON incident_notes(incident_id, created_at);
-- 인사이트(주기 계산 결과 — 최신 스냅숏). 이상 탐지: 같은 시간대 평소값(중앙값·MAD) 대비. 용량 예측: 최근 30일 선형 회귀.
CREATE TABLE IF NOT EXISTS device_anomalies (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  value REAL NOT NULL, expected REAL NOT NULL, lower REAL NOT NULL, upper REAL NOT NULL, score REAL NOT NULL,
  since INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, metric)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_anomalies_corp ON device_anomalies(corp_id);
CREATE TABLE IF NOT EXISTS device_forecasts (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  metric TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  current REAL NOT NULL, slope_per_day REAL NOT NULL, r2 REAL NOT NULL, days INTEGER NOT NULL,
  threshold REAL, days_to_threshold REAL, days_to_full REAL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, metric)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_forecasts_corp ON device_forecasts(corp_id);
-- 조치 기록 — 이벤트에 남긴 '무엇을 했고 무엇이 원인이었나'. 이벤트가 정리(prune)돼도 지식으로 남도록 이벤트에 묶지 않는다.
CREATE TABLE IF NOT EXISTS event_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  event_id INTEGER,
  device_id INTEGER REFERENCES devices(id) ON DELETE SET NULL,
  device_name TEXT NOT NULL,
  device_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_notes_kind ON event_notes(kind, device_type, created_at);
CREATE INDEX IF NOT EXISTS idx_event_notes_event ON event_notes(event_id);
CREATE INDEX IF NOT EXISTS idx_event_notes_device ON event_notes(device_id, created_at);
-- 운영 가이드 — 중앙(corp_id NULL, 전 법인) 또는 법인이 등록한 이벤트별 대응 절차.
CREATE TABLE IF NOT EXISTS runbooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER REFERENCES corporations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT '',
  tag_filter TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  steps TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
-- 지속 시간(forMinutes) 대기 — 조건이 처음 보인 시각. 시간이 차면 이벤트로 옮기고 지운다.
CREATE TABLE IF NOT EXISTS pending_conditions (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  since INTEGER NOT NULL,
  value REAL,
  PRIMARY KEY (device_id, kind)
) WITHOUT ROWID;
-- 점검 시간(무음) — 법인 전체 · 태그 범위 · 장비 하나. 이벤트는 남기되 알림은 보내지 않는다.
CREATE TABLE IF NOT EXISTS downtimes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  device_id INTEGER REFERENCES devices(id) ON DELETE CASCADE,
  tag_filter TEXT NOT NULL DEFAULT '',
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by INTEGER,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downtimes_corp ON downtimes(corp_id, ends_at);
CREATE TABLE IF NOT EXISTS downtime_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  device_id INTEGER REFERENCES devices(id) ON DELETE CASCADE,
  tag_filter TEXT NOT NULL DEFAULT '',
  weekdays TEXT NOT NULL,
  start_minute INTEGER NOT NULL,
  duration_minutes INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downtime_schedules_corp ON downtime_schedules(corp_id);
-- 당번(on-call) 순번 — 법인마다 하나. members 는 순서대로 쉼표로 이은 사용자 id. anchor_date(현지 YYYY-MM-DD)의 handoff_minute 에 첫 사람이 시작.
CREATE TABLE IF NOT EXISTS oncall_rotations (
  corp_id INTEGER PRIMARY KEY REFERENCES corporations(id) ON DELETE CASCADE,
  members TEXT NOT NULL,
  shift_days INTEGER NOT NULL,
  handoff_minute INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  anchor_date TEXT NOT NULL,
  auto_assign INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
-- 당번 대신 서기(휴가·교대) — 기간 동안 순번보다 우선.
CREATE TABLE IF NOT EXISTS oncall_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oncall_overrides_corp ON oncall_overrides(corp_id, ends_at);
CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id, ended_at);
CREATE INDEX IF NOT EXISTS idx_events_corp ON events(corp_id, started_at);
CREATE INDEX IF NOT EXISTS idx_events_ended ON events(ended_at);
-- 알림 채널(중앙 관리) · 대상 법인 · 발송 대기열
CREATE TABLE IF NOT EXISTS notify_channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  format TEXT NOT NULL DEFAULT 'generic',
  url TEXT NOT NULL,
  target_all INTEGER NOT NULL DEFAULT 1,
  kinds TEXT NOT NULL DEFAULT '[]',
  on_open INTEGER NOT NULL DEFAULT 1,
  on_close INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notify_targets (
  channel_id INTEGER NOT NULL REFERENCES notify_channels(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, corp_id)
);
CREATE TABLE IF NOT EXISTS notify_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id INTEGER NOT NULL REFERENCES notify_channels(id) ON DELETE CASCADE,
  event_id INTEGER,
  phase TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON notify_outbox(status, next_at);
CREATE INDEX IF NOT EXISTS idx_outbox_created ON notify_outbox(created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_channel ON notify_outbox(channel_id, status, id);
CREATE INDEX IF NOT EXISTS idx_outbox_channel_sent ON notify_outbox(channel_id, status, sent_at);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id INTEGER,
  username TEXT NOT NULL DEFAULT '',
  corp_id INTEGER,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_corp_target ON audit_log(corp_id, target, ts);
CREATE TABLE IF NOT EXISTS device_tls (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  not_after INTEGER,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_tls_corp ON device_tls(corp_id);
CREATE TABLE IF NOT EXISTS device_storage (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_storage_corp ON device_storage(corp_id);
CREATE TABLE IF NOT EXISTS device_network (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_network_corp ON device_network(corp_id);
CREATE TABLE IF NOT EXISTS device_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  from_corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  to_corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  to_datacenter_id INTEGER,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  requested_by INTEGER,
  requested_at INTEGER NOT NULL,
  decided_by INTEGER,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS violation_states (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  policy_ids TEXT NOT NULL,
  since INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_violation_states_corp ON violation_states(corp_id);
CREATE TABLE IF NOT EXISTS violation_corps (
  corp_id INTEGER PRIMARY KEY REFERENCES corporations(id) ON DELETE CASCADE,
  initialized_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_transfer_pending ON device_transfers(device_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_transfer_from ON device_transfers(from_corp_id, requested_at);
CREATE INDEX IF NOT EXISTS idx_transfer_to ON device_transfers(to_corp_id, requested_at);
CREATE TABLE IF NOT EXISTS device_config (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_config_corp ON device_config(corp_id);
CREATE TABLE IF NOT EXISTS config_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT
);
CREATE INDEX IF NOT EXISTS idx_config_changes_corp_ts ON config_changes(corp_id, ts);
CREATE INDEX IF NOT EXISTS idx_config_changes_device ON config_changes(device_id, ts);
CREATE INDEX IF NOT EXISTS idx_config_changes_ts ON config_changes(ts);
CREATE TABLE IF NOT EXISTS slos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER REFERENCES corporations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target REAL NOT NULL,
  window_days INTEGER NOT NULL,
  device_types TEXT NOT NULL DEFAULT '[]',
  tag_filter TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slo_states (
  slo_id INTEGER NOT NULL REFERENCES slos(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (slo_id, corp_id)
);
CREATE TABLE IF NOT EXISTS event_escalations (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES notify_channels(id) ON DELETE CASCADE,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, channel_id)
);
CREATE TABLE IF NOT EXISTS http_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  expect_status TEXT NOT NULL DEFAULT '200-399',
  keyword TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 10000,
  tls_verify INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE (device_id, name)
);
CREATE TABLE IF NOT EXISTS check_status (
  check_id INTEGER PRIMARY KEY REFERENCES http_checks(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER,
  ms INTEGER,
  error TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  observed_at INTEGER NOT NULL,
  since INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_check_status_device ON check_status(device_id);
CREATE TABLE IF NOT EXISTS check_hourly (
  check_id INTEGER NOT NULL REFERENCES http_checks(id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  ok_n INTEGER NOT NULL DEFAULT 0,
  fail_n INTEGER NOT NULL DEFAULT 0,
  ms_sum REAL NOT NULL DEFAULT 0,
  ms_n INTEGER NOT NULL DEFAULT 0,
  ms_max REAL,
  PRIMARY KEY (check_id, hour)
);
CREATE INDEX IF NOT EXISTS idx_check_hourly_hour ON check_hourly(hour);
-- 벤더 보증 자동 조회 결과(중앙 설정으로 켰을 때만). status: ok · notfound · error. 법인이 적은 warranty_until 이 우선.
CREATE TABLE IF NOT EXISTS device_warranty (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  vendor TEXT NOT NULL,
  serial TEXT NOT NULL,
  end_date TEXT NOT NULL DEFAULT '',
  service_level TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  checked_at INTEGER NOT NULL
);
-- 수집 연결 시험 요청·결과 — 법인 관리자·운영자가 요청, 그 법인 엣지가 가져가 실행. result = { steps:[…], cause }.
CREATE TABLE IF NOT EXISTS conn_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  requested_by INTEGER,
  requested_at INTEGER NOT NULL,
  picked_at INTEGER,
  agent_id INTEGER,
  finished_at INTEGER,
  result TEXT
);
CREATE INDEX IF NOT EXISTS idx_conn_tests_device ON conn_tests(device_id, id);
CREATE INDEX IF NOT EXISTS idx_conn_tests_corp_open ON conn_tests(corp_id, finished_at);
-- 읽기 전용 API 키 — 해시만 저장. corp_ids NULL = 전 법인, 아니면 JSON 배열.
CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  corp_ids TEXT,
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_ip TEXT NOT NULL DEFAULT ''
);
-- 저장한 보기(즐겨찾기) — 사용자 개인, 앱 안 경로만.
CREATE TABLE IF NOT EXISTS saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hash TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_views_user ON saved_views(user_id, position);
-- 사용자 정의 대시보드 — 사용자 개인. 위젯은 JSON(장비 id·법인 id 만). 볼 때마다 범위를 다시 판정한다.
CREATE TABLE IF NOT EXISTS dashboards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  widgets TEXT NOT NULL DEFAULT '[]',
  range TEXT NOT NULL DEFAULT '24h',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dashboards_user ON dashboards(user_id, id);
-- syslog 요약(엣지가 패턴·수만 보냄).
CREATE TABLE IF NOT EXISTS log_hourly (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  crit INTEGER NOT NULL DEFAULT 0, err INTEGER NOT NULL DEFAULT 0, warn INTEGER NOT NULL DEFAULT 0, other INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, hour)
);
CREATE INDEX IF NOT EXISTS idx_log_hourly_hour ON log_hourly(hour);
CREATE TABLE IF NOT EXISTS log_patterns (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  hash TEXT NOT NULL,
  pattern TEXT NOT NULL,
  severity INTEGER NOT NULL,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_log_patterns_last ON log_patterns(last_at);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER
);
CREATE TABLE IF NOT EXISTS version_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  field TEXT NOT NULL,
  minimum TEXT NOT NULL,
  device_type TEXT NOT NULL DEFAULT '',
  vendor TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  tag_filter TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER
);

-- 서비스 — 여러 VM·물리 장비를 한 업무 단위로 묶는다(법인 단위). 소속 판정 순서: 직접 지정(service_pins) → VM 이름 패턴(가장 긴 글자 수가 이김).
-- 물리 장비는 태그 service:<key> 로 들어온다(태그가 여럿이면 여러 서비스).
CREATE TABLE IF NOT EXISTS services (
  id INTEGER PRIMARY KEY,
  corp_id INTEGER NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  tier INTEGER NOT NULL DEFAULT 2,
  owner TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  vm_patterns TEXT NOT NULL DEFAULT '[]',
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (corp_id, key)
);
-- 직접 지정 VM — VM 하나는 서비스 하나에만. VM 이 없어져도 남겨 둔다(다시 나타나면 그대로 소속).
CREATE TABLE IF NOT EXISTS service_pins (
  vcenter_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  vm_key TEXT NOT NULL,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (vcenter_id, vm_key)
);
CREATE INDEX IF NOT EXISTS idx_service_pins_service ON service_pins(service_id);
-- 서비스 의존 — service_id 가 depends_on_id 를 쓴다(같은 법인 안, 고리 없음 — 쓰기 때 검사). 상위 문제는 하위에 '주의' 로 번진다.
CREATE TABLE IF NOT EXISTS service_deps (
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  PRIMARY KEY (service_id, depends_on_id)
);
CREATE INDEX IF NOT EXISTS idx_service_deps_up ON service_deps(depends_on_id);
CREATE INDEX IF NOT EXISTS idx_service_deps_corp ON service_deps(corp_id);
-- 서비스 상태 기록 — 같은 상태(와 같은 점검 표시)가 이어지면 end_at 만 늘린다(5분 판정). 구간 사이 빈 틈 = 기록 없음. 30일 보관. maint 열은 아래 이전 단계에서 더한다.
CREATE TABLE IF NOT EXISTS service_status_seg (
  id INTEGER PRIMARY KEY,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  corp_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_service_seg_service ON service_status_seg(service_id, start_at);
CREATE INDEX IF NOT EXISTS idx_service_seg_end ON service_status_seg(end_at);
-- 서비스 크기 일별(KST 날짜) — 5분 판정 때 그날 줄을 마지막 값으로 덮어쓴다. 400일 보관.
CREATE TABLE IF NOT EXISTS service_daily (
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  corp_id INTEGER NOT NULL,
  vms INTEGER NOT NULL, vms_on INTEGER NOT NULL, vcpu_on INTEGER NOT NULL, mem_gb_on INTEGER NOT NULL,
  devices INTEGER NOT NULL, hosts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (service_id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_service_daily_day ON service_daily(day);
`;

export function openDb(file = ':memory:') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** 좁은 묶음 롤업(metrics_group_dc·_type)이 비어 있고 metrics_group 에 값이 있으면 한 번 채운다(이 표가 생기기 전 기간). */
function backfillGroupViews(db) {
  if (db.prepare('SELECT 1 FROM metrics_group_dc LIMIT 1').get() || db.prepare('SELECT 1 FROM metrics_group_type LIMIT 1').get()) return;
  if (!db.prepare('SELECT 1 FROM metrics_group LIMIT 1').get()) return;
  const valCols = ['cpu_sum', 'cpu_n', 'cpu_max', 'mem_sum', 'mem_n', 'mem_max', 'disk_sum', 'disk_n', 'disk_max', 'up_n', 'down_n', 'unknown_n',
    ...['temp', 'power', 'rdy', 'lat', 'net', 'inlet'].flatMap((c) => [`${c}_sum`, `${c}_n`, `${c}_max`])];
  const agg = valCols.map((c) => (c.endsWith('_max') ? `MAX(${c})` : `SUM(${c})`)).join(', ');
  db.exec('BEGIN');
  try {
    db.exec(`INSERT INTO metrics_group_dc (res, bucket, corp_id, datacenter_id, ${valCols.join(', ')}) SELECT res, bucket, corp_id, datacenter_id, ${agg} FROM metrics_group GROUP BY res, bucket, corp_id, datacenter_id`);
    db.exec(`INSERT INTO metrics_group_type (res, bucket, type, corp_id, ${valCols.join(', ')}) SELECT res, bucket, type, corp_id, ${agg} FROM metrics_group GROUP BY res, bucket, type, corp_id`);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** 이미 만들어진 DB 에 나중에 생긴 열을 더한다(CREATE IF NOT EXISTS 는 열을 더하지 않는다). */
function migrate(db) {
  const has = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  // 흡기 온도(°C) — 롤업 네 표 모두. 좁은 판 채우기(backfillGroupViews)가 이 열을 읽으므로 그보다 먼저.
  for (const t of ['metrics_rollup', 'metrics_group', 'metrics_group_dc', 'metrics_group_type']) {
    if (!has(t, 'inlet_sum')) db.exec(`ALTER TABLE ${t} ADD COLUMN inlet_sum REAL NOT NULL DEFAULT 0; ALTER TABLE ${t} ADD COLUMN inlet_n INTEGER NOT NULL DEFAULT 0; ALTER TABLE ${t} ADD COLUMN inlet_max REAL;`);
  }
  backfillGroupViews(db);
  if (!has('devices', 'tags')) db.exec("ALTER TABLE devices ADD COLUMN tags TEXT NOT NULL DEFAULT ''");
  // 수명 주기 — 보증 만료일·EOL(단종·지원 종료)일, 'YYYY-MM-DD' 또는 ''(모름).
  if (!has('devices', 'warranty_until')) db.exec("ALTER TABLE devices ADD COLUMN warranty_until TEXT NOT NULL DEFAULT ''");
  if (!has('devices', 'eol_date')) db.exec("ALTER TABLE devices ADD COLUMN eol_date TEXT NOT NULL DEFAULT ''");
  if (!has('device_status', 'perf')) db.exec('ALTER TABLE device_status ADD COLUMN perf TEXT');
  if (!has('metrics_rollup', 'rdy_sum')) {
    for (const p of ['rdy', 'lat', 'net']) {
      db.exec(`ALTER TABLE metrics_rollup ADD COLUMN ${p}_sum REAL NOT NULL DEFAULT 0; ALTER TABLE metrics_rollup ADD COLUMN ${p}_n INTEGER NOT NULL DEFAULT 0; ALTER TABLE metrics_rollup ADD COLUMN ${p}_max REAL;`);
    }
  }
  if (!has('metrics_rollup', 'temp_sum')) {
    db.exec(`ALTER TABLE metrics_rollup ADD COLUMN temp_sum REAL NOT NULL DEFAULT 0; ALTER TABLE metrics_rollup ADD COLUMN temp_n INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE metrics_rollup ADD COLUMN temp_max REAL; ALTER TABLE metrics_rollup ADD COLUMN power_sum REAL NOT NULL DEFAULT 0;
      ALTER TABLE metrics_rollup ADD COLUMN power_n INTEGER NOT NULL DEFAULT 0; ALTER TABLE metrics_rollup ADD COLUMN power_max REAL;`);
  }
  if (!has('vms', 'ds_keys')) db.exec('ALTER TABLE vms ADD COLUMN ds_keys TEXT'); // VM 이 쓰는 데이터스토어 참조(공백 구분, null = 모름)
  // 마지막 목록의 그 순간 사용률(엣지 0.10.0+, 켜진 VM 만, null = 모름)
  if (!has('vms', 'cpu_pct')) db.exec('ALTER TABLE vms ADD COLUMN cpu_pct REAL; ALTER TABLE vms ADD COLUMN mem_pct REAL;');
  // 붙은 네트워크(포트그룹) 이름 — 엣지 0.17.0+, JSON 배열 글(null = 모름)
  if (!has('vms', 'nets')) db.exec('ALTER TABLE vms ADD COLUMN nets TEXT');
  // 메모리 회수(벌룬·스왑 MB, 켜진 VM)·디스크 통합 필요·관리 연결 상태 — 엣지 0.19.0+(vms/vms.js 점검 항목 memReclaim·consolidate·conn)
  if (!has('vms', 'balloon_mb')) db.exec('ALTER TABLE vms ADD COLUMN balloon_mb INTEGER; ALTER TABLE vms ADD COLUMN swap_mb INTEGER; ALTER TABLE vms ADD COLUMN consolidate INTEGER; ALTER TABLE vms ADD COLUMN conn TEXT;');
  // 자원 제한(limit) — 메모리 MB·CPU MHz, -1 = 없음 — 엣지 0.24.0+(vms/vms.js 점검 항목 limit)
  if (!has('vms', 'mem_limit_mb')) db.exec('ALTER TABLE vms ADD COLUMN mem_limit_mb INTEGER; ALTER TABLE vms ADD COLUMN cpu_limit_mhz INTEGER;');
  // 서비스 알림 — off · bad(문제일 때) · warn(주의부터). alert_open_at = 알림을 연 시각(닫으면 null — 재시작해도 다시 열지 않게).
  if (!has('services', 'alert_level')) db.exec("ALTER TABLE services ADD COLUMN alert_level TEXT NOT NULL DEFAULT 'off'");
  if (!has('services', 'alert_open_at')) db.exec('ALTER TABLE services ADD COLUMN alert_open_at INTEGER');
  // 서비스 SLO — 가용성 목표(%, null = 없음)·기간(7·14·30일). 계산은 상태 기록(service_status_seg)으로 조회 때 한다.
  if (!has('services', 'slo_target')) db.exec('ALTER TABLE services ADD COLUMN slo_target REAL');
  if (!has('services', 'slo_days')) db.exec('ALTER TABLE services ADD COLUMN slo_days INTEGER NOT NULL DEFAULT 30');
  // 서비스 SLO 마지막 판정(알림용 — 바뀔 때만 적음, 목표를 바꾸면 비움)
  if (!has('services', 'slo_status')) db.exec('ALTER TABLE services ADD COLUMN slo_status TEXT');
  if (!has('services', 'slo_since')) db.exec('ALTER TABLE services ADD COLUMN slo_since INTEGER');
  // 서비스 상태 기록 구간에 점검 표시(1 = 그 동안 서비스에 점검 시간이 걸려 있었음 — SLO·가용률에서 뺀다, service/maint.js)
  if (!has('service_status_seg', 'maint')) db.exec('ALTER TABLE service_status_seg ADD COLUMN maint INTEGER NOT NULL DEFAULT 0');
  if (!has('events', 'muted')) db.exec('ALTER TABLE events ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
  if (!has('events', 'incident_id')) db.exec('ALTER TABLE events ADD COLUMN incident_id INTEGER');
  if (!has('events', 'flapping')) db.exec('ALTER TABLE events ADD COLUMN flapping INTEGER NOT NULL DEFAULT 0');
  if (!has('events', 'suppressed_by')) db.exec('ALTER TABLE events ADD COLUMN suppressed_by INTEGER');
  if (!has('devices', 'upstream_id')) db.exec('ALTER TABLE devices ADD COLUMN upstream_id INTEGER');
  if (!has('downtimes', 'include_downstream')) db.exec('ALTER TABLE downtimes ADD COLUMN include_downstream INTEGER NOT NULL DEFAULT 0');
  if (!has('downtime_schedules', 'include_downstream')) db.exec('ALTER TABLE downtime_schedules ADD COLUMN include_downstream INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_devices_upstream ON devices(upstream_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_incident ON events(incident_id)');
  if (!has('users', 'totp_enabled')) {
    // OTP 비밀은 secretBox 로 암호화해 둔다. pending = 등록 중(아직 코드 확인 전) 비밀. last_step = 마지막으로 받은 시간 단계(재사용 차단).
    db.exec(`ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0; ALTER TABLE users ADD COLUMN totp_secret_enc TEXT;
      ALTER TABLE users ADD COLUMN totp_pending_enc TEXT; ALTER TABLE users ADD COLUMN totp_last_step INTEGER;`);
  }
  if (!has('notify_channels', 'group_incidents')) db.exec('ALTER TABLE notify_channels ADD COLUMN group_incidents INTEGER NOT NULL DEFAULT 1');
  if (!has('incidents', 'assignee_id')) db.exec('ALTER TABLE incidents ADD COLUMN assignee_id INTEGER; ALTER TABLE incidents ADD COLUMN assigned_at INTEGER;');
  if (!has('notify_channels', 'tag_filter')) db.exec("ALTER TABLE notify_channels ADD COLUMN tag_filter TEXT NOT NULL DEFAULT ''");
  if (!has('notify_channels', 'escalate_min')) db.exec('ALTER TABLE notify_channels ADD COLUMN escalate_min INTEGER NOT NULL DEFAULT 0');
  // 엣지 끊김 알림을 보냈는가(1) — 다시 연결되면 복구 알림 후 0.
  if (!has('edge_agents', 'offline_notified')) db.exec('ALTER TABLE edge_agents ADD COLUMN offline_notified INTEGER NOT NULL DEFAULT 0');
  if (!has('sessions', 'last_seen_at')) {
    db.exec("ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER; ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT ''; ALTER TABLE sessions ADD COLUMN ua TEXT NOT NULL DEFAULT ''");
  }
  if (!has('notify_channels', 'rate_per_min')) db.exec('ALTER TABLE notify_channels ADD COLUMN rate_per_min INTEGER NOT NULL DEFAULT 20');
  // 아침 요약 — 현지 시각(자정부터 분, -1 = 끔) · 시간대 · 마지막으로 보낸 현지 날짜.
  if (!has('notify_channels', 'daily_minute')) {
    db.exec("ALTER TABLE notify_channels ADD COLUMN daily_minute INTEGER NOT NULL DEFAULT -1; ALTER TABLE notify_channels ADD COLUMN daily_tz TEXT NOT NULL DEFAULT 'Asia/Seoul'; ALTER TABLE notify_channels ADD COLUMN daily_last TEXT;");
  }
}

/** fn 을 하나의 트랜잭션으로 실행한다. 던지면 ROLLBACK. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const now = () => Date.now();
