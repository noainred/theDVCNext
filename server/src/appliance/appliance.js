// vCenter 어플라이언스 상태 — 엣지(0.15.0+)가 vSphere Automation REST(/api/appliance/health/*, recovery/backup)로 읽어 보낸 것을 vCenter 장비마다 한 줄 보관한다.
//
//   상태 색(vCenter 관리 화면과 같다): green 정상 · yellow 경고 · orange 성능 저하 · red 심각 · gray 모름.
//   이벤트(kind 'appliance', vCenter 장비): 저장소·메모리·부하·스왑·DB 저장소·관리 서비스 중 주황·빨강이 하나라도 있거나 시스템 전체가 빨강이면 열림
//   (값 = 걸린 항목 수, 내용 = '저장소 빨강 · 메모리 주황'). 시스템 전체 주황은 '업데이트 있음'(software-packages)만으로도 될 수 있어 이벤트에 넣지 않는다.
//   모두 읽었고 걸린 것이 없으면 닫힘. 상태를 못 읽은 보고(오류·권한 없음·끔)는 판단하지 않는다.
//   파일 백업은 이벤트가 아니라 '볼 것' 줄 — 마지막 작업 실패(주의) · 마지막 성공이 BACKUP_STALE_DAYS 넘음(주의) · 켜진 일정 없음(참고).
//   판정은 이 파일 하나 — 이벤트·가상화 화면·물리 서버(아님)·질문이 같이 쓴다. 못 읽은 값은 null(정상도 문제도 아님).
export const HEALTH_KEYS = ['system', 'storage', 'mem', 'load', 'swap', 'databaseStorage', 'applmgmt', 'softwarePackages'];
export const HEALTH_LABEL = { system: '시스템 전체', storage: '저장소', mem: '메모리', load: '부하(CPU)', swap: '스왑', databaseStorage: 'DB 저장소', applmgmt: '관리 서비스', softwarePackages: '업데이트 패키지' };
export const COLOR_LABEL = { green: '정상', yellow: '경고', orange: '성능 저하', red: '심각', gray: '모름' };
const COLOR_SHORT = { orange: '주황', red: '빨강' };
const EVENT_KEYS = ['storage', 'mem', 'load', 'swap', 'databaseStorage', 'applmgmt'];
const HEALTH = new Set(Object.keys(COLOR_LABEL));
const JOB_STATUS = new Set(['PENDING', 'RUNNING', 'BLOCKED', 'SUCCEEDED', 'FAILED']);
const JOB_TYPE = new Set(['SCHEDULED', 'MANUAL']);
export const BACKUP_STALE_DAYS = 7;
const DAY = 86400000;
const MIN_TIME = Date.UTC(2015, 0, 1);

const timeOk = (v, receivedAt) => (typeof v === 'number' && Number.isFinite(v) && v >= MIN_TIME && v <= receivedAt + 300000 ? Math.min(Math.round(v), receivedAt) : null);

/** 엣지 보고 정제 — 객체만·아는 필드만·색은 다섯 가지만·시각은 받은 시각을 넘지 못함. 형식이 다르면 null(판단 안 함). */
export function sanitizeAppliance(a, receivedAt = Date.now()) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  const h = a.health && typeof a.health === 'object' && !Array.isArray(a.health) ? a.health : null;
  const health = h ? Object.fromEntries(HEALTH_KEYS.map((k) => [k, Object.hasOwn(h, k) && HEALTH.has(h[k]) ? h[k] : null])) : null;
  const b = a.backup && typeof a.backup === 'object' && !Array.isArray(a.backup) ? a.backup : null;
  const last = b?.last && typeof b.last === 'object' && !Array.isArray(b.last) ? {
    status: JOB_STATUS.has(b.last.status) ? b.last.status : null, type: JOB_TYPE.has(b.last.type) ? b.last.type : null,
    startAt: timeOk(b.last.startAt, receivedAt), endAt: timeOk(b.last.endAt, receivedAt),
  } : null;
  const backup = b ? {
    schedules: Number.isInteger(b.schedules) && b.schedules >= 0 && b.schedules <= 1000 ? b.schedules : null,
    last, lastSuccessAt: timeOk(b.lastSuccessAt, receivedAt),
  } : null;
  const denied = Array.isArray(a.denied) ? [...new Set(a.denied.filter((k) => typeof k === 'string' && (HEALTH_KEYS.includes(k) || k === 'backupSchedules' || k === 'backupJobs')))] : [];
  return {
    readAt: timeOk(a.readAt, receivedAt) ?? receivedAt, health, backup, denied,
    error: typeof a.error === 'string' && a.error ? a.error.slice(0, 120).replace(/[\u0000-\u001f]/g, ' ') : null,
  };
}

/** 이벤트 조건 — 걸린 항목 [{ key, color }] (빨강 먼저). 상태를 못 읽었으면 null(판단 안 함). */
export function applianceCondition(app) {
  if (!app?.health || !HEALTH_KEYS.some((k) => app.health[k])) return null;
  const out = EVENT_KEYS.filter((k) => app.health[k] === 'orange' || app.health[k] === 'red').map((k) => ({ key: k, color: app.health[k] }));
  if (app.health.system === 'red' && !out.length) out.push({ key: 'system', color: 'red' });
  return out.sort((x, y) => (x.color === 'red' ? 0 : 1) - (y.color === 'red' ? 0 : 1));
}

export const applianceDetail = (bad) => `vCenter 어플라이언스: ${bad.map((x) => `${HEALTH_LABEL[x.key]} ${COLOR_SHORT[x.color]}`).join(' · ')}`;

/** 보고 반영용 기록기 — 호출 쪽 트랜잭션 안에서. */
export function applianceWriter(db, corpId) {
  const up = db.prepare(`INSERT INTO vcenter_appliance (device_id, corp_id, data, observed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (device_id) DO UPDATE SET corp_id = excluded.corp_id, data = excluded.data, observed_at = excluded.observed_at`);
  return (deviceId, app, at) => up.run(deviceId, corpId, JSON.stringify(app), at);
}

/** 저장된 상태 → 화면용 { …보고, observedAt } | null */
export function applianceOf(db, deviceId) {
  const r = db.prepare('SELECT data, observed_at FROM vcenter_appliance WHERE device_id = ?').get(deviceId);
  if (!r) return null;
  let d = null;
  try { d = JSON.parse(r.data); } catch { return null; }
  return { ...d, observedAt: r.observed_at };
}

const daysAgo = (t, at) => Math.max(0, Math.floor((at - t) / DAY));

/** '이 vCenter 에서 볼 것' 줄(kind 'appliance') — 상태 색과 파일 백업. */
export function applianceChecks(app, at = Date.now()) {
  if (!app) return [];
  const out = [];
  const bad = applianceCondition(app);
  if (bad?.length) {
    out.push({ level: bad.some((x) => x.color === 'red') ? 'bad' : 'warn', kind: 'appliance', text: `${applianceDetail(bad)} — vCenter 관리 화면(5480 포트)의 상태에서 원인을 보세요.` });
  } else if (app.health) {
    const warn = HEALTH_KEYS.filter((k) => k !== 'softwarePackages' && app.health[k] === 'yellow');
    if (warn.length) out.push({ level: 'info', kind: 'appliance', text: `vCenter 어플라이언스 경고: ${warn.map((k) => HEALTH_LABEL[k]).join(' · ')}.` });
  }
  const b = app.backup;
  if (b) {
    if (b.last?.status === 'FAILED') out.push({ level: 'warn', kind: 'backup', text: `vCenter 파일 백업 마지막 작업이 실패했습니다${b.last.endAt || b.last.startAt ? `(${daysAgo(b.last.endAt ?? b.last.startAt, at)}일 전)` : ''}${b.lastSuccessAt ? ` — 마지막 성공 ${daysAgo(b.lastSuccessAt, at)}일 전` : ' — 성공 기록 없음'}.` });
    else if (b.schedules > 0 && b.lastSuccessAt !== null && at - b.lastSuccessAt > BACKUP_STALE_DAYS * DAY) out.push({ level: 'warn', kind: 'backup', text: `vCenter 파일 백업 마지막 성공이 ${daysAgo(b.lastSuccessAt, at)}일 전입니다 — 일정이 도는지 확인하세요.` });
    if (b.schedules === 0) out.push({ level: 'info', kind: 'backup', text: '켜진 vCenter 파일 백업 일정이 없습니다 — vCenter 를 다시 설치할 때 복원할 파일 백업이 필요합니다.' });
  }
  return out;
}

/** 화면용 요약 — 색 칸·백업 한 줄에 필요한 것만. */
export function applianceView(app, at = Date.now()) {
  if (!app) return null;
  const bad = applianceCondition(app);
  return {
    readAt: app.readAt ?? null, observedAt: app.observedAt ?? null, error: app.error ?? null, denied: app.denied || [],
    health: app.health ? HEALTH_KEYS.map((k) => ({ key: k, label: HEALTH_LABEL[k], color: app.health[k] ?? null })) : null,
    tone: !app.health ? null : bad?.some((x) => x.color === 'red') ? 'bad' : bad?.length ? 'warn' : 'ok',
    backup: app.backup ? { ...app.backup, staleDays: BACKUP_STALE_DAYS, lastSuccessDays: app.backup.lastSuccessAt ? daysAgo(app.backup.lastSuccessAt, at) : null } : null,
  };
}

const LEVEL_RANK = { bad: 0, warn: 1, info: 2, ok: 3 };

/**
 * 법인들의 vCenter 어플라이언스 — 질문('vCenter 백업'·'어플라이언스')·요약 수. 퇴역 장비 제외, 나쁜 것 먼저.
 * kind = 'backup'(파일 백업 줄만)|'health'(상태 색 줄만)|null(둘 다) · onlyIssues = 문제·주의가 있는 것만.
 * → { rows:[{ corpId, vcenterId, name, dc, level, tone, issues:[{ level, kind, text }], backup, error, readAt }], total, known }
 */
export function applianceList(db, corpIds, { kind = null, onlyIssues = false, datacenterIds = [], names = [], limit = 200 } = {}, at = Date.now()) {
  if (!corpIds.length) return { rows: [], total: 0, known: 0 };
  const all = [];
  for (const r of db.prepare(`SELECT a.device_id, a.data, a.observed_at, d.name, d.corp_id, d.datacenter_id, dc.code AS dc_code FROM vcenter_appliance a
    JOIN devices d ON d.id = a.device_id JOIN datacenters dc ON dc.id = d.datacenter_id
    WHERE d.type = 'vcenter' AND d.status != 'retired' AND d.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corpIds))) {
    if (datacenterIds.length && !datacenterIds.includes(r.datacenter_id)) continue;
    if (names.length && !names.some((n) => r.name.toLowerCase().includes(n))) continue;
    let app = null;
    try { app = JSON.parse(r.data); } catch { app = null; }
    if (!app) continue;
    const issues = applianceChecks(app, at).filter((c) => !kind || (kind === 'backup' ? c.kind === 'backup' : c.kind === 'appliance'));
    const level = issues.reduce((a, c) => (LEVEL_RANK[c.level] < LEVEL_RANK[a] ? c.level : a), 'ok');
    const v = applianceView(app, at);
    all.push({ corpId: r.corp_id, vcenterId: r.device_id, name: r.name, dc: r.dc_code, level, tone: v.tone, issues, backup: v.backup, error: v.error, readAt: v.readAt });
  }
  const known = all.length;
  const rows = all.filter((x) => !onlyIssues || x.level === 'bad' || x.level === 'warn')
    .sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || a.name.localeCompare(b.name));
  return { rows: rows.slice(0, limit), total: rows.length, known };
}

/** 요약 수 — 상태 색이 걸린 vCenter(문제·주의) · 파일 백업 주의(실패·오래됨)인 vCenter. */
export function applianceCounts(db, corpIds, at = Date.now()) {
  const { rows, known } = applianceList(db, corpIds, { limit: 100000 }, at);
  return {
    known,
    health: rows.filter((x) => x.issues.some((c) => c.kind === 'appliance' && (c.level === 'bad' || c.level === 'warn'))).length,
    backup: rows.filter((x) => x.issues.some((c) => c.kind === 'backup' && c.level === 'warn')).length,
  };
}
