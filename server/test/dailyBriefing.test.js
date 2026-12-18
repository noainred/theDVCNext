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
  const g = buildDailyPayload('generic', b, '2026-12-19');
  assert.deepEqual([g.phase, g.daily.date, g.daily.incidents.open], ['daily', '2026-12-19', 2]);
  assert.equal(typeof dailyBriefing, 'function');
});
