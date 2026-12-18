// 장비 활동 타임라인 — 이벤트(발생·확인·복구)·구성 변경·조치 기록·감사 기록(일괄 수정은 id 로) 병합, 범위(다른 법인 404), 종류·기간 필터.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('장비 활동 타임라인', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name })).body;
    const a = await mk('kr-tl-a');
    const b = await mk('kr-tl-b');
    await t.call(s.tok.krop, 'PATCH', `/api/corps/${s.kr.id}/devices/${a.id}`, { owner: '인프라팀' });
    await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/devices/bulk`, { ids: [a.id], addTags: ['env:prod'] });
    await t.call(s.tok.krop, 'POST', `/api/corps/${s.kr.id}/devices/bulk`, { ids: [b.id], addTags: ['env:dev'] }); // b 만 — a 에 섞이면 안 됨

    const T = Date.now();
    const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail, acked_by, acked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const ev = ins.run(s.kr.id, a.id, 'down', T - 3600000, T - 1800000, '응답 없음', null, T - 3000000).lastInsertRowid;
    ins.run(s.kr.id, a.id, 'breach:cpu', T - 40 * 86400000, T - 39 * 86400000, '', null, null); // 기본 30일 밖
    ins.run(s.kr.id, b.id, 'down', T - 600000, null, 'b 장애', null, null); // 다른 장비
    t.db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)').run(s.kr.id, a.id, T - 7200000, 'firmware', '1.0', '1.1');
    t.db.prepare("INSERT INTO event_notes (corp_id, event_id, device_id, device_name, device_type, kind, text, username, created_at) VALUES (?, ?, ?, 'kr-tl-a', 'server', 'down', '전원 재인가', 'kr.op', ?)")
      .run(s.kr.id, ev, a.id, T - 1700000);

    const url = `/api/corps/${s.kr.id}/devices/${a.id}/timeline`;
    let r = await t.call(s.tok.krview, 'GET', url);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const items = r.body.items;
    for (let i = 1; i < items.length; i++) assert.ok(items[i - 1].ts >= items[i].ts, '최신순');
    const titles = items.map((x) => x.title);
    assert.ok(titles.includes('장애 발생') && titles.includes('장애 복구') && titles.includes('장애 확인'));
    assert.ok(!titles.includes('CPU 임계 초과 발생'), '30일 밖 제외');
    assert.ok(!items.some((x) => x.detail === 'b 장애'), '다른 장비 이벤트 제외');
    const close = items.find((x) => x.phase === 'close');
    assert.equal(close.durationMs, 1800000);
    assert.ok(items.some((x) => x.type === 'config' && x.detail === '1.0 → 1.1'));
    assert.ok(items.some((x) => x.type === 'note' && x.detail === '전원 재인가' && x.user === 'kr.op' && x.eventId === Number(ev)));
    const changes = items.filter((x) => x.type === 'change').map((x) => x.action);
    assert.ok(changes.includes('device.create') && changes.includes('device.update'));
    const bulk = items.filter((x) => x.action === 'device.bulk_update');
    assert.equal(bulk.length, 1, '자기 장비가 든 일괄 수정만');
    assert.match(bulk[0].detail, /env:prod/);

    // 종류·기간 필터
    r = await t.call(s.tok.krview, 'GET', `${url}?types=event,bogus&days=60`);
    assert.deepEqual(r.body.types, ['event']);
    assert.ok(r.body.items.every((x) => x.type === 'event'));
    assert.ok(r.body.items.some((x) => x.title === 'CPU 임계 초과 발생'));
    r = await t.call(s.tok.krview, 'GET', `${url}?days=99999`);
    assert.equal(r.body.days, 365);

    // 범위: 다른 법인 사용자 404, 중앙 조회자 200, 다른 법인 장비 id 404
    assert.equal((await t.call(s.tok.usadmin, 'GET', url)).status, 404);
    assert.equal((await t.call(s.tok.cview, 'GET', url)).status, 200);
    const us = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-tl' })).body;
    assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${us.id}/timeline`)).status, 404);
  } finally { await t.close(); }
});
