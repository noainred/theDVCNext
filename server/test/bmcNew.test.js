// BMC 새 위험 기록 → 이벤트 'bmclog'(hwlog/bmcNew.js) — 기준선·새 기록·옛 기록·시각 모름·잘린 시각·하드웨어 이벤트와 겹침·24시간 뒤 닫힘·정리.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { logSig, bmcNewDetail, pruneBmcSeen } from '../src/hwlog/bmcNew.js';
import { diffConditions, falseKinds } from '../src/edge/events.js';

test('서명·내용 한 줄 — 잘린 시각은 시각을 빼고 서명한다', () => {
  const l = { at: 1000, severity: 'critical', message: 'PS1 input lost', msgId: 'PSU0003' };
  assert.equal(logSig(l, 2000), '1000|PSU0003|critical|PS1 input lost');
  assert.equal(logSig({ ...l, at: 2000 }, 2000), '?|PSU0003|critical|PS1 input lost'); // 받은 시각으로 잘림
  assert.equal(logSig({ ...l, at: null }), '?|PSU0003|critical|PS1 input lost');
  const at = Date.UTC(2026, 11, 17, 18, 5); // KST 12-18 03:05
  assert.equal(bmcNewDetail({ count: 2, latest: { at, message: 'PS1 input lost' } }), 'BMC 위험 기록(BMC 시각 12-18 03:05): PS1 input lost 외 1건');
  assert.equal(bmcNewDetail({ count: 1, latest: { at: null, message: 'x' } }), 'BMC 위험 기록(시각 모름): x');
});

test('판정 — 하드웨어 상태가 경고·위험이면 새로 열지 않고, 판정 근거가 없으면 그대로 둔다', () => {
  const bn = { count: 1, latest: { at: 1, message: 'm' } };
  assert.deepEqual(diffConditions({ hardware: { health: 'ok' }, bmcNew: bn }, {}, new Set()).open.map((o) => [o.kind, o.value]), [['bmclog', 1]]);
  assert.deepEqual(diffConditions({ bmcNew: bn }, {}, new Set()).open.map((o) => o.kind), ['bmclog']); // 상태 모름 — 연다
  const crit = diffConditions({ hardware: { health: 'critical', components: [] }, bmcNew: bn }, {}, new Set());
  assert.deepEqual(crit.open.map((o) => o.kind), ['hardware']);
  // 이미 열려 있으면 상태가 나빠져도 값만 갱신
  assert.deepEqual(diffConditions({ hardware: { health: 'warning', components: [] }, bmcNew: { ...bn, count: 2 } }, {}, new Set(['bmclog', 'hardware'])).update, [{ kind: 'bmclog', value: 2 }]);
  assert.deepEqual(diffConditions({ bmcNew: { count: 0, latest: null } }, {}, new Set(['bmclog'])).close, ['bmclog']);
  assert.deepEqual(diffConditions({}, {}, new Set(['bmclog'])).close, []); // 근거 없음 — 그대로
  assert.ok(falseKinds({ bmcNew: { count: 0, latest: null } }, {}).includes('bmclog'));
  assert.ok(!falseKinds({}, {}).includes('bmclog'));
});

test('보고 흐름 — 기준선은 알리지 않고, 새 위험 기록만 열고, 24시간 뒤 닫는다', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const dev = async (name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name })).body.id;
    const a = await dev('kr-srv-01');
    const b = await dev('kr-srv-02');
    const c = await dev('kr-srv-03');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const now = Date.now();
    const H = 3600000;
    const post = async (collectedAt, devices) => {
      const r = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt, devices }) });
      assert.equal(r.status, 200);
      return r.json();
    };
    const ok = (logs) => ({ health: 'ok', components: [{ kind: 'psu', name: 'PS1', health: 'ok' }], logs });
    const open = (id) => t.db.prepare("SELECT id, value, detail FROM events WHERE device_id = ? AND kind = 'bmclog' AND ended_at IS NULL").all(id);
    const seen = (id) => t.db.prepare('SELECT sig, alert FROM bmc_log_seen WHERE device_id = ? ORDER BY sig').all(id);

    const C0 = { at: now - 5 * H, severity: 'critical', message: 'CPU 1 machine check (corrected)', source: 'Sel' };
    const W1 = { at: now - 4 * H, severity: 'warning', message: 'Fan 2 below threshold', source: 'Sel' };
    // 1) 처음 기록을 받는 장비 — 기준선(위험 기록이 있어도 알리지 않음). 옛 엣지(기록 없음)는 아무것도 적지 않는다.
    await post(now - 3 * H, [{ name: 'kr-srv-01', state: 'up', hardware: ok([C0, W1]) }, { name: 'kr-srv-02', state: 'up', hardware: { health: 'ok', components: [] } }]);
    assert.deepEqual(open(a), []);
    assert.deepEqual(seen(a).map((r) => r.alert), [0, 0]);
    assert.deepEqual(seen(b), []);

    // 2) 새 위험 기록 — 알림 대상은 시각을 알고 7일 안인 것만(옛 기록·시각 모름·BMC 시계가 앞서 잘린 기록은 적기만)
    const C1 = { at: now - 2.5 * H, severity: 'critical', message: 'PS1 input lost', msgId: 'PSU0003', source: 'Sel' };
    const OLD = { at: now - 9 * 86400000, severity: 'critical', message: 'Old DIMM error', source: 'Sel' };
    const NOAT = { severity: 'critical', message: 'No timestamp', source: 'Sel' };
    const FUT = { at: now + 10 * 86400000, severity: 'critical', message: 'Clock ahead', source: 'Sel' };
    const W2 = { at: now - 2.4 * H, severity: 'warning', message: 'PS redundancy lost', source: 'Sel' };
    const logs2 = [W2, C1, C0, W1, OLD, NOAT, FUT];
    await post(now - 2 * H, [{ name: 'kr-srv-01', state: 'up', hardware: ok(logs2) }, { name: 'kr-srv-02', state: 'up', hardware: { health: 'ok', components: [], logs: [] } }]);
    let ev = open(a);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].value, 1);
    assert.match(ev[0].detail, /^BMC 위험 기록\(BMC 시각 \d\d-\d\d \d\d:\d\d\): PS1 input lost$/);
    assert.deepEqual(t.db.prepare('SELECT message FROM bmc_log_seen WHERE device_id = ? AND alert = 1').all(a).map((r) => r.message), ['PS1 input lost']);
    const nSeen = seen(a).length;
    assert.equal(nSeen, 7);

    // 3) 같은 기록이 다시 와도 새 이벤트·새 서명 없음(잘린 시각도 같은 서명)
    await post(now - 1.5 * H, [{ name: 'kr-srv-01', state: 'up', hardware: ok(logs2) }]);
    assert.equal(seen(a).length, nSeen);
    ev = open(a);
    assert.equal(ev.length, 1);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM events WHERE device_id = ? AND kind = 'bmclog'").get(a).n, 1);

    // 서버 화면·대응 가이드 — 새 기록 표시
    const srv = (await t.call(tok.krview, 'GET', `/api/compute/servers/${a}`)).body;
    assert.deepEqual(srv.logs.filter((l) => l.isNew).map((l) => l.message), ['PS1 input lost']);
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${ev[0].id}/guide`)).body;
    assert.deepEqual(g.hwLogs.logs.filter((l) => l.isNew).map((l) => l.message), ['PS1 input lost']);
    assert.ok(g.builtin[0].title.startsWith('BMC 새 위험 기록'));
    assert.equal(g.event.kindLabel, 'BMC 새 위험 기록');

    // 4) 전체 상태가 위험이면 하드웨어 이벤트만(같은 기록을 원인 한 줄로 싣는다)
    const C2 = { at: now - 1.2 * H, severity: 'critical', message: 'PS2 input lost', source: 'Sel' };
    await post(now - H, [{ name: 'kr-srv-02', state: 'up', hardware: { health: 'critical', components: [{ kind: 'psu', name: 'PS2', health: 'critical' }], logs: [C2] } }]);
    assert.deepEqual(open(b), []);
    assert.match(t.db.prepare("SELECT detail FROM events WHERE device_id = ? AND kind = 'hardware' AND ended_at IS NULL").get(b).detail, /BMC 기록: PS2 input lost/);
    assert.deepEqual(seen(b).map((r) => r.alert), [1]); // 기록은 '새 기록' 으로 남는다(서버 화면 표시)

    // 4-1) 이 기능 전부터 기록을 받던 장비(하드웨어 최신값에 기록 목록은 있으나 추적 줄 없음)도 기준선 — 올린 직후 한꺼번에 알리지 않는다
    await post(now - 1.1 * H, [{ name: 'kr-srv-03', state: 'up', hardware: ok([C0]) }]);
    t.db.prepare('DELETE FROM bmc_log_seen WHERE device_id = ?').run(c);
    t.db.prepare('DELETE FROM bmc_log_track WHERE device_id = ?').run(c);
    await post(now - H, [{ name: 'kr-srv-03', state: 'up', hardware: ok([C1, C0]) }]);
    assert.deepEqual(open(c), []);
    assert.deepEqual(seen(c).map((r) => r.alert), [0, 0]);
    await post(now - 0.9 * H, [{ name: 'kr-srv-03', state: 'up', hardware: ok([C2, C1, C0]) }]);
    assert.equal(open(c).length, 1); // 그다음 새 기록은 알린다

    // 5) 늦게 온 옛 보고는 건너뛴다
    await post(now - 2.8 * H, [{ name: 'kr-srv-01', state: 'up', hardware: ok([{ at: now - 2.9 * H, severity: 'critical', message: 'Late', source: 'Sel' }]) }]);
    assert.equal(seen(a).length, nSeen);

    // 6) 처음 본 지 24시간이 지나면(시각을 당겨 흉내) 다음 보고에서 닫힌다 — 기록이 계속 보여도 다시 열지 않는다
    t.db.prepare('UPDATE bmc_log_seen SET first_seen_at = first_seen_at - ? WHERE device_id = ?').run(25 * H, a);
    await post(now - 0.5 * H, [{ name: 'kr-srv-01', state: 'up', hardware: ok(logs2) }]);
    assert.deepEqual(open(a), []);
    await post(now, [{ name: 'kr-srv-01', state: 'up', hardware: ok(logs2) }]);
    assert.deepEqual(open(a), []);
    assert.equal(seen(a).length, nSeen);

    // 7) 정리 — 마지막으로 본 지 7일 지난 서명
    assert.equal(pruneBmcSeen(t.db, now + 6 * 86400000), 0);
    assert.equal(pruneBmcSeen(t.db, now + 8 * 86400000), nSeen + 1 + 3);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM bmc_log_track').get().n, 0);
  } finally { await t.close(); }
});
