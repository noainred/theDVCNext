// 장비 의존 관계 — 상위 장비 지정 검증(같은 법인·자기 자신·고리), 상위 장비 장애 중 열린 하위 장비 이벤트는 알림 억제(복구 알림도),
// 같은 보고에서 상위·하위가 함께 열려도 순서와 상관없이 억제, 이미 열려 있던 하위 이벤트는 그대로, 사건 원인 후보, 삭제·이관 시 관계 정리.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

test('장비 의존 관계와 하위 알림 억제', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const mk = async (name, type, extra = {}) => (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type, name, ...extra })).body;
    const core = await mk('kr-core', 'network');
    const tor = await mk('kr-tor', 'network', { upstreamId: core.id });
    assert.equal(tor.upstreamId, core.id);
    const h1 = await mk('kr-h1', 'esxi_host', { upstreamId: tor.id });
    const h2 = await mk('kr-h2', 'esxi_host', { upstreamId: tor.id });
    const lone = await mk('kr-lone', 'server');
    const us = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-x' })).body;

    // 검증
    const patch = (id, body, tok = s.tok.kradmin) => t.call(tok, 'PATCH', `/api/corps/${s.kr.id}/devices/${id}`, body);
    assert.equal((await patch(core.id, { upstreamId: core.id })).status, 400);
    assert.equal((await patch(core.id, { upstreamId: h1.id })).status, 400); // 고리
    assert.equal((await patch(lone.id, { upstreamId: us.id })).status, 400); // 다른 법인
    assert.equal((await patch(lone.id, { upstreamId: 999999 })).status, 400);
    assert.equal((await patch(lone.id, { upstreamId: core.id }, s.tok.krview)).status, 403);
    assert.equal((await patch(lone.id, { upstreamId: core.id })).body.upstreamId, core.id);
    assert.equal((await patch(lone.id, { upstreamId: null })).body.upstreamId, null);
    assert.equal((await patch(lone.id, { notes: 'x' })).body.upstreamId, null);
    assert.equal((await patch(h1.id, { notes: 'x' })).body.upstreamId, tor.id); // 다른 필드 수정은 관계를 유지

    const detail = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${tor.id}`)).body.dependency;
    assert.deepEqual(detail.upstream.map((d) => d.name), ['kr-core']);
    assert.deepEqual(detail.downstream.map((d) => d.name), ['kr-h1', 'kr-h2']);
    assert.deepEqual((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${h1.id}`)).body.dependency.upstream.map((d) => d.name), ['kr-tor', 'kr-core']);

    const names = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/device-names`)).body;
    assert.ok(names.some((n) => n.name === 'kr-core' && n.dcCode === 'ICN1'));
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/device-names`)).status, 404);

    // 알림 억제
    const ch = (await t.call(s.tok.admin, 'POST', '/api/notify/channels', { name: '전체', format: 'generic', url: 'https://hooks.example.com/x', targetAll: true, groupIncidents: false })).body;
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const rep = (states) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ devices: Object.entries(states).map(([name, state]) => ({ name, state })) }) }).then((r) => r.json());
    const sent = () => t.db.prepare('SELECT phase, payload FROM notify_outbox WHERE channel_id = ? ORDER BY id').all(ch.id).map((r) => `${r.phase}:${JSON.parse(r.payload).event.device}`);

    await rep({ 'kr-core': 'up', 'kr-tor': 'up', 'kr-h1': 'up', 'kr-h2': 'up', 'kr-lone': 'up' });
    await rep({ 'kr-h2': 'down' }); // 상위가 멀쩡할 때 먼저 죽은 하위 — 알림 나감
    // 같은 보고에서 하위가 상위보다 먼저 나와도 억제(가장 가까운 열린 상위 = tor)
    await rep({ 'kr-h1': 'down', 'kr-tor': 'down', 'kr-lone': 'down' });
    assert.deepEqual(sent(), ['open:kr-h2', 'open:kr-tor', 'open:kr-lone']);
    const h1ev = t.db.prepare("SELECT * FROM events WHERE device_id = ? AND kind = 'down'").get(h1.id);
    const torEv = t.db.prepare("SELECT * FROM events WHERE device_id = ? AND kind = 'down'").get(tor.id);
    assert.equal(h1ev.suppressed_by, torEv.id);
    assert.equal(t.db.prepare("SELECT suppressed_by FROM events WHERE device_id = ? AND kind = 'down'").get(h2.id).suppressed_by, null);
    const evs = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/events?open=1`)).body;
    assert.deepEqual(evs.find((e) => e.deviceName === 'kr-h1').suppressedBy, { eventId: torEv.id, deviceName: 'kr-tor' });
    assert.equal(evs.find((e) => e.deviceName === 'kr-h2').suppressedBy, null);

    // 사건 원인 후보
    const inc = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/incidents/${h1ev.incident_id}`)).body;
    assert.equal(inc.hypotheses[0].title, '상위 장비 장애: kr-tor(네트워크)');
    assert.equal(inc.hypotheses[0].confidence, 'high');

    // 복구 — 억제된 이벤트의 복구 알림도 없음
    await rep({ 'kr-h1': 'up', 'kr-tor': 'up', 'kr-h2': 'up', 'kr-lone': 'up' });
    assert.deepEqual(sent().slice(3).sort(), ['close:kr-h2', 'close:kr-lone', 'close:kr-tor']);

    // 상위의 상위(core)만 죽어도 손자(h1) 억제
    await rep({ 'kr-core': 'down' });
    await rep({ 'kr-h1': 'down' });
    assert.equal(sent().filter((x) => x === 'open:kr-h1').length, 0);
    await rep({ 'kr-core': 'up', 'kr-h1': 'up' });

    // 삭제 — 하위 장비는 상위 없음
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/corps/${s.kr.id}/devices/${h2.id}`)).status, 200);
    assert.equal((await t.call(s.tok.kradmin, 'DELETE', `/api/corps/${s.kr.id}/devices/${tor.id}`)).status, 200);
    assert.equal(t.db.prepare('SELECT upstream_id FROM devices WHERE id = ?').get(h1.id).upstream_id, null);
  } finally { await t.close(); }
});

test('상위 장비 — CSV 가져오기·내보내기와 일괄 수정', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const imp = (csv, dryRun = false) => t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices/import`, { csv, dryRun });
    // 같은 파일의 새 장비를 상위로(순서 무관)
    let r = await imp('datacenter,type,name,상위 장비\nICN1,esxi_host,h1,tor\nICN1,network,tor,core\nICN1,network,core,\nICN1,esxi_host,h2,tor\n');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const up = (name) => t.db.prepare('SELECT u.name FROM devices d LEFT JOIN devices u ON u.id = d.upstream_id WHERE d.name = ?').get(name).name ?? null;
    assert.equal(up('h1'), 'tor'); assert.equal(up('tor'), 'core'); assert.equal(up('core'), null);

    // 오류: 없는 이름 · 자기 자신 · 기존 관계와 고리(core → h1 → tor → core)
    r = await imp('datacenter,name,upstream\nICN1,h2,nope\nICN1,h1,h1\nICN1,core,h1\n');
    assert.equal(r.status, 422);
    assert.deepEqual(r.body.errors.map((e) => e.name), ['h2', 'h1', 'core']);
    assert.match(r.body.errors[2].message, /고리/);
    assert.equal(up('core'), null); // 하나도 안 씀

    // upstream 열이 없으면 관계 유지, 빈 칸이면 지움
    assert.equal((await imp('datacenter,name,owner\nICN1,h1,kim\n')).status, 200);
    assert.equal(up('h1'), 'tor');
    assert.equal((await imp('datacenter,name,upstream\nICN1,h1,\n')).status, 200);
    assert.equal(up('h1'), null);

    // 내보내기
    const csv = await (await fetch(`${t.base}/api/corps/${s.kr.id}/devices/export.csv`, { headers: { authorization: `Bearer ${s.tok.krview}` } })).text();
    assert.match(csv, /,h2,.*,tor\r?\n/);

    // 일괄 수정
    const id = (name) => t.db.prepare('SELECT id FROM devices WHERE name = ?').get(name).id;
    const bulk = (body, tok = s.tok.kradmin) => t.call(tok, 'POST', `/api/corps/${s.kr.id}/devices/bulk`, body);
    r = await bulk({ ids: [id('h1'), id('h2')], upstreamId: id('core') });
    assert.equal(r.status, 200); assert.equal(r.body.updated, 2);
    assert.equal(up('h1'), 'core'); assert.equal(up('h2'), 'core');
    assert.equal((await bulk({ ids: [id('core'), id('h1')], upstreamId: id('tor') })).status, 400); // tor → core 라 고리
    assert.equal((await bulk({ ids: [id('h1')], upstreamId: id('h1') })).status, 400);
    const usDev = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-y' })).body;
    assert.equal((await bulk({ ids: [id('h1')], upstreamId: usDev.id })).status, 400);
    assert.equal((await bulk({ ids: [id('h1')], upstreamId: id('core') }, s.tok.krview)).status, 403);
    r = await bulk({ ids: [id('h1'), id('h2')], upstreamId: null });
    assert.equal(r.body.updated, 2); assert.equal(up('h1'), null);
  } finally { await t.close(); }
});
