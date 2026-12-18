// 서버 진입점.
//   PORT(기본 8080) · HOST(비우면 모든 네트워크, 이 PC 만은 127.0.0.1) · DB_FILE(기본 ./data/dvc.db) · WEB_DIST(기본 ../web/dist) · SECURE_COOKIE=1(HTTPS 뒤에서)
//   BACKUP_DIR(기본 DB 옆 backups/ — 매일 스냅샷, 복원은 scripts/restore.js)
//   INIT_ADMIN_PASSWORD(첫 기동 때만) · DVC_SECRET_KEY(base64 32바이트 — 없으면 DB 옆 secret.key 를 만들어 쓴다)
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { loadSecretKey } from './auth/secretBox.js';
import { listenUrls, parseHost } from './util/listenUrls.js';
import { ensureInitialAdmin } from './bootstrap.js';
import { pruneSessions } from './auth/session.js';
import { sweepStale, pruneEvents } from './edge/events.js';
import { deliverDue, pruneOutbox, escalateUnacked } from './notify/notify.js';
import { sendDailyBriefings } from './notify/daily.js';
import { pruneMetrics } from './metrics/rollup.js';
import { pruneCheckHourly } from './checks/checks.js';
import { pruneDowntimes } from './monitor/downtime.js';
import { refreshInsights } from './insight/insights.js';
import { pruneConfigChanges } from './inventory/inventory.js';
import { refreshSloStates } from './slo/slo.js';
import { refreshServiceSloStates } from './service/slo.js';
import { refreshGroupMonitors } from './groupmon/groupMonitors.js';
import { refreshViolationAlerts } from './policy/violationAlerts.js';
import { runWarrantyLookups } from './warranty/warranty.js';
import { backupIfDue } from './backup/backup.js';
import { refreshAgentAlerts } from './edge/fleet.js';
import { pruneLogs } from './logs/logs.js';
import { refreshServiceStates, pruneServiceHistory } from './service/history.js';
import { pruneVmChanges } from './vms/changes.js';
import { pruneVmUsage } from './vms/usage.js';
import { pruneBmcSeen } from './hwlog/bmcNew.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbFile = process.env.DB_FILE || path.resolve(here, '../data/dvc.db');
const db = openDb(dbFile);
ensureInitialAdmin(db);

const secureCookie = process.env.SECURE_COOKIE === '1';
const app = createApp(db, {
  webDist: process.env.WEB_DIST || path.resolve(here, '../../web/dist'),
  secureCookie,
  secretKey: loadSecretKey(dbFile),
  backupDir: process.env.BACKUP_DIR || path.join(path.dirname(path.resolve(dbFile)), 'backups'),
});
setInterval(() => pruneSessions(db), 10 * 60 * 1000).unref();
// 보고 끊김 점검 1분마다, 오래된 이벤트 정리는 60번에 한 번(기동 첫 틱에는 하지 않는다).
let tick = 0;
setInterval(() => {
  try {
    sweepStale(db);
    // 엣지 끊김·복구 알림(접속한 적 있는 엣지만).
    try { refreshAgentAlerts(db); } catch (e) { console.error('[edge] 끊김 알림 실패:', e.message); }
    // 미확인 재알림 — 채널별 escalate_min 이 지나도록 확인되지 않은 열린 이벤트.
    try { escalateUnacked(db); } catch (e) { console.error('[notify] 미확인 재알림 실패:', e.message); }
    // 아침 요약 — 채널마다 정한 현지 시각이 되면 하루 한 번(기본 꺼짐).
    try { sendDailyBriefings(db); } catch (e) { console.error('[notify] 아침 요약 실패:', e.message); }
    // 인사이트(이상 탐지·용량 예측) 10분마다 — 법인 사이에서 이벤트 루프에 양보한다.
    if (tick % 10 === 9) refreshInsights(db).catch((e) => console.error('[insight] 계산 실패:', e.message));
    // SLO 상태 5분마다 — 나빠지거나 회복하면 알림 채널(종류 'slo')로 보낸다.
    if (tick % 5 === 4) {
      try { refreshSloStates(db); } catch (e) { console.error('[slo] 계산 실패:', e.message); }
      try { refreshServiceSloStates(db); } catch (e) { console.error('[서비스 slo] 계산 실패:', e.message); }
    }
    // 묶음 감시 — 매분 부르지만 끝난 5분 칸이 바뀐 감시만 실제로 판정한다.
    try { refreshGroupMonitors(db); } catch (e) { console.error('[groupmon] 판정 실패:', e.message); }
    // 서비스 상태 기록 5분마다 — 화면과 같은 판정으로 문제·주의·정상 구간을 남긴다(법인 사이 양보).
    if (tick % 5 === 2) refreshServiceStates(db).catch((e) => console.error('[service] 상태 기록 실패:', e.message));
    // 정책 위반 알림 10분마다 — 새로 위반·해소된 장비를 법인별 한 건으로.
    if (tick % 10 === 5) { try { refreshViolationAlerts(db); } catch (e) { console.error('[policy] 위반 알림 실패:', e.message); } }
    // DB 백업 — 10분마다 '주기가 지났는가' 만 본다(기동 첫 틱 제외).
    if (tick % 10 === 7) { try { backupIfDue(db); } catch (e) { console.error('[backup] 점검 실패:', e.message); } }
    // 벤더 보증 조회 1시간마다 — 설정에서 켜지 않았으면 아무것도 보내지 않는다. 주기가 지난 장비만.
    if (tick % 60 === 30) runWarrantyLookups(db).catch((e) => console.error('[warranty] 조회 실패:', e.message));
    if ((++tick % 60) === 0) { pruneEvents(db); pruneOutbox(db); pruneMetrics(db); pruneDowntimes(db); pruneConfigChanges(db); pruneCheckHourly(db); pruneLogs(db); pruneServiceHistory(db); pruneVmChanges(db); pruneVmUsage(db); pruneBmcSeen(db); }
  } catch (e) { console.error('[events] 점검 실패:', e.message); }
}, 60 * 1000).unref();
// 알림 발송 5초마다(재진입 가드는 deliverDue 안에).
setInterval(() => { deliverDue(db).catch((e) => console.error('[notify] 발송 실패:', e.message)); }, 5000).unref();

const port = Number(process.env.PORT) || 8080;
// HOST 를 비우면 모든 네트워크에서 받는다(같은 망의 다른 PC·휴대폰에서 접속). 이 PC 에서만 열려면 HOST=127.0.0.1.
const host = parseHost(process.env.HOST);
const onListen = () => {
  console.log(`[server] 접속 주소: ${listenUrls(port, host, os.networkInterfaces()).join('  ·  ')}  (db: ${dbFile})`);
  if (secureCookie) console.log('[server] SECURE_COOKIE=1 — 브라우저는 https 주소에서만 로그인 쿠키를 저장합니다(http 로 접속하면 로그인이 유지되지 않습니다).');
};
if (host) app.listen(port, host, onListen); else app.listen(port, onListen);
