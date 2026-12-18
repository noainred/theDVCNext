// 체험용 데모 DB 만들기 — 법인 3곳 · 데이터센터 6 · 장비 36대 · 사용자 4명 · 지난 24시간 지표(합성 값).
//   사용: npm run demo   (DB_FILE 기본 server/data/dvc.db — 이미 있으면 덮어쓰지 않고 멈춘다)
//   서버를 127.0.0.1 임시 포트로 잠깐 띄워 실제 API 로 넣는다. 외부로는 아무것도 보내지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialAdmin } from '../src/bootstrap.js';
import { refreshInsights } from '../src/insight/insights.js';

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
          vendor: type === 'network' ? 'Arista' : type === 'storage' ? 'Dell EMC' : 'Dell', tags: [`env:${i % 3 ? 'prod' : 'dev'}`, `dc:${dc.code.toLowerCase()}`],
        });
        names.push(name);
      }
    }
  }
  const agent = await call(admin, 'POST', `/api/corps/${corp.id}/agents`, { name: `${c.code}-edge` });
  agents.push({ token: agent.token, names, seed: CORPS.indexOf(c) });
}
await call(admin, 'POST', '/api/users', { username: 'central.viewer', password: USER_PW, globalRole: 'central_viewer', memberships: [] });

// 지난 24시간, 5분마다 — 낮에 오르는 CPU · 천천히 차는 디스크 · 가끔 끊기는 장비 한 대(합성 값)
const STEP = 5 * 60000;
const end = Date.now() - 60000;
const rnd = (k) => { const x = Math.sin(k) * 10000; return x - Math.floor(x); };
for (let at = end - 23.5 * 3600000; at <= end; at += STEP) {
  const hour = new Date(at).getUTCHours();
  for (const a of agents) {
    const devices = a.names.map((name, i) => {
      const k = a.seed * 1000 + i * 31 + at / STEP;
      const daily = 25 * Math.sin(((hour + a.seed * 8) / 24) * Math.PI * 2);
      const down = i === 3 && at > end - 40 * 60000; // 각 법인 한 대는 최근 40분 동안 응답 없음
      return {
        name, state: down ? 'down' : 'up', detail: down ? 'TCP 443 연결 거부' : 'ok',
        cpu: down ? null : Math.round(Math.max(2, Math.min(98, 45 + daily + (i % 5) * 6 + rnd(k) * 12))),
        memory: down ? null : Math.round(55 + (i % 4) * 7 + rnd(k + 1) * 6),
        disk: down ? null : Math.round(40 + i * 1.5 + ((end - at) < 0 ? 0 : (1 - (end - at) / 86400000) * 4)),
      };
    });
    await call(a.token, 'POST', '/api/agent/v1/report', { collectedAt: Math.round(at), devices }, true);
  }
}
await refreshInsights(db);
server.close();
console.log(`데모 DB 를 만들었습니다: ${dbFile}
  중앙 관리자  admin / ${ADMIN_PW}
  법인 관리자  kr.admin · us.admin · pl.admin / ${USER_PW}
  중앙 조회자  central.viewer / ${USER_PW}
이제 npm start 로 띄우고 http://localhost:8080 에 접속하세요. 비밀번호는 체험용이니 실제 운영에 쓰지 마세요.`);
process.exit(0);
