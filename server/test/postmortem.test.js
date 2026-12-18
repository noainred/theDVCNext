// 사건 회고 초안 — 개요·지표(MTTA·MTTR)·원인 후보·시간순 기록·조치 기록, 시간대 적용, 표를 깨는 문자 처리, 범위 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('사건 회고 초안', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-pm' })).body.id;
    const ids = Object.fromEntries(t.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
    const start = Date.parse('2026-12-01T00:00:00Z'); // 09:00 KST
    const inc = Number(t.db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count, closed_at, assignee_id) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(s.kr.id, s.krDc1.id, start, start, start + 90 * 60000, ids.krop).lastInsertRowid);
    const ev = Number(t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, acked_by, acked_at, detail, incident_id) VALUES (?, ?, 'down', ?, ?, ?, ?, ?, ?)")
      .run(s.kr.id, dev, start, start + 90 * 60000, ids.krop, start + 12 * 60000, '응답 없음 | ping', inc).lastInsertRowid);
    t.db.prepare("INSERT INTO event_notes (corp_id, event_id, device_id, device_name, device_type, kind, text, username, created_at) VALUES (?, ?, ?, 'kr-pm', 'server', 'down', ?, 'krop', ?)")
      .run(s.kr.id, ev, dev, '전원 재인가\n후 복구', start + 60 * 60000);

    const url = `/api/corps/${s.kr.id}/incidents/${inc}/postmortem`;
    let r = await t.call(s.tok.krview, 'GET', url);
    assert.equal(r.status, 200);
    const m = r.body.markdown;
    assert.match(m, /^# 사건 #\d+ 회고 \(초안\)/);
    assert.match(m, /기간: 2026\. 12\. 01\. 09:00 ~ 2026\. 12\. 01\. 10:30 \(1시간 30분\)/);
    assert.match(m, /\| 첫 확인까지\(MTTA\) \| 12분 \|/);
    assert.match(m, /\| 전체 복구까지\(MTTR\) \| 1시간 30분 \|/);
    assert.match(m, /담당자: krop/);
    assert.match(m, /## 원인 후보 \(추정\)/);
    assert.match(m, /kr-pm 장애 발생 — 응답 없음 \\\| ping/); // 파이프는 표를 깨지 않게
    assert.match(m, /조치 기록 — krop: 전원 재인가 후 복구/); // 줄바꿈은 한 줄로
    assert.match(m, /- \[ \] \(작업 · 담당 · 기한\)/);
    assert.equal(r.body.filename, `incident-${inc}-postmortem.md`);

    r = await t.call(s.tok.krview, 'GET', `${url}?tz=America/New_York`);
    assert.equal(r.body.tz, 'America/New_York');
    assert.match(r.body.markdown, /기간: 2026\. 11\. 30\. 19:00/);
    assert.equal((await t.call(s.tok.krview, 'GET', `${url}?tz=Bad/Zone`)).body.tz, 'Asia/Seoul');
    assert.equal((await t.call(s.tok.usadmin, 'GET', url)).status, 404);
  } finally { await t.close(); }
});
