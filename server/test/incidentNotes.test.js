// 사건 메모·타임라인 — 권한(법인 관리자·운영자만 쓰기, 중앙 403, 범위 밖 404), 지우기(본인·법인 관리자),
// 타임라인 순서·한꺼번에 확인 묶기·담당자 지정 기록·이벤트 상한, 회고 초안에 메모가 실리는지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { incidentTimeline, TIMELINE_MAX } from '../src/incident/timeline.js';

test('사건 메모 권한·지우기·타임라인·회고', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-n1' })).body.id;
    const dev2 = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-n2' })).body.id;
    const ids = Object.fromEntries(t.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
    const start = Date.parse('2026-12-01T00:00:00Z');
    const inc = Number(t.db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count) VALUES (?, ?, ?, ?, 2)')
      .run(s.kr.id, s.krDc1.id, start, start).lastInsertRowid);
    const ins = t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, acked_by, acked_at, detail, incident_id) VALUES (?, ?, 'down', ?, ?, ?, ?, '', ?)");
    ins.run(s.kr.id, dev, start, null, ids.krop, start + 5 * 60000, inc);
    ins.run(s.kr.id, dev2, start + 60000, start + 30 * 60000, ids.krop, start + 5 * 60000, inc); // 같은 사람·같은 시각 확인 → 한 줄

    const base = `/api/corps/${s.kr.id}/incidents/${inc}`;
    // 권한
    assert.equal((await t.call(s.tok.krview, 'POST', `${base}/notes`, { text: '보는 중' })).status, 403);
    assert.equal((await t.call(s.tok.admin, 'POST', `${base}/notes`, { text: '중앙' })).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'POST', `${base}/notes`, { text: '남의 법인' })).status, 404);
    assert.equal((await t.call(s.tok.krop, 'POST', `${base}/notes`, { text: '   ' })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'POST', `${base}/notes`, { text: 'x'.repeat(2001) })).status, 400);
    assert.equal((await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/incidents/99999/notes`, { text: '없음' })).status, 404);

    const n1 = await t.call(s.tok.krop, 'POST', `${base}/notes`, { text: '스위치 쪽 확인 중', extra: 'drop' });
    assert.equal(n1.status, 201); assert.equal(n1.body.username, 'krop'); assert.equal(n1.body.extra, undefined);
    const n2 = (await t.call(s.tok.kradmin, 'POST', `${base}/notes`, { text: '관리자 메모' })).body;

    // 조회 — 뷰어도 타임라인을 본다. 지우기 표시는 권한대로.
    let d = (await t.call(s.tok.krview, 'GET', base)).body;
    let notes = d.timeline.items.filter((x) => x.type === 'note');
    assert.deepEqual(notes.map((x) => x.detail), ['스위치 쪽 확인 중', '관리자 메모']);
    assert.ok(notes.every((x) => !x.canDelete));
    d = (await t.call(s.tok.krop, 'GET', base)).body;
    assert.deepEqual(d.timeline.items.filter((x) => x.type === 'note').map((x) => x.canDelete), [true, false]); // 운영자는 자기 것만
    d = (await t.call(s.tok.kradmin, 'GET', base)).body;
    assert.deepEqual(d.timeline.items.filter((x) => x.type === 'note').map((x) => x.canDelete), [true, true]); // 법인 관리자는 모두

    // 순서·묶기
    const items = d.timeline.items;
    assert.equal(items[0].type, 'incident'); assert.equal(items[0].phase, 'open');
    const acks = items.filter((x) => x.type === 'event' && x.phase === 'ack');
    assert.equal(acks.length, 1); assert.match(acks[0].title, /이벤트 2건 한꺼번에 확인/); assert.equal(acks[0].user, 'krop');
    assert.ok(items.some((x) => x.phase === 'close' && x.type === 'event' && x.durationMs === 29 * 60000));
    for (let i = 1; i < items.length; i++) assert.ok(items[i - 1].ts <= items[i].ts, '시각순');

    // 지우기 — 운영자는 남의 메모 403, 자기 것 204. 중앙·뷰어 403, 범위 밖 404.
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${base}/notes/${n2.id}`)).status, 403);
    assert.equal((await t.call(s.tok.krview, 'DELETE', `${base}/notes/${n1.body.id}`)).status, 403);
    assert.equal((await t.call(s.tok.admin, 'DELETE', `${base}/notes/${n1.body.id}`)).status, 403);
    assert.equal((await t.call(s.tok.usadmin, 'DELETE', `${base}/notes/${n1.body.id}`)).status, 404);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${base}/notes/abc`)).status, 400);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${base}/notes/${n1.body.id}`)).status, 204);
    assert.equal((await t.call(s.tok.krop, 'DELETE', `${base}/notes/${n1.body.id}`)).status, 404);
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `${base}/notes/${n2.id}`)).status, 204);

    // 담당자 지정·메모 삭제는 감사 기록으로 타임라인에 남는다.
    await t.call(s.tok.kradmin, 'PUT', `${base}/assignee`, { userId: ids.krop });
    await t.call(s.tok.kradmin, 'POST', `${base}/notes`, { text: '원인: 전원 모듈\n교체 예정 | 내일' });
    d = (await t.call(s.tok.krview, 'GET', base)).body;
    const actions = d.timeline.items.filter((x) => x.type === 'action').map((x) => x.title);
    assert.deepEqual(actions.filter((x) => x === '사건 메모 삭제').length, 2);
    assert.ok(actions.includes('담당자 지정 → krop'));
    assert.equal(d.timeline.items.filter((x) => x.type === 'note').length, 1);

    // 회고 초안에 메모·담당자 지정이 실린다(줄바꿈·파이프는 표를 깨지 않게).
    const m = (await t.call(s.tok.krview, 'GET', `${base}/postmortem`)).body.markdown;
    assert.match(m, /사건 메모 — kradmin: 원인: 전원 모듈 교체 예정 \\\| 내일/);
    assert.match(m, /담당자 지정 → krop — kradmin/);

    // 감사 기록
    const acts = t.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'incident.note%'").all().map((x) => x.action);
    assert.equal(acts.filter((a) => a === 'incident.note').length, 3);
    assert.equal(acts.filter((a) => a === 'incident.note_delete').length, 2);

    // 이벤트 기록 상한 — 사람의 기록은 남기고 이벤트 줄만 자른다.
    const big = Number(t.db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count) VALUES (?, ?, ?, ?, 0)')
      .run(s.kr.id, s.krDc1.id, start, start).lastInsertRowid);
    const many = t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail, incident_id) VALUES (?, ?, 'check', ?, ?, '', ?)");
    for (let i = 0; i < TIMELINE_MAX; i++) many.run(s.kr.id, dev, start + i * 1000, start + i * 1000 + 500, big);
    t.db.prepare("INSERT INTO incident_notes (incident_id, corp_id, text, username, created_at) VALUES (?, ?, '마지막 메모', 'krop', ?)").run(big, s.kr.id, start + 10 * 86400000);
    const tl = incidentTimeline(t.db, t.db.prepare('SELECT * FROM incidents WHERE id = ?').get(big));
    assert.equal(tl.omitted, TIMELINE_MAX); // 이벤트 줄 2×MAX 중 MAX 만
    assert.equal(tl.items.filter((x) => x.type === 'event').length, TIMELINE_MAX);
    assert.equal(tl.items.at(-1).detail, '마지막 메모');
  } finally { await t.close(); }
});
