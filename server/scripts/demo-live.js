// 데모 실시간 보고 — npm run demo 가 만든 엣지 토큰으로, 실행 중인 포탈에 1분마다 합성 보고를 보낸다(Ctrl+C 로 끝).
//   사용: npm run demo:live   (PORTAL 기본 http://127.0.0.1:8080, DB_FILE 은 npm run demo 와 같은 값)
//   localhost 의 포탈에만 보낸다. 장애 장비 한 대는 처음 10분 동안 응답 없음으로 보낸 뒤 회복한다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoDevices } from './demoData.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = process.env.DB_FILE || path.resolve(here, '../data/dvc.db');
const portal = (process.env.PORTAL || `http://127.0.0.1:${process.env.PORT || 8080}`).replace(/\/$/, '');
const u = new URL(portal);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) { console.error('데모 보고는 이 PC 의 포탈(localhost)에만 보냅니다.'); process.exit(1); }
let agents;
try { agents = JSON.parse(fs.readFileSync(`${dbFile}.demo-agents.json`, 'utf8')); } catch {
  console.error(`데모 엣지 토큰이 없습니다(${dbFile}.demo-agents.json). 먼저 npm run demo 를 실행하세요.`); process.exit(1);
}
const started = Date.now();
async function tick() {
  const at = Date.now();
  let ok = 0;
  for (const a of agents) {
    const devices = demoDevices(a.names, a.seed, at, at, { outage: at - started < 10 * 60000 });
    try {
      const r = await fetch(`${portal}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${a.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: at, devices }) });
      if (r.ok) ok += 1; else console.error(`보고 실패 ${r.status}`);
    } catch (e) { console.error(`포탈에 연결하지 못했습니다(${portal}): ${e.message}`); }
  }
  console.log(`[${new Date(at).toLocaleTimeString()}] 엣지 ${ok}/${agents.length} 보고`);
}
await tick();
setInterval(tick, 60000);
