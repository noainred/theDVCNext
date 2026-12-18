// Express 앱 조립 — 테스트가 DB 를 주입할 수 있게 index.js 와 분리한다.
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionMiddleware } from './auth/session.js';
import { authRouter } from './routes/auth.js';
import { usersRouter } from './routes/users.js';
import { sessionsRouter } from './auth/sessionsRoutes.js';
import { corpsRouter } from './routes/corps.js';
import { policiesRouter } from './routes/policies.js';
import { overviewRouter } from './routes/overview.js';
import { agentsRouter } from './edge/agents.js';
import { agentApiRouter } from './edge/agentApi.js';
import { eventsRouter } from './routes/events.js';
import { eventSearchRouter } from './events/search.js';
import { metricsRouter } from './routes/metrics.js';
import { downtimeRouter } from './monitor/downtime.js';
import { incidentsRouter } from './incident/routes.js';
import { reportRouter } from './report/routes.js';
import { guideRouter } from './guide/routes.js';
import { askRouter } from './ask/routes.js';
import { suggestRouter } from './policy/suggestRoutes.js';
import { insightsRouter } from './insight/routes.js';
import { notifyRouter } from './notify/routes.js';
import { settingsRouter, getSecurity } from './settings.js';
import { certsRouter } from './cert/certs.js';
import { storageRouter } from './storage/storage.js';
import { networkRouter } from './network/network.js';
import { infraRouter } from './infra/summary.js';
import { transfersRouter } from './transfer/transfers.js';
import { checksRouter } from './checks/checks.js';
import { scheduleRouter } from './monitor/schedule.js';
import { inventoryRouter } from './inventory/routes.js';
import { sloRouter } from './slo/routes.js';
import { groupMonitorRouter } from './groupmon/routes.js';
import { computeRouter } from './compute/routes.js';
import { serviceRouter } from './service/routes.js';
import { baselinesRouter } from './baseline/baselines.js';
import { vmsRouter } from './vms/routes.js';
import { datastoresRouter } from './datastore/routes.js';
import { clustersRouter } from './cluster/routes.js';
import { capacityRouter } from './capacity/routes.js';
import { bindKey } from './auth/secretBox.js';
import { needsOtpEnrollment } from './auth/access.js';
import { sealLegacyUrls } from './notify/notify.js';
import { HttpError } from './validate.js';
import { timelineRouter } from './timeline/timeline.js';
import { oncallRouter } from './oncall/oncall.js';
import { calendarRouter } from './calendar/calendar.js';
import { searchRouter } from './search/search.js';
import { hostmapRouter } from './hostmap/hostmap.js';
import { backupRouter, bindBackupDir } from './backup/backup.js';
import { fleetRouter } from './edge/fleet.js';
import { connTestRouter } from './conntest/conntest.js';
import { apiKeysRouter, apiKeyMiddleware } from './apikeys/apikeys.js';
import { savedViewsRouter } from './views/savedViews.js';
import { dashboardsRouter } from './dashboard/dashboards.js';
import { logsRouter } from './logs/logs.js';

export function createApp(db, { webDist = null, secureCookie = false, secretKey = null, backupDir = null } = {}) {
  // 키를 주지 않으면(테스트) 실행 동안만 쓰는 키 — 재시작하면 OTP 비밀을 풀 수 없으므로 운영(index.js)은 반드시 넘긴다.
  const key = secretKey || crypto.randomBytes(32);
  bindKey(db, key);
  bindBackupDir(db, backupDir); // 없으면(테스트·메모리 DB) 백업을 하지 않는다
  sealLegacyUrls(db); // 예전 판이 평문으로 둔 웹훅 주소를 암호화한다(한 번, 한 트랜잭션)
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  // CSV 가져오기·엣지 보고·VM 목록만 큰 본문을 받는다. 나머지 API 는 256KB.
  const bigJson = express.json({ limit: '8mb' });
  const smallJson = express.json({ limit: '256kb' });
  app.use((req, res, next) => (/^\/api\/corps\/\d+\/devices\/import$|^\/api\/agent\/v1\/(report|vms)$/.test(req.path) ? bigJson : smallJson)(req, res, next));
  app.use(sessionMiddleware(db));
  app.use(apiKeyMiddleware(db)); // Bearer dvck_… — 허용된 GET 만
  // OTP 의무 역할인데 아직 등록하지 않은 사용자 — 내 정보·로그아웃·비밀번호·OTP 등록 말고는 403.
  const OTP_ENROLL_OK = /^\/api\/(health|auth\/(me|logout|password|otp|otp\/setup|otp\/enable))$/;
  app.use((req, res, next) => {
    if (!req.user) return next();
    req.user.otpEnrollmentRequired = needsOtpEnrollment(req.user, getSecurity(db).otpRequiredRoles);
    if (req.user.otpEnrollmentRequired && req.path.startsWith('/api/') && !OTP_ENROLL_OK.test(req.path)) {
      return res.status(403).json({ error: 'otp_enrollment_required', message: '이 계정은 2단계 인증(OTP) 등록이 필요합니다. 내 계정에서 먼저 등록하세요.' });
    }
    next();
  });

  // 상태를 바꾸는 요청은 JSON 만 받는다(폼 POST 를 이용한 교차 사이트 요청 차단 — SameSite 쿠키와 이중 방어).
  app.use('/api', (req, res, next) => {
    const ct = req.headers['content-type'];
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && ct && !/^application\/json\s*(;|$)/i.test(ct)) {
      return res.status(415).json({ error: 'unsupported_media_type' });
    }
    next();
  });

  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use('/api', sessionsRouter(db));
  app.use('/api/auth', authRouter(db, { secureCookie, secretKey: key }));
  app.use('/api/users', usersRouter(db));
  app.use('/api/agent/v1', agentApiRouter(db));
  app.use('/api/corps', agentsRouter(db));
  app.use('/api/corps', connTestRouter(db));
  app.use('/api/corps', corpsRouter(db));
  app.use('/api/policies', policiesRouter(db));
  app.use('/api', eventSearchRouter(db));
  app.use('/api', eventsRouter(db));
  app.use('/api', metricsRouter(db));
  app.use('/api', downtimeRouter(db));
  app.use('/api', incidentsRouter(db));
  app.use('/api', insightsRouter(db));
  app.use('/api', suggestRouter(db));
  app.use('/api', askRouter(db));
  app.use('/api', guideRouter(db));
  app.use('/api', reportRouter(db));
  app.use('/api/notify', notifyRouter(db));
  app.use('/api', settingsRouter(db));
  app.use('/api', certsRouter(db));
  app.use('/api', storageRouter(db));
  app.use('/api', networkRouter(db));
  app.use('/api', infraRouter(db));
  app.use('/api', transfersRouter(db));
  app.use('/api', checksRouter(db));
  app.use('/api', scheduleRouter(db));
  app.use('/api', inventoryRouter(db));
  app.use('/api', timelineRouter(db));
  app.use('/api', oncallRouter(db));
  app.use('/api', calendarRouter(db));
  app.use('/api', searchRouter(db));
  app.use('/api', hostmapRouter(db));
  app.use('/api', backupRouter(db));
  app.use('/api', fleetRouter(db));
  app.use('/api', apiKeysRouter(db));
  app.use('/api', savedViewsRouter(db));
  app.use('/api', dashboardsRouter(db));
  app.use('/api', logsRouter(db));
  app.use('/api', sloRouter(db));
  app.use('/api', groupMonitorRouter(db));
  app.use('/api', computeRouter(db));
  app.use('/api', serviceRouter(db));
  app.use('/api', baselinesRouter(db));
  app.use('/api', vmsRouter(db));
  app.use('/api', datastoresRouter(db));
  app.use('/api', clustersRouter(db));
  app.use('/api', capacityRouter(db));
  app.use('/api', overviewRouter(db));
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found' }));

  if (webDist && fs.existsSync(path.join(webDist, 'index.html'))) {
    app.use(express.static(webDist, { index: false }));
    app.get('*', (_req, res) => res.sendFile(path.join(webDist, 'index.html')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      const body = { error: err.error, message: err.message };
      if (err.violations) body.violations = err.violations;
      return res.status(err.status).json(body);
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'too_large' });
    console.error('[error]', err);
    res.status(500).json({ error: 'internal' });
  });
  return app;
}
