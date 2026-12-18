// 부하 시험 — 법인 N곳 × 데이터센터 2 × 장비 M대 규모로 엣지 보고를 여러 회차 보내고, 주요 조회 API 응답 시간을 잰다.
//   사용: node server/scripts/loadtest.js   (환경 변수 CORPS=30 DEVICES=200 ROUNDS=12 REPEAT=5 KEEP=1(DB 남김))
//   임시 DB 파일을 쓰고(실제 디스크 쓰기 포함), 외부로는 아무것도 보내지 않는다(127.0.0.1 에서만).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, now } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialAdmin } from '../src/bootstrap.js';
import { hashToken } from '../src/edge/agents.js';
import { sweepStale } from '../src/edge/events.js';
import { refreshInsights } from '../src/insight/insights.js';

const CORPS = Number(process.env.CORPS) || 30;
const DEVICES = Number(process.env.DEVICES) || 200;
const ROUNDS = Number(process.env.ROUNDS) || 12;
const REPEAT = Number(process.env.REPEAT) || 5;
const PW = 'LoadTest-Admin-1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-load-'));
const dbFile = path.join(dir, 'dvc.db');
const db = openDb(dbFile);
ensureInitialAdmin(db, { INIT_ADMIN_PASSWORD: PW }, () => {});
const app = createApp(db);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (token, method, url, body, agent = false) => {
  const t0 = performance.now();
  const res = await fetch(base + url, { method, headers: { authorization: `${agent ? 'Agent' : 'Bearer'} ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  const ms = performance.now() - t0;
  if (res.status >= 400) throw new Error(`${method} ${url} → ${res.status} ${text.slice(0, 200)}`);
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; } // CSV 등
  return { ms, bytes: text.length, json };
};
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

const admin = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: PW }) })).json()).token;

// 1) 데이터 — 법인·데이터센터·장비·엣지를 SQL 로 한 번에(등록 API 경로는 다른 시험이 다룬다)
const t = now();
const agents = [];
const corpIds = [];
db.exec('BEGIN');
for (let c = 0; c < CORPS; c += 1) {
  const code = `C${String(c).padStart(2, '0')}`;
  const cid = db.prepare('INSERT INTO corporations (code, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(code, `법인 ${code}`, t, t).lastInsertRowid;
  corpIds.push(Number(cid));
  const dcs = [0, 1].map((i) => db.prepare('INSERT INTO datacenters (corp_id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(cid, `${code}-DC${i}`, `DC ${i}`, t, t).lastInsertRowid);
  const names = [];
  for (let d = 0; d < DEVICES; d += 1) {
    const type = d % 10 === 0 ? 'network' : d % 25 === 1 ? 'vcenter' : 'esxi_host';
    const name = `${code.toLowerCase()}-${type}-${d}`;
    db.prepare('INSERT INTO devices (corp_id, datacenter_id, type, name, mgmt_address, vendor, serial, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(cid, dcs[d % 2], type, name, `10.${c}.${Math.floor(d / 250)}.${d % 250}`, d % 3 ? 'Dell' : 'Cisco', `SN${c}X${d}`, `env:${d % 4 ? 'prod' : 'dev'} team:t${d % 5}`, t, t);
    names.push({ name, type });
  }
  const token = `dvce_${crypto.randomBytes(24).toString('base64url')}`;
  db.prepare('INSERT INTO edge_agents (corp_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(cid, `${code}-edge`, hashToken(token), t);
  agents.push({ code, token, names });
}
db.exec('COMMIT');

// 2) 보고 — 회차마다 모든 법인이 동시에 보고(수집 주기 5분 간격을 흉내 내려고 collectedAt 을 과거부터)
const reportMs = [];
const rnd = (seed) => { const x = Math.sin(seed) * 10000; return x - Math.floor(x); };
for (let r = 0; r < ROUNDS; r += 1) {
  const at = Date.now() - (ROUNDS - r) * 5 * 60000;
  await Promise.all(agents.map(async (a, ci) => {
    const devices = a.names.map((d, i) => {
      const k = ci * 10000 + i * 7 + r;
      const down = rnd(k) < 0.01;
      return {
        name: d.name, state: down ? 'down' : 'up', detail: down ? 'TCP 443 ECONNREFUSED' : 'ok',
        cpu: Math.round(rnd(k + 1) * 100), memory: Math.round(rnd(k + 2) * 100), disk: Math.round(rnd(k + 3) * 100),
        ...(d.type === 'network' ? { logs: { counts: [0, 0, rnd(k + 4) < 0.05 ? 1 : 0, 2, 3, 0, 10, 0], patterns: [{ p: 'Interface Ethernet* changed state', sev: 3, n: 2 }] } } : {}),
      };
    });
    const res = await call(a.token, 'POST', '/api/agent/v1/report', { collectedAt: at, devices }, true);
    reportMs.push(res.ms);
  }));
}
// 2-1) 순차 보고 — 동시 경쟁 없이 보고 1건이 이벤트 루프를 얼마나 붙잡는지
const seqMs = [];
for (const [ci, a] of agents.entries()) {
  const devices = a.names.map((d, i) => ({ name: d.name, state: 'up', detail: 'ok', cpu: Math.round(rnd(ci + i) * 100), memory: 50, disk: 40 }));
  const res = await call(a.token, 'POST', '/api/agent/v1/report', { collectedAt: Date.now(), devices }, true);
  seqMs.push(res.ms);
}

const t0 = performance.now(); sweepStale(db); const sweepMs = performance.now() - t0;
const t1 = performance.now(); await refreshInsights(db); const insightMs = performance.now() - t1;

// 3) 조회 — 중앙 관리자로 REPEAT 번씩
const c0 = corpIds[0];
const dev0 = db.prepare('SELECT id FROM devices WHERE corp_id = ? LIMIT 1').get(c0).id;
const ENDPOINTS = [
  ['현황', '/api/overview'], ['인프라 요약', '/api/infra/summary'], ['엣지 현황', '/api/agents'], ['법인 목록', '/api/corps'],
  ['법인 장비 목록', `/api/corps/${c0}/devices`], ['법인 장비(태그 필터)', `/api/corps/${c0}/devices?tags=env:prod`], ['장비 상세', `/api/corps/${c0}/devices/${dev0}`],
  ['장비 추이 24h', `/api/corps/${c0}/devices/${dev0}/metrics?range=24h`], ['전 법인 이벤트', '/api/events'], ['사건', '/api/incidents'],
  ['지표 탐색(법인별 24h)', '/api/metrics/explore?by=corp&range=24h'], ['지표 탐색(종류별 7d)', '/api/metrics/explore?by=type&range=7d'],
  ['지표 탐색(태그 env · 법인 1곳 24h)', `/api/metrics/explore?by=tag:env&corpId=${c0}&range=24h`],
  ['빠른 찾기', '/api/search?q=c05-esxi'], ['질문(CPU 80%)', `/api/ask?q=${encodeURIComponent('CPU 80% 넘는 ESXi 몇 대?')}`], ['장비 CSV', `/api/corps/${c0}/devices/export.csv`],
];
const rows = [];
for (const [label, url] of ENDPOINTS) {
  const ms = []; let bytes = 0;
  for (let i = 0; i < REPEAT; i += 1) {
    const res = url.startsWith('/api/ask') ? await call(admin, 'POST', '/api/ask', { q: decodeURIComponent(url.split('q=')[1]) }) : await call(admin, 'GET', url);
    ms.push(res.ms); bytes = res.bytes;
  }
  rows.push({ label, p50: pct(ms, 50), max: Math.max(...ms), kb: bytes / 1024 });
}

const total = CORPS * DEVICES;
console.log(`\n규모: 법인 ${CORPS} · 장비 ${total.toLocaleString()}대 · 엣지 ${CORPS} · 보고 ${ROUNDS}회차 (DB ${(fs.statSync(dbFile).size / 1048576).toFixed(1)} MB)`);
console.log(`엣지 보고(법인당 ${DEVICES}대, ${CORPS}곳 동시) p50 ${pct(reportMs, 50).toFixed(0)}ms · p95 ${pct(reportMs, 95).toFixed(0)}ms · 최대 ${Math.max(...reportMs).toFixed(0)}ms`);
console.log(`엣지 보고 순차 1건 p50 ${pct(seqMs, 50).toFixed(0)}ms · 최대 ${Math.max(...seqMs).toFixed(0)}ms`);
console.log(`보고 끊김 점검(sweepStale) ${sweepMs.toFixed(0)}ms · 인사이트 계산 ${insightMs.toFixed(0)}ms`);
console.log('\n| API | p50 ms | 최대 ms | 응답 KB |\n|---|---:|---:|---:|');
for (const r of rows) console.log(`| ${r.label} | ${r.p50.toFixed(0)} | ${r.max.toFixed(0)} | ${r.kb.toFixed(0)} |`);

server.close();
db.close?.();
if (process.env.KEEP !== '1') fs.rmSync(dir, { recursive: true, force: true }); else console.log(`DB: ${dbFile}`);
