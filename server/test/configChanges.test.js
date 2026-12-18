// 인프라 구성 변경(#185) — config_changes 를 기간·종류로 모으고, 같은 항목·같은 값의 연속 변경(2시간 안)은 한 묶음, 부팅 시각은 항목으로만 묶는다.
// 범위는 장비가 지금 속한 법인 · vCenter·ESXi·서버만 · 은퇴 장비 제외.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { groupChanges, catOf, GROUP_GAP_MS, REPEAT_BOOTS } from '../src/compute/configChanges.js';

const H = 3600000;
const row = (id, ts, field, old, nu, dev = id, corpCode = 'KR') => ({ id, ts, field, old, new: nu, corpCode, deviceId: dev, deviceName: `esx-${dev}`, type: 'esxi_host', dc: 'ICN1' });

test('묶음 — 같은 값 롤링 변경은 한 묶음, 간격이 길면 나눔, 부팅 시각은 값이 달라도 묶음, 최근 것 먼저', () => {
  const t0 = Date.UTC(2026, 11, 10, 0, 0);
  const g = groupChanges([
    row(1, t0, 'esxiBuild', '22380479', '24022510', 1),
    row(2, t0 + 40 * 60000, 'esxiBuild', '22380479', '24022510', 2),
    row(3, t0 + 80 * 60000, 'esxiBuild', '22380479', '24022510', 3),
    row(4, t0 + 80 * 60000 + GROUP_GAP_MS + 1, 'esxiBuild', '22380479', '24022510', 4), // 2시간 넘게 뒤 — 새 묶음
    row(5, t0 + 10 * 60000, 'ntpServers', 'old.ntp', 'ntp1, ntp2', 1),
    row(6, t0 + 12 * 60000, 'ntpServers', 'other', 'ntp1, ntp2', 2), // 앞 값이 다르면 다른 묶음
    row(7, t0 + 5 * H, 'bootTime', '2026-12-01T00:00Z', '2026-12-10T05:00Z', 1),
    row(8, t0 + 5.5 * H, 'bootTime', '2026-12-02T00:00Z', '2026-12-10T05:30Z', 2),
    row(9, t0 + 5.6 * H, 'esxiBuild', '22380479', '24022510', 5, 'US'), // 다른 법인 — 다른 묶음
  ]);
  assert.deepEqual(g.map((x) => [x.field, x.count, x.devices.map((d) => d.id), x.corpCode]), [
    ['esxiBuild', 1, [5], 'US'],
    ['bootTime', 2, [1, 2], 'KR'],
    ['esxiBuild', 1, [4], 'KR'],
    ['esxiBuild', 3, [1, 2, 3], 'KR'], // 마지막 줄 시각(last) 순
    ['ntpServers', 1, [2], 'KR'],
    ['ntpServers', 1, [1], 'KR'],
  ]);
  const boot = g[1];
  assert.deepEqual([boot.cat, boot.old, boot.new, boot.devices.map((d) => d.new)], ['boot', null, null, ['2026-12-10T05:00Z', '2026-12-10T05:30Z']]);
  const build = g[3];
  assert.deepEqual([build.cat, build.label, build.old, build.new, build.at, build.last, build.hosts], ['version', 'ESXi 빌드', '22380479', '24022510', t0, t0 + 80 * 60000, 3]);
  assert.equal(boot.label, '부팅 시각');
  assert.equal(build.devices[0].new, undefined);
  // 같은 장비가 같은 묶음에 두 번(값이 되돌아갔다 다시) — 줄 수는 2, 장비는 1
  const twice = groupChanges([row(1, t0, 'sshRunning', '꺼짐', '켜짐', 1), row(2, t0 + H, 'sshRunning', '꺼짐', '켜짐', 1)]);
  assert.deepEqual([twice.length, twice[0].count, twice[0].hosts, twice[0].devices.length], [1, 2, 1, 1]);
  // 버전·빌드가 같은 장비·같은 시각에 함께 바뀌면 한 줄(ESXi · vCenter), 빌드만 바뀌면 그대로
  const vb = groupChanges([row(1, t0, 'esxiVersion', '8.0.2', '8.0.3', 1), row(2, t0, 'esxiBuild', '22380479', '24022510', 1),
    row(3, t0 + 20 * 60000, 'esxiVersion', '8.0.2', '8.0.3', 2), row(4, t0 + 20 * 60000, 'esxiBuild', '22380479', '24022510', 2),
    row(5, t0 + H, 'vcBuild', '1', '2', 9), row(6, t0 + 3 * H, 'esxiBuild', '24022510', '24280767', 3)]);
  assert.deepEqual(vb.map((x) => [x.label, x.old, x.new, x.hosts]), [['ESXi 빌드', '24022510', '24280767', 1], ['vCenter 빌드', '1', '2', 1], ['ESXi', '8.0.2 (22380479)', '8.0.3 (24022510)', 2]]);
  assert.deepEqual(['esxiBuild', 'bios', 'sshRunning', 'bootTime', 'nicLinks', 'serial', 'certFingerprint', 'weird'].map(catOf),
    ['version', 'firmware', 'security', 'boot', 'link', 'hardware', 'cert', 'other']);
});

test('같은 장비가 되풀이해 재부팅하면 한 줄(횟수·시각 최근 것부터), 다른 장비 재부팅은 따로 묶음', () => {
  const t0 = Date.UTC(2026, 11, 10, 0, 0);
  const rows = [];
  for (let k = 0; k < REPEAT_BOOTS + 1; k += 1) rows.push(row(10 + k, t0 + k * 6 * H, 'bootTime', `b${k}`, `b${k + 1}`, 5));
  rows.push(row(30, t0 + 6 * H + 5 * 60000, 'bootTime', 'x', 'y', 6));
  rows.sort((a, b) => a.ts - b.ts);
  const g = groupChanges(rows);
  const rep = g.find((x) => x.repeat);
  assert.deepEqual([rep.repeat, rep.count, rep.hosts, rep.devices.map((d) => [d.id, d.new]), rep.times, rep.at, rep.last],
    [REPEAT_BOOTS + 1, REPEAT_BOOTS + 1, 1, [[5, `b${REPEAT_BOOTS + 1}`]], [`b${REPEAT_BOOTS + 1}`, 'b3', 'b2', 'b1'], t0, t0 + REPEAT_BOOTS * 6 * H]);
  const one = g.find((x) => !x.repeat);
  assert.deepEqual([one.field, one.hosts, one.devices[0].id, one.repeat], ['bootTime', 1, 6, undefined]);
  // 두 번은 되풀이로 치지 않는다
  assert.equal(groupChanges(rows.filter((r) => r.deviceId === 5).slice(0, REPEAT_BOOTS - 1)).some((x) => x.repeat), false);
});

test('GET /api/compute/changes — 기간·종류·하루 막대, 범위 밖·은퇴·스토리지 제외, 잘못된 값 400', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, krDc1, tok } = s;
    const mk = async (who, corp, dc, type, name) => (await t.call(who, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name })).body.id;
    const a = await mk(tok.kradmin, kr, krDc1, 'esxi_host', 'esx-a');
    const b = await mk(tok.kradmin, kr, krDc1, 'esxi_host', 'esx-b');
    const srv = await mk(tok.kradmin, kr, krDc1, 'server', 'db-01');
    const stor = await mk(tok.kradmin, kr, krDc1, 'storage', 'unity-01');
    const old = await mk(tok.kradmin, kr, krDc1, 'esxi_host', 'esx-old');
    const usDev = await mk(tok.usadmin, us, s.usDc1, 'esxi_host', 'us-esx');
    t.db.prepare("UPDATE devices SET status = 'retired' WHERE id = ?").run(old);
    const now = Date.now();
    const cc = t.db.prepare('INSERT INTO config_changes (corp_id, device_id, ts, field, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?)');
    cc.run(kr.id, a, now - 3 * H, 'esxiBuild', '1', '2');
    cc.run(kr.id, b, now - 2.5 * H, 'esxiBuild', '1', '2');
    cc.run(kr.id, a, now - 30 * 60000, 'sshRunning', '꺼짐', '켜짐');
    cc.run(kr.id, srv, now - 3 * 86400000, 'bios', '2.18.1', '2.19.0');
    cc.run(kr.id, a, now - 20 * 86400000, 'ntpServers', '없음', 'ntp1'); // 7일 밖
    cc.run(kr.id, stor, now - H, 'storageVersion', '5.3', '5.4'); // 스토리지 — 컴퓨팅 아님
    cc.run(kr.id, old, now - H, 'esxiBuild', '1', '2'); // 은퇴
    cc.run(us.id, usDev, now - H, 'esxiBuild', '1', '2'); // 다른 법인
    const d = (await t.call(tok.krview, 'GET', '/api/compute/changes')).body;
    assert.equal(d.days, 7);
    assert.deepEqual(d.groups.map((g) => [g.field, g.count, g.devices.map((x) => x.name)]), [['sshRunning', 1, ['esx-a']], ['esxiBuild', 2, ['esx-a', 'esx-b']], ['bios', 1, ['db-01']]]);
    assert.deepEqual(d.counts, { total: 4, groups: 3, byCat: { version: 2, security: 1, firmware: 1 } });
    assert.equal(d.byDay.length, 8); // 7일 전(일부) ~ 오늘, KST 날짜
    assert.equal(d.byDay.reduce((a2, x) => a2 + x.n, 0), 4);
    assert.equal(d.cats.version, '버전·빌드');
    assert.deepEqual(d.groups[1].devices.map((x) => [x.type, x.dc]), [['esxi_host', 'ICN1'], ['esxi_host', 'ICN1']]);
    // 종류 거르기 — 묶음만 거르고 수는 전체
    const f = (await t.call(tok.krview, 'GET', '/api/compute/changes?cat=firmware')).body;
    assert.deepEqual([f.groups.map((g) => g.field), f.counts.total], [['bios'], 4]);
    // 30일 — 7일 밖 NTP 도
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/changes?days=30')).body.counts.total, 5);
    // 잘못된 값
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/changes?days=5')).status, 400);
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/changes?cat=constructor')).status, 400);
    // 주간 리포트 — 지난주 안에 같은 호스트 재부팅 3번 → 되풀이 재부팅 하이라이트·합계, 수는 그 주 것만
    const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
    const start = weekStart(now) - 7 * 86400000;
    for (let k = 0; k < REPEAT_BOOTS; k += 1) cc.run(kr.id, b, start + 2 * 86400000 + k * 6 * H, 'bootTime', `x${k}`, `x${k + 1}`);
    const krCorp = t.db.prepare('SELECT * FROM corporations WHERE id = ?').get(kr.id);
    const w = buildWeekly(t.db, [krCorp], start, now);
    const wc = w.corporations[0].configChanges;
    assert.deepEqual([wc.total, wc.byCat, wc.repeats], [REPEAT_BOOTS, { boot: REPEAT_BOOTS }, [{ name: 'esx-b', deviceId: b, n: REPEAT_BOOTS }]]);
    assert.ok(w.corporations[0].highlights.some((h) => h.tone === 'warn' && h.text.startsWith(`같은 호스트가 되풀이해 재부팅했습니다: esx-b(${REPEAT_BOOTS}번)`)));
    assert.deepEqual([w.totals.configChanges, w.totals.hostsRebootLoop], [REPEAT_BOOTS, 1]);
    t.db.prepare("DELETE FROM config_changes WHERE field = 'bootTime'").run();
    // 범위 — 다른 법인은 자기 것만, corpId 로 남의 법인은 404
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/compute/changes')).body.groups.map((g) => g.devices[0].name), ['us-esx']);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/changes?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', '/api/compute/changes')).body.counts.total, 5);
  } finally { await t.close(); }
});
