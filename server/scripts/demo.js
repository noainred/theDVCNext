// 체험용 데모 DB 만들기 — 법인 3곳 · 데이터센터 6 · 장비 72대 · 사용자 4명 · 지난 24시간 지표(합성 값).
//   사용: npm run demo   (DB_FILE 기본 server/data/dvc.db — 이미 있으면 덮어쓰지 않고 멈춘다)
//   서버를 127.0.0.1 임시 포트로 잠깐 띄워 실제 API 로 넣는다. 외부로는 아무것도 보내지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialAdmin } from '../src/bootstrap.js';
import { refreshInsights } from '../src/insight/insights.js';
import { demoDevices, demoVms, DEMO_SERVICES, vmLoad, demoConfigChanges } from './demoData.js';
import { buildServices } from '../src/service/services.js';
import { reasonOf } from '../src/service/history.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = process.env.DB_FILE || path.resolve(here, '../data/dvc.db');
if (fs.existsSync(dbFile)) {
  console.error(`이미 DB 가 있습니다: ${dbFile}\n데모를 다시 만들려면 그 파일(과 -wal·-shm)을 지우거나 DB_FILE 로 다른 경로를 주세요.`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const ADMIN_PW = 'AdminPass123';
const USER_PW = 'UserPass1234';
const db = openDb(dbFile);
ensureInitialAdmin(db, { INIT_ADMIN_PASSWORD: ADMIN_PW }, () => {});
const app = createApp(db);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (token, method, url, body, agent = false) => {
  const res = await fetch(base + url, { method, headers: { ...(token ? { authorization: `${agent ? 'Agent' : 'Bearer'} ${token}` } : {}), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (res.status >= 400) throw new Error(`${method} ${url} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
};
const login = async (username, password) => (await call(null, 'POST', '/api/auth/login', { username, password })).token;

const admin = await login('admin', ADMIN_PW);
const CORPS = [
  { code: 'KR', name: '한국 법인', country: 'KR', region: 'APAC', dcs: [['ICN1', '인천 1센터'], ['PUS1', '부산 1센터']] },
  { code: 'US', name: '미국 법인', country: 'US', region: 'AMER', dcs: [['IAD1', 'Virginia 1'], ['SJC1', 'San Jose 1']] },
  { code: 'PL', name: '폴란드 법인', country: 'PL', region: 'EMEA', dcs: [['WAW1', 'Warsaw 1'], ['KRK1', 'Krakow 1']] },
];
const LAYOUT = [['vcenter', 'vc', 1], ['esxi_host', 'esx', 6], ['server', 'srv', 2], ['storage', 'stor', 1], ['network', 'sw', 2]];
// 수명 주기(합성) — 법인마다 서버 한 대는 보증이 곧 끝나고(40일 뒤), 한 대는 이미 끝났다. ESXi 호스트 몇 대는 단종(EOL)이 다가온다.
const DAY = 86400000;
const ymdAfter = (days) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
function lifecycleOf(type, ci, di, i) {
  if (type === 'server') return di === 0 && i === 1 ? { warrantyUntil: ymdAfter(40 + ci * 9) } : di === 1 && i === 2 ? { warrantyUntil: ymdAfter(-20 - ci * 5) } : { warrantyUntil: ymdAfter(500 + ci * 30 + i) };
  if (type === 'esxi_host') return { warrantyUntil: ymdAfter(300 + ci * 40 + i * 11), ...(di === 1 && i === 6 ? { eolDate: ymdAfter(70 + ci * 3) } : {}) };
  return {};
}
// 서비스 태그(합성) — 서버 01 은 첫 서비스의 DB 서버(물리), 스토리지 01 은 첫 서비스 저장소. VM 과 물리 장비가 한 서비스에 섞이게.
function serviceTagsOf(type, ci, i) {
  const [svcA] = DEMO_SERVICES[ci];
  if (type === 'server' && i === 1) return [`service:${svcA}`, 'role:db'];
  if (type === 'storage' && i === 1) return [`service:${svcA}`, 'role:storage'];
  return [];
}
const agents = [];
for (const c of CORPS) {
  const corp = await call(admin, 'POST', '/api/corps', { code: c.code, name: c.name, country: c.country, region: c.region });
  const lc = c.code.toLowerCase();
  await call(admin, 'POST', '/api/users', { username: `${lc}.admin`, password: USER_PW, globalRole: 'none', memberships: [{ corpId: corp.id, role: 'corp_admin' }] });
  const tok = await login(`${lc}.admin`, USER_PW);
  const dcs = [];
  for (const [code, name] of c.dcs) dcs.push(await call(tok, 'POST', `/api/corps/${corp.id}/datacenters`, { code, name }));
  const names = [];
  for (const [di, dc] of dcs.entries()) {
    for (const [type, short, n] of LAYOUT) {
      for (let i = 1; i <= n; i += 1) {
        const name = `${lc}-${dc.code.toLowerCase()}-${short}-${String(i).padStart(2, '0')}`;
        await call(tok, 'POST', `/api/corps/${corp.id}/devices`, {
          datacenterId: dc.id, type, name, mgmtAddress: `10.${CORPS.indexOf(c) + 1}.${di}.${names.length + 10}`,
          vendor: type === 'network' ? 'Arista' : type === 'storage' ? 'Dell EMC' : 'Dell',
          tags: [`env:${i % 3 ? 'prod' : 'dev'}`, `dc:${dc.code.toLowerCase()}`, ...serviceTagsOf(type, CORPS.indexOf(c), i)],
          ...lifecycleOf(type, CORPS.indexOf(c), di, i),
        });
        names.push(name);
      }
    }
  }
  // 서비스(합성) — 법인 관리자가 만든다. 첫 서비스는 핵심 등급·가용성 목표 99.9%, 둘째는 99%, 나머지는 목표 없음.
  const svcIds = {};
  for (const [si, key] of DEMO_SERVICES[CORPS.indexOf(c)].entries()) {
    svcIds[key] = (await call(tok, 'POST', '/api/services', { corpId: corp.id, name: key.toUpperCase(), key, tier: si === 0 ? 1 : 2, owner: `${c.code} ${key.toUpperCase()} 운영팀`, vmPatterns: [`${lc}-*-${key}-*`], alertLevel: si === 0 ? 'bad' : 'off', sloTarget: si === 0 ? 99.9 : si === 1 ? 99 : null, sloDays: 30 })).id;
  }
  // 의존(합성) — SHOP 은 ERP 를, CRM 은 SHOP 을, MES 는 ERP 를 쓴다(있는 것끼리만).
  for (const [user, dep] of [['shop', 'erp'], ['crm', 'shop'], ['mes', 'erp']]) {
    if (svcIds[user] && svcIds[dep]) await call(tok, 'PATCH', `/api/services/${svcIds[user]}`, { dependsOn: [svcIds[dep]] });
  }
  const agent = await call(admin, 'POST', `/api/corps/${corp.id}/agents`, { name: `${c.code}-edge` });
  agents.push({ token: agent.token, names, seed: CORPS.indexOf(c) });
}
await call(admin, 'POST', '/api/policies', { name: '기본 감시', type: 'monitoring', rules: { pollIntervalSec: 300, thresholds: { cpu: 80, memory: 90, disk: 85 } } });
await call(admin, 'POST', '/api/group-monitors', { name: '데이터센터 CPU 압박', metric: 'cpu', by: 'datacenter', agg: 'avg', op: '>', threshold: 80, forMinutes: 30 });
// 데이터센터 흡기 온도 — ASHRAE A1 허용 상한 32°C 를 15분 넘으면(셋째 법인 첫 데이터센터 서버 01 이 합성 '흡기 높음')
await call(admin, 'POST', '/api/group-monitors', { name: '데이터센터 흡기 온도', metric: 'inlet', by: 'datacenter', agg: 'max', op: '>', threshold: 32, forMinutes: 15 });
await call(admin, 'POST', '/api/users', { username: 'central.viewer', password: USER_PW, globalRole: 'central_viewer', memberships: [] });

// 지난 24시간, 5분마다 — 값은 demoData.js(실시간 보고 npm run demo:live 와 같은 식)
const STEP = 5 * 60000;
const end = Date.now() - 60000;
for (let at = end - 23.5 * 3600000; at <= end; at += STEP) {
  for (const a of agents) await call(a.token, 'POST', '/api/agent/v1/report', { collectedAt: Math.round(at), devices: demoDevices(a.names, a.seed, at, end) }, true);
}
// VM 목록(합성) — 엣지가 vCenter 에서 읽어 보내는 것과 같은 모양
for (const a of agents) {
  for (const [vcenter, vms] of Object.entries(demoVms(a.names, a.seed, end))) await call(a.token, 'POST', '/api/agent/v1/vms', { vcenter, collectedAt: end, vms }, true);
}
// 데이터스토어 하루 최고 사용률 지난 30일(합성) — 가득 참 예측을 바로 볼 수 있게. 작은 로컬 데이터스토어는 하루 약 0.4%p, 나머지는 0.1%p 늘어난 것으로 만든다.
{
  const ins = db.prepare('INSERT OR REPLACE INTO datastore_daily (vcenter_id, ds_key, day, used_pct) VALUES (?, ?, ?, ?)');
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  for (const d of db.prepare('SELECT vcenter_id, ds_key, name, used_pct FROM datastores WHERE used_pct IS NOT NULL').all()) {
    const rate = d.name.includes('local') ? 0.4 : 0.1;
    for (let i = 30; i >= 1; i -= 1) ins.run(d.vcenter_id, d.ds_key, ymd(end - i * 86400000), Math.max(1, Math.round((d.used_pct - i * rate + ((i * 7) % 3) * 0.1) * 10) / 10));
  }
}
// 클러스터 N+1 하루 최고값 지난 29일(합성) — 여유가 바닥나는 날 예측을 바로 볼 수 있게(cluster/forecast.js). 오늘 줄은 보고가 적은 실제 값.
//   us-iad1-prod 는 메모리가 하루 약 0.35%p 늘어 3주쯤 뒤 1대 장애 시 100%, kr-pus1-prod 는 하루 0.2%p(몇 달 뒤), 나머지는 거의 평평(예측 없음).
{
  const ins = db.prepare('INSERT OR REPLACE INTO cluster_daily (vcenter_id, cl_key, day, cpu_n1, mem_n1) VALUES (?, ?, ?, ?, ?)');
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
  const GROW = { 'us-iad1-prod': 0.35, 'kr-pus1-prod': 0.2 };
  for (const c of db.prepare('SELECT vcenter_id, cl_key, name, cpu_n1, mem_n1 FROM clusters').all()) {
    const g = GROW[c.name] || 0;
    for (let i = 29; i >= 1; i -= 1) {
      const wob = ((i * 7 + c.name.length) % 5) * 0.3 - 0.6; // ±0.6%p 흔들림
      ins.run(c.vcenter_id, c.cl_key, ymd(end - i * DAY), c.cpu_n1 === null ? null : Math.round((c.cpu_n1 + wob * 3) * 10) / 10, c.mem_n1 === null ? null : Math.round((c.mem_n1 - g * i + wob) * 10) / 10);
    }
  }
}
// 유지보수 모드 호스트(합성) — 5일 전부터였던 것으로 돌려 '오래됨' 을 바로 볼 수 있게(보고로는 하루 전까지만 거슬러 갈 수 있다).
db.prepare('UPDATE host_maintenance SET since = ?').run(end - 5 * 86400000);
// 꺼진 VM(합성) — 45일 전부터 꺼져 있던 것으로 돌려 '오래 꺼진 VM' 을 바로 볼 수 있게(보고로는 하루 전까지만 거슬러 갈 수 있다).
db.prepare("UPDATE vms SET first_seen_at = ?, power_since = NULL WHERE power = 'off'").run(end - 45 * 86400000);
// 서비스 상태 기록 지난 7일(합성) — 상태 띠를 바로 볼 수 있게. 대부분 정상에 서비스마다 주의·문제 몇 번, 마지막 몇 시간은 지금 판정 그대로.
//   지난 구간의 사유는 '데모 합성 기록' 으로 적어 실제 판정과 섞이지 않게 한다. 그 뒤는 서버가 5분마다 이어 적는다.
//   점검 시간(합성): US CRM 은 사흘 전 90분 '정기 배포'(끝남) + 50분 전부터 3시간 '디스크 증설'(진행 중), PL ERP 는 내일 02:00(KST) 2시간 예정.
//   점검 시간 표(downtimes, 태그 범위 service:<key>)에 넣고, 지난 구간은 그 시간만큼 점검 표시(maint = 1)로 나눈다.
{
  const insSeg = db.prepare('INSERT INTO service_status_seg (service_id, corp_id, status, start_at, end_at, reason, maint) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insDt = db.prepare("INSERT INTO downtimes (corp_id, tag_filter, starts_at, ends_at, reason, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY id').all();
  const kstMidnight = Math.floor((end + 9 * 3600000) / DAY) * DAY - 9 * 3600000;
  let k = 0;
  for (const c of corps) {
    for (const sv of buildServices(db, [c], end).services) {
      const who = `${c.code}/${sv.key}`;
      const windows = who === 'US/crm' ? [[end - 3 * DAY - 2 * 3600000, end - 3 * DAY - 0.5 * 3600000, '정기 배포'], [end - 50 * 60000, end + 130 * 60000, '디스크 증설']]
        : who === 'PL/erp' ? [[kstMidnight + DAY + 2 * 3600000, kstMidnight + DAY + 4 * 3600000, '정기 배포']] : [];
      for (const [from, to, why] of windows) insDt.run(c.id, `service:${sv.key}`, from, to, why, `${c.code.toLowerCase()}.admin`, Math.min(from, end) - DAY);
      // 구간을 점검 시간 경계에서 잘라 점검 표시를 붙인다
      const ins = { run: (id, corpId, st, a, b, reason) => {
        if (b <= a) { insSeg.run(id, corpId, st, a, b, reason, 0); return; }
        const cuts = [...new Set([a, b, ...windows.flatMap(([f, t]) => [f, t]).filter((x) => x > a && x < b)])].sort((x, y) => x - y);
        for (let i = 0; i < cuts.length - 1; i += 1) {
          const mid = (cuts[i] + cuts[i + 1]) / 2;
          insSeg.run(id, corpId, st, cuts[i], cuts[i + 1], reason, windows.some(([f, t]) => mid >= f && mid < t) ? 1 : 0);
        }
      } };
      const start = end - 7 * DAY;
      // 지금 '문제' 는 합성 장애(마지막 40분, demoData.js)에서 온 것이라 그 길이만큼, '주의' 는 몇 시간째인 것으로.
      const tailFrom = end - (sv.status === 'bad' ? 40 * 60000 : (3 + k) * 3600000);
      const episodes = [[1.3 + k * 0.7, 'warn', 70 + k * 15], [3.6 + k * 0.4, k % 2 ? 'bad' : 'warn', 35 + k * 5], [5.2, k % 3 ? 'warn' : 'bad', 25]]
        .map(([d, st, min]) => [start + d * DAY, st, min * 60000]).filter(([from]) => from < tailFrom - 3600000).sort((x, y) => x[0] - y[0]);
      let at = start;
      for (const [from, st, len] of episodes) {
        ins.run(sv.id, c.id, 'ok', at, from, null);
        ins.run(sv.id, c.id, st, from, from + len, '데모 합성 기록');
        at = from + len;
      }
      if (sv.status === 'ok') ins.run(sv.id, c.id, 'ok', at, end, null);
      else { ins.run(sv.id, c.id, 'ok', at, tailFrom, null); ins.run(sv.id, c.id, sv.status, tailFrom, end, reasonOf(sv)); }
      k += 1;
    }
  }
}
// VM 변경 기록 지난 7일(합성) — 처음 받은 VM 목록은 기준이라 기록이 없으므로, 지금 상태와 맞게 몇 줄 만든다(호스트 이동·vCPU·메모리·켜짐·새로 보임·빠짐).
{
  const ins = db.prepare('INSERT INTO vm_changes (corp_id, vcenter_id, vm_key, name, kind, before, after, at, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const H = 3600000;
  for (const vc of db.prepare("SELECT id, corp_id FROM devices WHERE type = 'vcenter' ORDER BY id").all()) {
    const on = db.prepare("SELECT * FROM vms WHERE vcenter_id = ? AND power = 'on' AND host_name IS NOT NULL ORDER BY name").all(vc.id);
    if (on.length < 8) continue;
    const hosts = [...new Set(on.map((v) => v.host_name))];
    const other = (h, i) => hosts.filter((x) => x !== h)[i % Math.max(1, hosts.length - 1)] || h;
    const row = (v, kind, before, after, ago) => ins.run(vc.corp_id, vc.id, v.vm_key, v.name, kind, before, after, end - ago, end - ago - H);
    [[on[1], 2 * H], [on[4], 26 * H], [on[7], 75 * H]].forEach(([v, ago], i) => row(v, 'host', other(v.host_name, i), v.host_name, ago));
    if (on[2].cpu >= 2) row(on[2], 'cpu', String(on[2].cpu / 2), String(on[2].cpu), 50 * H);
    if (on[5].mem_mb >= 2048) row(on[5], 'mem', String(on[5].mem_mb / 2), String(on[5].mem_mb), 98 * H);
    row(on[3], 'power', 'off', 'on', 6 * H);
    const fresh = on[on.length - 1];
    row(fresh, 'added', null, fresh.host_name, 22 * H);
    db.prepare('UPDATE vms SET first_seen_at = ? WHERE vcenter_id = ? AND vm_key = ?').run(end - 22 * H, vc.id, fresh.vm_key);
    const gone = on[0].name.replace(/-\d+$/, '-old');
    ins.run(vc.corp_id, vc.id, `vm-gone-${vc.id}`, gone, 'removed', on[0].host_name, null, end - 52 * H, end - 53 * H);
  }
}
// 구성 변경 기록(합성) — 컴퓨팅 › 물리 서버 › 구성 변경(demoData.js demoConfigChanges)
demoConfigChanges(db, end);
// VM 사용률 지난 29일(합성, vm_usage_daily) — 'VM 크기 맞추기' 를 바로 볼 수 있게 하루 24개 표본(1시간마다, demoData.js vmLoad)의 최대·평균을 적는다.
//   오늘 줄은 VM 목록을 받을 때 서버가 적는다. 마지막 vCenter 는 엣지를 0.10.0 으로 5일 전에 올린 것으로(표본 부족), 새로 보인 VM 은 기록 없음.
{
  const ins = db.prepare(`INSERT OR REPLACE INTO vm_usage_daily (vcenter_id, vm_key, day, corp_id, cpu_n, cpu_max, cpu_sum, mem_n, mem_max, mem_sum) VALUES (?, ?, ?, ?, 24, ?, ?, 24, ?, ?)`);
  const vcs = db.prepare("SELECT id, corp_id FROM devices WHERE type = 'vcenter' ORDER BY id").all();
  const kstMidnight = Math.floor((end + 9 * 3600000) / DAY) * DAY - 9 * 3600000;
  for (const [n, vc] of vcs.entries()) {
    const back = n === vcs.length - 1 ? 5 : 29;
    const added = new Set(db.prepare("SELECT vm_key FROM vm_changes WHERE vcenter_id = ? AND kind = 'added'").all(vc.id).map((x) => x.vm_key));
    for (const v of db.prepare("SELECT vm_key, name FROM vms WHERE vcenter_id = ? AND power = 'on'").all(vc.id)) {
      if (added.has(v.vm_key)) continue;
      for (let d = back; d >= 1; d -= 1) {
        const day0 = kstMidnight - d * DAY;
        let cMax = 0; let cSum = 0; let mMax = 0; let mSum = 0;
        for (let h = 0; h < 24; h += 1) {
          const x = vmLoad(v.name, day0 + h * 3600000 + 1800000);
          cMax = Math.max(cMax, x.cpuPct); cSum += x.cpuPct; mMax = Math.max(mMax, x.memPct); mSum += x.memPct;
        }
        ins.run(vc.id, v.vm_key, new Date(day0 + 9 * 3600000).toISOString().slice(0, 10), vc.corp_id, cMax, cSum, mMax, mSum);
      }
    }
  }
}
// 서비스 크기 지난 90일(합성) — 크기 추이 그래프를 바로 볼 수 있게. 지금 크기의 약 75% 에서 계단식으로 늘어 온 것으로(오늘 줄은 서버가 5분마다 적는다).
{
  const ins = db.prepare(`INSERT OR REPLACE INTO service_daily (service_id, day, corp_id, vms, vms_on, vcpu_on, mem_gb_on, devices, hosts, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY id').all();
  for (const c of corps) {
    for (const [k, sv] of buildServices(db, [c], end).services.entries()) {
      for (let d = 89; d >= 1; d -= 1) {
        const at = end - d * DAY;
        const f = 0.75 + 0.25 * Math.floor(((89 - d) / 89) * (4 + (k % 3))) / (4 + (k % 3)); // 계단(서비스마다 4~6번 늘어남)
        const on = Math.max(1, Math.round(sv.counts.vmsOn * f));
        const ratio = sv.counts.vmsOn ? on / sv.counts.vmsOn : 1;
        ins.run(sv.id, new Date(at + 9 * 3600000).toISOString().slice(0, 10), c.id, Math.max(on, Math.round(sv.counts.vms * f)), on,
          Math.round(sv.resources.vcpuOn * ratio), Math.round(sv.resources.memGbOn * ratio), sv.counts.devices, sv.counts.hosts, at);
      }
    }
  }
}
// 장비 SLO(합성 설정) — 전사 ESXi · US SHOP 장비. US 의 합성 장애 호스트(마지막 40분)는 끝난 뒤 '계획 작업' 점검 시간으로 사후 등록한 것으로 둔다
//   → 그 칸이 SLO 표본에서 빠져 US 만 목표를 지킨다(Datadog status correction 처럼 사후 정정. 이벤트·사건은 그대로 남는다).
{
  const us = db.prepare("SELECT id FROM corporations WHERE code = 'US'").get().id;
  const host = db.prepare("SELECT d.id FROM devices d WHERE d.corp_id = ? AND d.type = 'esxi_host' AND EXISTS (SELECT 1 FROM metrics_rollup m WHERE m.device_id = d.id AND m.res = 300 AND m.down_n > 0) ORDER BY d.name LIMIT 1").get(us);
  if (host) db.prepare("INSERT INTO downtimes (corp_id, device_id, starts_at, ends_at, reason, created_by_name, created_at) VALUES (?, ?, ?, ?, ?, 'us.admin', ?)").run(us, host.id, end - 45 * 60000, end, '펌웨어 업데이트(계획 작업, 사후 등록)', end);
  await call(admin, 'POST', '/api/slos', { name: '전사 ESXi 가용성', target: 99.9, windowDays: 7, deviceTypes: ['esxi_host'] });
  await call(await login('us.admin', USER_PW), 'POST', '/api/slos', { name: 'SHOP 장비', corpId: us, target: 99.5, windowDays: 7, tagFilter: 'service:shop' });
}
// 실시간 보고(npm run demo:live)가 쓸 엣지 토큰 — DB 옆, 소유자만 읽기
fs.writeFileSync(`${dbFile}.demo-agents.json`, JSON.stringify(agents), { mode: 0o600 });
await refreshInsights(db);
server.close();
console.log(`데모 DB 를 만들었습니다: ${dbFile}
  중앙 관리자  admin / ${ADMIN_PW}
  법인 관리자  kr.admin · us.admin · pl.admin / ${USER_PW}
  중앙 조회자  central.viewer / ${USER_PW}
이제 npm start 로 띄우고 http://localhost:8080 에 접속하세요. 값이 계속 들어오게 하려면 다른 창에서 npm run demo:live 를 실행하세요
(안 하면 15분 뒤부터 장비가 '보고 끊김' 으로 보입니다). 비밀번호는 체험용이니 실제 운영에 쓰지 마세요.`);
process.exit(0);
