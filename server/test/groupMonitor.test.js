// 묶음 감시 — 창 판정(값 없는 칸은 유지), 끝난 칸 계산, 권한(전 법인 = 중앙 관리자 · 법인 = 법인 관리자 · 범위 밖 404),
// 발생·복구 알림(대상 채널만, 법인 전체 점검 시간이면 무음), 미리보기(지난 24시간 재연), 정리(하루 넘게 값 없음·모양 바뀜).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { judgeWindow, lastCompleteBucket, refreshGroupMonitors, LAG_SEC } from '../src/groupmon/groupMonitors.js';
import { conditionText } from '../src/groupmon/groupMonitors.js';

test('창 판정 · 끝난 칸', () => {
  const m = { op: '>', threshold: 80 };
  assert.equal(judgeWindow(m, [81, 90, 85]), 'open');
  assert.equal(judgeWindow(m, [81, null, 85]), null); // 값 없는 칸이 섞이면 유지
  assert.equal(judgeWindow(m, [90, 90, 80]), 'close'); // 같으면 넘지 않음
  assert.equal(judgeWindow(m, [90, 90, null]), null);
  assert.equal(judgeWindow({ op: '<', threshold: 10 }, [5, 2]), 'open');
  assert.equal(judgeWindow({ op: '<', threshold: 10 }, [5, 12]), 'close');
  const B = 1800000000 - (1800000000 % 300);
  assert.equal(lastCompleteBucket((B + 300 + LAG_SEC) * 1000), B); // 칸 끝 + LAG 가 지나야 끝난 칸
  assert.equal(lastCompleteBucket((B + 300 + LAG_SEC - 1) * 1000), B - 300);
  assert.equal(conditionText({ metric: 'latency', agg: 'max', op: '>', threshold: 20, forMinutes: 15 }), '디스크 지연 최대 > 20ms 15분');
});

test('묶음 감시 권한 · 판정 · 알림 · 미리보기 · 정리', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, krDc2, usDc1 } = s;
    const mk = (tk, body) => t.call(tk, 'POST', '/api/group-monitors', body);
    const base = { name: 'DC CPU', metric: 'cpu', by: 'datacenter', agg: 'avg', op: '>', threshold: 80, forMinutes: 15 };

    // 검증
    for (const bad of [{ forMinutes: 7 }, { forMinutes: 365 }, { forMinutes: 0 }, { metric: 'bogus' }, { by: 'tag:env' }, { threshold: 'abc' }, { threshold: null }, { type: 'toaster' }, { op: '>=' }, { enabled: 'yes' }, { name: '' }]) {
      assert.equal((await mk(tok.admin, { ...base, ...bad })).status, 400, JSON.stringify(bad));
    }
    // 권한 — 전 법인 = 중앙 관리자만, 법인 = 그 법인 관리자만, 볼 수 없는 법인은 404
    assert.equal((await mk(tok.kradmin, base)).status, 403);
    assert.equal((await mk(tok.cview, base)).status, 403);
    assert.equal((await mk(tok.krop, { ...base, corpId: kr.id })).status, 403);
    assert.equal((await mk(tok.kradmin, { ...base, corpId: us.id })).status, 404);
    assert.equal((await mk(tok.admin, { ...base, corpId: kr.id })).status, 403); // 중앙 관리자도 법인 소속이 없으면 법인 감시는 못 만든다
    const all = await mk(tok.admin, { ...base, junk: 1 });
    assert.equal(all.status, 201);
    assert.equal(all.body.condition, 'CPU 평균 > 80% 15분');
    const krm = await mk(tok.kradmin, { ...base, name: 'KR ESXi 메모리', corpId: kr.id, metric: 'memory', by: 'corp', type: 'esxi_host', forMinutes: 30 });
    assert.equal(krm.status, 201);
    const usm = await mk(tok.usadmin, { ...base, name: 'US', corpId: us.id });
    assert.equal(usm.status, 201);

    const list = (await t.call(tok.krview, 'GET', '/api/group-monitors')).body;
    assert.deepEqual(list.monitors.map((m) => [m.name, m.canEdit]), [['DC CPU', false], ['KR ESXi 메모리', false]]);
    assert.deepEqual(list.canCreate, { all: false, corpIds: [] });
    assert.deepEqual((await t.call(tok.kradmin, 'GET', '/api/group-monitors')).body.canCreate, { all: false, corpIds: [kr.id] });
    assert.equal((await t.call(tok.kradmin, 'PATCH', `/api/group-monitors/${usm.body.id}`, { threshold: 1 })).status, 404);
    assert.equal((await t.call(tok.krview, 'PATCH', `/api/group-monitors/${krm.body.id}`, { threshold: 1 })).status, 403);
    assert.equal((await t.call(tok.kradmin, 'PATCH', `/api/group-monitors/${all.body.id}`, { threshold: 1 })).status, 403);
    assert.equal((await t.call(tok.kradmin, 'PATCH', `/api/group-monitors/${krm.body.id}`, { enabled: false })).body.enabled, false);
    assert.equal((await t.call(tok.usadmin, 'DELETE', `/api/group-monitors/${usm.body.id}`)).status, 200);

    // 알림 채널 — KR 만 받는 'group' 채널, 장애만 받는 채널(받지 않아야 함)
    const url = 'https://hooks.example.com/x';
    assert.equal((await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'grp', url, kinds: ['group'], targetAll: false, targetCorpIds: [kr.id] })).status, 201);
    assert.equal((await t.call(tok.admin, 'POST', '/api/notify/channels', { name: 'down', url, kinds: ['down'] })).status, 201);

    // 묶음 롤업 칸을 직접 넣는다(5분 칸, 기준 시각은 실제 시각에서 5분 경계로)
    const put = (bucket, corp, dc, type, cpu, n = 2) => t.db.prepare(`INSERT INTO metrics_group (res, bucket, corp_id, datacenter_id, type, cpu_sum, cpu_n, cpu_max)
      VALUES (300, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (res, bucket, corp_id, datacenter_id, type) DO UPDATE SET cpu_sum = excluded.cpu_sum, cpu_n = excluded.cpu_n, cpu_max = excluded.cpu_max`)
      .run(bucket, corp.id, dc.id, type, cpu * n, n, cpu + 5);
    const B = Math.floor(Date.now() / 1000 / 300) * 300 - 3600; // 1시간 전 칸
    const atOf = (lastBucket) => (lastBucket + 300 + LAG_SEC) * 1000;
    for (const [i, b] of [B - 600, B - 300, B].entries()) {
      put(b, kr, krDc1, 'server', [85, 90, 95][i]); // 세 칸 모두 넘음 → 발생
      if (i !== 1) put(b, kr, krDc2, 'server', 99); // 가운데 칸이 비면 → 유지(발생 안 함)
      put(b, us, usDc1, 'server', 50);
    }
    // 좁은 판(법인·DC / 종류·법인)은 보고 때 함께 쓰인다 — 여기서는 넣은 넓은 표에서 다시 만든다
    const cols = ['cpu', 'mem', 'disk', 'temp', 'power', 'rdy', 'lat', 'net'].flatMap((c) => [`${c}_sum`, `${c}_n`, `${c}_max`]).concat(['up_n', 'down_n', 'unknown_n']);
    const agg = cols.map((c) => (c.endsWith('_max') ? `MAX(${c})` : `SUM(${c})`)).join(', ');
    const views = () => {
      t.db.exec('DELETE FROM metrics_group_dc; DELETE FROM metrics_group_type;');
      t.db.exec(`INSERT INTO metrics_group_dc (res, bucket, corp_id, datacenter_id, ${cols.join(', ')}) SELECT res, bucket, corp_id, datacenter_id, ${agg} FROM metrics_group GROUP BY res, bucket, corp_id, datacenter_id`);
      t.db.exec(`INSERT INTO metrics_group_type (res, bucket, type, corp_id, ${cols.join(', ')}) SELECT res, bucket, type, corp_id, ${agg} FROM metrics_group GROUP BY res, bucket, type, corp_id`);
    };
    const refresh = (at) => { views(); return refreshGroupMonitors(t.db, at); };
    const outbox = () => t.db.prepare('SELECT phase, payload FROM notify_outbox ORDER BY id').all().map((r) => ({ phase: r.phase, ...JSON.parse(r.payload) }));
    let r = refresh(atOf(B));
    assert.deepEqual([r.opened, r.closed, r.notified], [1, 0, 1]);
    const st = t.db.prepare('SELECT * FROM group_monitor_states').all();
    assert.deepEqual(st.map((x) => [x.group_key, x.value, x.peak, x.since]), [[`dc:${krDc1.id}`, 95, 95, (B - 600) * 1000]]);
    let ob = outbox();
    assert.equal(ob.length, 1);
    assert.match(ob[0].text, /^\[묶음 감시 발생\] KR › ICN1 — CPU 평균 95% \(임계 > 80%, 15분 이어짐\) · 감시 'DC CPU'/);
    assert.equal(ob[0].group.corp, 'KR');
    assert.equal(ob[0].link, undefined); // 포탈 주소를 정하지 않으면 링크 없음
    assert.equal(refresh(atOf(B)).evaluated, 0); // 같은 칸이면 다시 읽지 않는다

    // 보이는 범위 — 울리는 묶음은 그 법인을 볼 수 있는 사람만
    assert.equal((await t.call(tok.krview, 'GET', '/api/group-monitors/alerts')).body.length, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/group-monitors/alerts')).body.length, 0);
    const al = (await t.call(tok.cview, 'GET', '/api/group-monitors')).body.alerts;
    assert.deepEqual(al.map((a) => [a.label, a.value, a.condition]), [['KR › ICN1', 95, 'CPU 평균 > 80% 15분']]);

    // 다음 칸이 내려가면 복구
    put(B + 300, kr, krDc1, 'server', 70);
    r = refresh(atOf(B + 300));
    assert.deepEqual([r.opened, r.closed, r.notified], [0, 1, 1]);
    ob = outbox();
    assert.match(ob[1].text, /^\[묶음 감시 복구\] KR › ICN1 — CPU 평균 70% .*· 가장 나쁜 값 95%/);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM group_monitor_states').get().n, 0);

    // 포탈 주소가 있으면 그 묶음을 장비별로 펼친 탐색 링크
    t.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('portal', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ baseUrl: 'https://dvc.example.com' }), Date.now());
    // 법인 전체 점검 시간 중에는 상태만 — 알림 없음(복구 알림도 없음)
    t.db.prepare("INSERT INTO downtimes (corp_id, starts_at, ends_at, reason, created_at) VALUES (?, ?, ?, '패치', ?)").run(kr.id, atOf(B + 1200) - 60000, atOf(B + 1500) + 60000, Date.now());
    for (const b of [B + 600, B + 900, B + 1200]) put(b, kr, krDc1, 'server', 88);
    r = refresh(atOf(B + 1200));
    assert.deepEqual([r.opened, r.notified], [1, 0]);
    assert.equal(t.db.prepare('SELECT muted FROM group_monitor_states').get().muted, 1);
    put(B + 1500, kr, krDc1, 'server', 10);
    r = refresh(atOf(B + 1500));
    assert.deepEqual([r.closed, r.notified], [1, 0]);
    assert.equal(outbox().length, 2);
    // 점검이 끝난 뒤 다시 넘으면 알림 + 링크
    for (const b of [B + 1800, B + 2100, B + 2400]) put(b, kr, krDc1, 'server', 91);
    r = refresh(atOf(B + 2400));
    assert.equal(r.notified, 1);
    assert.equal(outbox()[2].link, `https://dvc.example.com/#/explore?metric=cpu&by=device&agg=avg&range=6h&corpId=${kr.id}&datacenterId=${krDc1.id}`);

    // 미리보기 — 지난 24시간을 다시 굴린 횟수(ICN1: 처음 + 점검 때 + 지금), 마지막으로 받은 값, 볼 수 있는 법인만
    views();
    const pv = await t.call(tok.krview, 'POST', '/api/group-monitors/preview', base);
    assert.equal(pv.status, 200);
    const icn = pv.body.rows.find((x) => x.label === 'KR › ICN1');
    assert.deepEqual([icn.alertNow, icn.opens24h, icn.latest], [true, 3, 91]);
    assert.ok(!pv.body.rows.some((x) => x.label.startsWith('US')));
    assert.equal((await t.call(tok.krview, 'POST', '/api/group-monitors/preview', { ...base, corpId: us.id })).status, 404);
    const pvc = (await t.call(tok.cview, 'POST', '/api/group-monitors/preview', { ...base, by: 'corp' })).body;
    assert.deepEqual(pvc.rows.map((x) => x.label).sort(), ['KR', 'US']);

    // 묶는 방법을 바꾸면 울리던 묶음은 알림 없이 지운다
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM group_monitor_states').get().n, 1);
    assert.equal((await t.call(tok.admin, 'PATCH', `/api/group-monitors/${all.body.id}`, { by: 'corp' })).status, 200);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM group_monitor_states').get().n, 0);
    assert.equal(outbox().length, 3);

    // 하루 넘게 값이 없는 묶음 상태는 알림 없이 지운다
    t.db.prepare('INSERT INTO group_monitor_states (monitor_id, group_key, corp_id, since, value, peak, muted, updated_at) VALUES (?, ?, ?, ?, 90, 90, 0, ?)').run(all.body.id, `c:${us.id}`, us.id, 0, atOf(B) - 25 * 3600000);
    t.db.prepare('DELETE FROM metrics_group WHERE corp_id = ?').run(us.id);
    refresh(atOf(B + 2700));
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM group_monitor_states WHERE group_key = ?').get(`c:${us.id}`).n, 0);
    assert.equal(outbox().length, 3);
  } finally { await t.close(); }
});
