// 점검 시간 '하위 장비 포함' — 상위 장비를 점검하면 그 아래 사슬 전체가 무음. 범위 미리보기, 검증(장비 범위에서만), 장비 목록의 무음 표시.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('점검 시간 하위 장비 포함', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, extra = {}) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'network', name, ...extra })).body;
    const core = await mk('core'); const tor = await mk('tor', { upstreamId: core.id });
    await mk('h1', { upstreamId: tor.id }); await mk('h2', { upstreamId: tor.id }); await mk('other');
    const base = `/api/corps/${s.kr.id}/downtimes`;

    let r = (await t.call(s.tok.krview, 'GET', `${base}/preview?deviceName=tor&includeDownstream=1`)).body;
    assert.equal(r.count, 3); assert.deepEqual(r.devices.map((d) => d.name), ['h1', 'h2', 'tor']);
    assert.equal((await t.call(s.tok.krview, 'GET', `${base}/preview?deviceName=tor`)).body.count, 1);
    assert.equal((await t.call(s.tok.krview, 'GET', `${base}/preview?tagFilter=x:y&includeDownstream=1`)).status, 400);
    assert.equal((await t.call(s.tok.krview, 'GET', `${base}/preview`)).body.count, 5);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `${base}/preview`)).status, 404);

    assert.equal((await t.call(s.tok.kradmin, 'POST', base, { includeDownstream: true, durationMinutes: 30 })).status, 400);
    const dt = (await t.call(s.tok.krop, 'POST', base, { deviceName: 'core', includeDownstream: true, durationMinutes: 30, reason: '코어 교체' })).body;
    assert.equal(dt.includeDownstream, true);
    const devs = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const muted = devs.filter((d) => d.muted).map((d) => d.name).sort();
    assert.deepEqual(muted, ['core', 'h1', 'h2', 'tor']);
    // 하위 포함이 아닌 점검은 그 장비만
    await t.call(s.tok.krop, 'DELETE', `${base}/${dt.id}`);
    await t.call(s.tok.krop, 'POST', base, { deviceName: 'tor', durationMinutes: 30 });
    assert.deepEqual((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body.filter((d) => d.muted).map((d) => d.name), ['tor']);

    // 반복 일정도 하위 포함
    const d = new Date(); const wd = d.getUTCDay() || 7; const mins = Math.max(0, d.getUTCHours() * 60 + d.getUTCMinutes() - 5);
    const startTime = `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
    const sbase = `/api/corps/${s.kr.id}/downtime-schedules`;
    assert.equal((await t.call(s.tok.krop, 'POST', sbase, { weekdays: [wd], startTime, durationMinutes: 60, timezone: 'UTC', includeDownstream: true })).status, 400);
    const sc = (await t.call(s.tok.krop, 'POST', sbase, { deviceName: 'core', weekdays: [wd], startTime, durationMinutes: 60, timezone: 'UTC', includeDownstream: true })).body;
    assert.equal(sc.includeDownstream, true);
    assert.deepEqual((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body.filter((x) => x.muted).map((x) => x.name).sort(), ['core', 'h1', 'h2', 'tor']);
  } finally { await t.close(); }
});
