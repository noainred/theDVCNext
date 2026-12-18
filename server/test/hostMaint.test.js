// vCenter 유지보수 모드 — 기록(처음 본 시각 유지·거짓이면 지움·값 없으면 그대로·ESXi 만), 알림 자동 무음(설정·2시간 소식 기준),
// 장비 상세·용량 요약·목록(범위·오래됨), 설정 부분 저장 검증, 아침 요약 줄, 법인 이관 때 지움.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { muteOf } from '../src/monitor/downtime.js';
import { buildDailyPayload } from '../src/notify/daily.js';

const DAY = 86400000;

test('muteOf — 점검 시간·운영 상태가 먼저, 그다음 vCenter 유지보수 모드', () => {
  assert.equal(muteOf({ id: 1, tags: [], status: 'active' }, []), null);
  assert.deepEqual(muteOf({ id: 1, tags: [], status: 'active', vcMaint: true }, []), { until: null, reason: 'vCenter 유지보수 모드', downtimeId: null, vcMaint: true });
  assert.equal(muteOf({ id: 1, tags: [], status: 'maintenance', vcMaint: true }, []).reason, '운영 상태가 점검');
  assert.equal(muteOf({ id: 1, tags: [], status: 'active', vcMaint: true }, [{ id: 7, device_id: 1, ends_at: 99, reason: '패치' }]).downtimeId, 7);
});

test('아침 요약 — 오래된 유지보수 모드 줄', () => {
  const b = { corps: ['KR'], incidents: { open: 0, unassigned: 0 }, events: { open: 0, unacked: 0, byKind: [] }, last24h: { opened: 0, closed: 0 },
    capacity: { clusterOver: 0, clusterTight: 0, datastoreHot: 0, datastoreInaccessible: 0, soon: 0, maintLong: 2, maintLongDays: 3 }, schedule: { downtime: 0, oncall: 0, cert: 0, lifecycle: 0 }, oncall: [] };
  assert.match(buildDailyPayload('slack', b, '2026-12-18').text, /- 용량: 유지보수 모드 3일 넘음 2/);
});

test('보고 → 기록·무음·상세·용량·목록·설정', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, usDc1 } = s;
    const mk = async (corp, dc, tk, type, name) => (await t.call(tk, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name })).body.id;
    const esxA = await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'esx-a');
    const esxB = await mk(kr, krDc1, tok.kradmin, 'esxi_host', 'esx-b');
    const srv = await mk(kr, krDc1, tok.kradmin, 'server', 'srv-1');
    const usEsx = await mk(us, usDc1, tok.usadmin, 'esxi_host', 'us-esx');
    await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'hook', format: 'generic', url: 'http://127.0.0.1:9/x' });
    const agent = async (corp) => (await t.call(tok.admin, 'POST', `/api/corps/${corp.id}/agents`, { name: `e-${corp.id}` })).body.token;
    const krTok = await agent(kr); const usTok = await agent(us);
    const report = (token, devices, collectedAt = Date.now()) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }) }).then((r) => r.json());
    const row = (id) => t.db.prepare('SELECT * FROM host_maintenance WHERE device_id = ?').get(id);

    // 참 → 기록. 서버 장비에 실려 온 값·참/거짓이 아닌 값은 버린다.
    await report(krTok, [{ name: 'esx-a', state: 'up', vcMaintenance: true }, { name: 'esx-b', state: 'up', vcMaintenance: 'true' }, { name: 'srv-1', state: 'up', vcMaintenance: true }]);
    await report(usTok, [{ name: 'us-esx', state: 'up', vcMaintenance: true }]);
    const since = row(esxA).since;
    assert.ok(since); assert.equal(row(esxB), undefined); assert.equal(row(srv), undefined);

    // 같은 보고에서 꺼짐 → 이벤트는 남기되 무음, 알림 대기열 없음
    await new Promise((r) => setTimeout(r, 5));
    await report(krTok, [{ name: 'esx-a', state: 'down', vcMaintenance: true }, { name: 'esx-b', state: 'down', vcMaintenance: false }]);
    assert.equal(row(esxA).since, since); // 처음 본 시각 유지
    const evA = t.db.prepare("SELECT * FROM events WHERE device_id = ? AND kind = 'down'").get(esxA);
    const evB = t.db.prepare("SELECT * FROM events WHERE device_id = ? AND kind = 'down'").get(esxB);
    assert.deepEqual([evA.muted, evB.muted], [1, 0]);
    assert.equal(t.db.prepare('SELECT COUNT(*) n FROM notify_outbox WHERE event_id = ?').get(evA.id).n, 0);
    assert.ok(t.db.prepare('SELECT COUNT(*) n FROM notify_outbox WHERE event_id = ?').get(evB.id).n > 0);

    // 장비 상세 — 무음 이유와 유지보수 모드 정보
    let d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esxA}`)).body;
    assert.equal(d.muted.reason, 'vCenter 유지보수 모드');
    assert.deepEqual([d.vcMaintenance.days, d.vcMaintenance.long, d.vcMaintenance.muted], [0, false, true]);
    assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${srv}`)).body.vcMaintenance, null);
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${evA.id}/guide`)).body;
    assert.ok(JSON.stringify(g).includes('vCenter 유지보수 모드라'));

    // 값이 없는 보고(옛 엣지)는 기록을 건드리지 않는다
    await report(krTok, [{ name: 'esx-a', state: 'down' }]);
    assert.ok(row(esxA));

    // 오래됨 — 처음 본 시각을 4일 전으로 돌리면 용량 요약·목록에 '오래됨'
    t.db.prepare('UPDATE host_maintenance SET since = ? WHERE device_id = ?').run(Date.now() - 4 * DAY, esxA);
    const cap = (await t.call(tok.krview, 'GET', '/api/capacity/summary')).body;
    assert.deepEqual([cap.maintLongDays, cap.corps.length, cap.totals.maint], [3, 1, { hosts: 1, long: 1 }]); // 법인 사용자는 자기 법인만
    const capAll = (await t.call(tok.cview, 'GET', '/api/capacity/summary')).body;
    assert.deepEqual(capAll.totals.maint, { hosts: 2, long: 1 });
    let list = (await t.call(tok.krview, 'GET', '/api/capacity/maintenance')).body;
    assert.deepEqual(list.rows.map((r) => [r.name, r.days, r.long, r.state]), [['esx-a', 4, true, 'down']]);
    assert.deepEqual([list.longDays, list.muting], [3, true]);
    assert.equal((await t.call(tok.krview, 'GET', `/api/capacity/maintenance?corpId=${us.id}`)).status, 404);
    list = (await t.call(tok.cview, 'GET', '/api/capacity/maintenance?long=1')).body;
    assert.deepEqual(list.rows.map((r) => r.name), ['esx-a']);

    // 설정 — 부분 저장·검증·권한. 무음 끄면 무음이 풀린다(이미 열린 이벤트는 그대로).
    assert.equal((await t.call(tok.cview, 'PUT', '/api/settings/alerting', { vcMaintMute: false })).status, 403);
    for (const b of [{ vcMaintMute: 'no' }, { maintLongDays: 0 }, { maintLongDays: 91 }, { maintLongDays: 2.5 }]) {
      assert.equal((await t.call(tok.admin, 'PUT', '/api/settings/alerting', b)).status, 400, JSON.stringify(b));
    }
    const put = (await t.call(tok.admin, 'PUT', '/api/settings/alerting', { vcMaintMute: false, maintLongDays: 7 })).body;
    assert.deepEqual(put, { flapCount: 4, flapWindowMin: 60, vcMaintMute: false, maintLongDays: 7 }); // 플래핑 값은 그대로
    d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esxA}`)).body;
    assert.equal(d.muted, null);
    assert.deepEqual([d.vcMaintenance.long, d.vcMaintenance.muted], [false, false]);
    await t.call(tok.admin, 'PUT', '/api/settings/alerting', { vcMaintMute: true, maintLongDays: 3 });

    // 소식이 2시간 넘게 끊기면 무음이 풀리고 목록에서도 빠진다
    t.db.prepare('UPDATE host_maintenance SET seen_at = ? WHERE device_id = ?').run(Date.now() - 3 * 3600000, esxA);
    assert.equal((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esxA}`)).body.muted, null);
    assert.equal((await t.call(tok.krview, 'GET', '/api/capacity/maintenance')).body.rows.length, 0);

    // 늦게 온 옛 '거짓' 은 새 '참' 을 지우지 않는다 · 새 거짓은 지운다
    await report(krTok, [{ name: 'esx-a', state: 'up', vcMaintenance: true }]);
    await report(krTok, [{ name: 'esx-a', state: 'up', vcMaintenance: false }], Date.now() - 60000);
    assert.ok(row(esxA));
    await report(krTok, [{ name: 'esx-a', state: 'up', vcMaintenance: false }]);
    assert.equal(row(esxA), undefined);

    // 법인 이관 때 지운다
    assert.ok(row(usEsx));
    const tr = await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/devices/${usEsx}/transfer`, { toCorpId: kr.id });
    assert.equal(tr.status, 201, JSON.stringify(tr.body));
    const acc = await t.call(tok.kradmin, 'POST', `/api/transfers/${tr.body.id}/accept`, { datacenterId: krDc1.id });
    assert.equal(acc.status, 200, JSON.stringify(acc.body));
    assert.equal(row(usEsx), undefined);
  } finally { await t.close(); }
});
