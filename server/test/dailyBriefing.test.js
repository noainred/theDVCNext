// 아침 요약 — 채널 설정 검사, 현지 시각에 하루 한 번(보내는 창 3시간), 대상 법인만, 수만 담기, 미리보기 권한.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { localClock, sendDailyBriefings, dailyBriefing, buildDailyPayload } from '../src/notify/daily.js';

test('현지 시각', () => {
  const at = Date.UTC(2026, 11, 19, 0, 10); // KST 09:10
  assert.deepEqual(localClock(at, 'Asia/Seoul'), { date: '2026-12-19', minute: 9 * 60 + 10 });
  assert.deepEqual(localClock(at, 'Europe/Warsaw'), { date: '2026-12-19', minute: 1 * 60 + 10 });
});

test('채널 설정 → 정한 시각에 하루 한 번 · 대상 법인만 · 미리보기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    const url = 'https://hooks.example.com/x';
    assert.equal((await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'bad', url, dailyAt: '25:00' })).status, 400);
    assert.equal((await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'bad', url, dailyAt: '09:00', dailyTz: 'Mars/Base' })).status, 400);
    assert.equal((await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'bad', url, onOpen: false, onClose: false })).status, 400);
    // 요약만 보내는 채널(발생·복구 끔)도 만들 수 있다
    const ch = await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'morning', url, onOpen: false, onClose: false, dailyAt: '09:00', targetAll: false, targetCorpIds: [kr.id] });
    assert.equal(ch.status, 201);
    assert.deepEqual([ch.body.dailyAt, ch.body.dailyTz], ['09:00', 'Asia/Seoul']);
    const off = await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'plain', url }); // 기본은 꺼짐
    assert.equal(off.body.dailyAt, '');

    // 재료 — KR 장비 장애 이벤트 1건(미확인), US 이벤트 1건(대상 아님)
    const dev = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'kr-srv-01' })).body.id;
    const at = Date.UTC(2026, 11, 19, 0, 10); // KST 09:10
    t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail) VALUES (?, ?, 'down', ?, '')").run(kr.id, dev, at - 3600000);
    t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, detail) VALUES (?, ?, 'down', ?, '')").run(us.id, dev, at - 3600000);

    assert.equal(sendDailyBriefings(t.db, at - 11 * 60000), 0); // 08:59 — 아직
    assert.equal(sendDailyBriefings(t.db, at), 1);
    assert.equal(sendDailyBriefings(t.db, at + 60000), 0); // 같은 날 두 번 보내지 않는다
    const row = t.db.prepare("SELECT * FROM notify_outbox WHERE phase = 'daily'").get();
    const p = JSON.parse(row.payload);
    assert.equal(row.channel_id, ch.body.id);
    assert.match(p.text, /^\[아침 요약\] 2026-12-19 · KR\n/);
    assert.match(p.text, /열린 이벤트 1건\(미확인 1\) — 장애 1/);
    assert.match(p.text, /지난 24시간: 발생 1 · 복구 0/);
    assert.ok(!p.text.includes('kr-srv-01')); // 장비 이름은 넣지 않는다
    assert.match(p.text, /- 컴퓨팅: (?:하드웨어|살펴볼)/); // 실제 자료로 만든 요약에도 컴퓨팅 줄
    assert.match(p.text, /- 하드웨어·환경\(지난 24시간\): 살펴볼 것 없음/); // 서버가 있는 법인이면 줄이 생긴다(보증·EOL 모름은 세지 않음)
    assert.match(p.text, /- 구성 변경\(지난 24시간\): 없음/); // 실제 자료 — 변경 기록 없음
    // 다음 날 정한 시각에서 3시간 넘게 지났으면 그날은 건너뛴다
    assert.equal(sendDailyBriefings(t.db, at + 86400000 + 3 * 3600000), 0);
    assert.equal(sendDailyBriefings(t.db, at + 2 * 86400000), 1);
    // 끈 채널은 보내지 않는다
    await t.call(tok.admin, 'PATCH', `/api/notify/channels/${ch.body.id}`, { enabled: false });
    assert.equal(sendDailyBriefings(t.db, at + 3 * 86400000), 0);

    // 미리보기 — 중앙 역할만
    const pv = await t.call(tok.cview, 'GET', `/api/notify/channels/${ch.body.id}/daily-preview`);
    assert.equal(pv.status, 200); assert.match(pv.body.text, /\[아침 요약\]/);
    assert.equal((await t.call(tok.kradmin, 'GET', `/api/notify/channels/${ch.body.id}/daily-preview`)).status, 403);
    // 시각 끄기
    const upd = await t.call(tok.admin, 'PATCH', `/api/notify/channels/${off.body.id}`, { dailyAt: '07:30', dailyTz: 'Europe/Warsaw' });
    assert.deepEqual([upd.body.dailyAt, upd.body.dailyTz], ['07:30', 'Europe/Warsaw']);
    assert.equal((await t.call(tok.admin, 'PATCH', `/api/notify/channels/${off.body.id}`, { dailyAt: '' })).body.dailyAt, '');
  } finally { await t.close(); }
});

test('본문 — Slack 은 text 만, generic 은 daily 자료도', () => {
  const b = { corps: ['KR'], incidents: { open: 2, unassigned: 1 }, events: { open: 0, unacked: 0, byKind: [] }, last24h: { opened: 0, closed: 3 },
    capacity: { clusterOver: 1, clusterTight: 0, datastoreHot: 0, datastoreInaccessible: 0, soon: 2 }, schedule: { downtime: 1, oncall: 0, cert: 0, lifecycle: 0 }, oncall: [{ corp: 'KR', user: 'kim' }] };
  const sl = buildDailyPayload('slack', b, '2026-12-19');
  assert.deepEqual(Object.keys(sl), ['text']);
  assert.match(sl.text, /진행 중 사건 2건\(담당 없음 1\)/);
  assert.match(sl.text, /용량: N\+1 부족 1 · 30일 안 가득 참 2/);
  assert.match(sl.text, /앞으로 24시간: 점검 1/);
  assert.match(sl.text, /지금 당번: KR kim/);
  assert.ok(!/컴퓨팅:/.test(sl.text)); // compute 자료가 없으면(이전 형식) 줄 없음
  const withCmp = buildDailyPayload('slack', { ...b, capacity: { ...b.capacity, clusterImbalanced: 1, clusterOvercommit: 2 },
    compute: { hwIssues: 3, rightsizeOver: 12, reclaimVcpu: 40, reclaimMemGb: 96, rightsizeUnder: 2, servicesBad: 1, servicesWarn: 0 } }, '2026-12-19');
  assert.match(withCmp.text, /용량: N\+1 부족 1 · 30일 안 가득 참 2 · 과할당 클러스터 2 · 쏠린 클러스터 1/);
  assert.match(withCmp.text, /- 컴퓨팅: 문제 서비스 1 · 하드웨어 경고 서버 3 · 늘릴 VM 2 · 줄일 VM 12\(vCPU 40·메모리 96GB 되찾음, 추정\)/);
  const withHw = buildDailyPayload('slack', { ...b, compute: { hwIssues: 0, secureWarn: 2, rightsizeOver: 0, rightsizeUnder: 0, servicesBad: 0, servicesWarn: 0 },
    hardware: { inletOverAllowed: 1, inletMaxC: 43, bmcCriticalDevices: 1, refreshPast: 3, refreshSoon: 0, refreshSoonDays: 30 } }, '2026-12-19');
  assert.match(withHw.text, /- 컴퓨팅: 보안 구성 주의 호스트 2\(SSH·Shell·NTP\)\n/);
  assert.match(buildDailyPayload('slack', { ...b, compute: { hwIssues: 0, secureWarn: 0, rebootNeeded: 1, vmOsEol: 13, rightsizeOver: 0, rightsizeUnder: 0, servicesBad: 0, servicesWarn: 0 } }, '2026-12-19').text,
    /- 컴퓨팅: 재부팅 필요 호스트 1 · 지원 끝난 OS VM 13\n/);
  assert.match(buildDailyPayload('slack', { ...b, compute: { hwIssues: 0, vcApplianceIssues: 1, vcBackupIssues: 2, rightsizeOver: 0, rightsizeUnder: 0, servicesBad: 0, servicesWarn: 0 } }, '2026-12-19').text,
    /- 컴퓨팅: vCenter 어플라이언스 이상 1 · vCenter 파일 백업 실패·오래됨 2\n/);
  assert.match(withHw.text, /- 하드웨어·환경\(지난 24시간\): 흡기 32°C 넘은 데이터센터 1\(최고 43°C\) · BMC 위험 기록 서버 1 · 교체 기한 지난 서버 3\n/);
  assert.ok(!/하드웨어·환경/.test(sl.text)); // hardware 자료가 없으면(서버 없는 법인·이전 형식) 줄 없음
  assert.match(buildDailyPayload('slack', { ...b, compute: { hwIssues: 0, rightsizeOver: 0, rightsizeUnder: 0, servicesBad: 0, servicesWarn: 0 } }, '2026-12-19').text, /- 컴퓨팅: 살펴볼 것 없음/);
  // 구성 변경 — 자료가 있으면 종류별 수(CHANGE_CATS 순)와 되풀이 재부팅, 0 이면 '없음', 자료가 없으면(이전 형식) 줄 없음
  const chg = { total: 7, groups: 3, byCat: { boot: 4, version: 2, security: 1 }, repeats: [{ name: 'esx-05', deviceId: 5, n: 4 }], upgrades: [] };
  assert.match(buildDailyPayload('slack', { ...b, changes: chg }, '2026-12-19').text, /- 구성 변경\(지난 24시간\): 버전·빌드 2 · 보안 구성 1 · 재부팅 4 — 되풀이 재부팅 esx-05\(4번\)\n/);
  assert.match(buildDailyPayload('slack', { ...b, changes: { total: 0, groups: 0, byCat: {}, repeats: [], upgrades: [] } }, '2026-12-19').text, /- 구성 변경\(지난 24시간\): 없음\n/);
  assert.ok(!/구성 변경/.test(sl.text));
  const g = buildDailyPayload('generic', b, '2026-12-19');
  assert.deepEqual([g.phase, g.daily.date, g.daily.incidents.open], ['daily', '2026-12-19', 2]);
  assert.equal(typeof dailyBriefing, 'function');
});
