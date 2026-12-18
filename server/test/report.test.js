import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { weekStart, parseWeek, fmtDate, buildWeekly } from '../src/report/weekly.js';
import { rollupWriter } from '../src/metrics/rollup.js';

test('주 경계 — KST 월요일 0시', () => {
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-18T12:00:00+09:00'))), '2026-12-14');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-14T00:00:00+09:00'))), '2026-12-14');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-13T23:59:00+09:00'))), '2026-12-07');
  assert.equal(fmtDate(weekStart(Date.parse('2026-12-13T16:00:00Z'))), '2026-12-14'); // UTC 일요일 16시 = KST 월요일 01시
  assert.equal(parseWeek('2026-13-01'), null);
  assert.equal(parseWeek('x'), null);
});

let t; let s; let devId; let dev2;
before(async () => {
  t = await startServer(); s = await seed(t);
  devId = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'srv-1' })).body.id;
  dev2 = (await t.call(s.tok.usadmin, 'POST', `/api/corps/${s.us.id}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'us-1' })).body.id;
});
after(async () => { await t.close(); });

test('리포트 — 가용률(보고 수 가중)·장애 시간(주 경계로 자름)·지난주 비교', () => {
  const start = weekStart(Date.now()) - 7 * 86400000; // 지난주(다 지난 주)
  const add = rollupWriter(t.db);
  // 이번 리포트 주: 정상 9, 장애 1 → 90% / 지난주: 정상 10 → 100%
  for (let i = 0; i < 9; i++) add(devId, s.kr.id, { state: 'up' }, start + i * 3600000);
  add(devId, s.kr.id, { state: 'down' }, start + 10 * 3600000);
  for (let i = 0; i < 10; i++) add(devId, s.kr.id, { state: 'up' }, start - 86400000 + i * 3600000);
  // 장애 이벤트: 주 시작 30분 전에 열려 주 시작 + 90분에 닫힘 → 이번 주 몫 90분, 지난주 몫 30분
  t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail) VALUES (?, ?, 'down', ?, ?, '')").run(s.kr.id, devId, start - 30 * 60000, start + 90 * 60000);
  const r = buildWeekly(t.db, [{ id: s.kr.id, code: 'KR', name: '한국' }], start, Date.now());
  const c = r.corporations[0];
  assert.equal(c.availability, 90);
  assert.equal(c.prev.availability, 100);
  assert.equal(c.events.downMinutes, 90);
  assert.equal(c.prev.downMinutes, 30);
  assert.equal(c.events.opened, 0); // 지난주에 열린 이벤트는 이번 주 건수에 넣지 않는다
  assert.equal(c.prev.opened, 1);
  assert.equal(c.lowestAvailability[0].availability, 90);
  assert.ok(c.highlights.some((h) => /가용률이 지난주보다 10\.00%p 낮아졌습니다/.test(h.text)));
  assert.equal(r.week.inProgress, false);
  assert.equal(r.totals.availability, 90);
});

test('API — 범위와 주 검증', async () => {
  let r = await t.call(s.tok.kradmin, 'GET', '/api/reports/weekly');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.corporations.map((c) => c.corpCode), ['KR']);
  assert.equal(r.body.week.inProgress, true);
  assert.equal(r.body.nextWeek, false);
  r = await t.call(s.tok.admin, 'GET', '/api/reports/weekly');
  assert.deepEqual(r.body.corporations.map((c) => c.corpCode), ['KR', 'US']);
  assert.equal((await t.call(s.tok.kradmin, 'GET', `/api/reports/weekly?corpId=${s.us.id}`)).status, 404);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=2099-01-05')).status, 400);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=2020-01-06')).status, 400);
  assert.equal((await t.call(s.tok.admin, 'GET', '/api/reports/weekly?week=bad')).status, 400);
  const last = fmtDate(weekStart(Date.now()) - 7 * 86400000);
  r = await t.call(s.tok.admin, 'GET', `/api/reports/weekly?week=${last}`);
  assert.equal(r.body.week.startDate, last);
  assert.equal(r.body.nextWeek, true);
});

test('대응 지표 — 확인까지·복구까지 중앙값, 확인 안 됨·열림·무음·인증서는 표본 밖, 전체는 표본 합', () => {
  const start = weekStart(Date.now()) - 21 * 86400000; // 3주 전(앞 테스트의 이벤트와 겹치지 않게)
  const ins = t.db.prepare('INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, acked_at, muted, detail) VALUES (?, ?, ?, ?, ?, ?, ?, \'\')');
  const m = 60000;
  const e = (corp, dev, kind, at, { ack = null, end = null, muted = 0 } = {}) => ins.run(corp, dev, kind, start + at, end === null ? null : start + end, ack === null ? null : start + ack, muted);
  e(s.kr.id, devId, 'down', 0, { ack: 2 * m, end: 20 * m });
  e(s.kr.id, devId, 'check', 100 * m, { ack: 104 * m, end: 140 * m });
  e(s.kr.id, devId, 'stale', 200 * m, { ack: 230 * m, end: 260 * m });
  e(s.kr.id, devId, 'down', 300 * m, { end: 310 * m }); // 확인 없이 닫힘 → 복구 표본만
  e(s.kr.id, devId, 'down', 400 * m); // 열린 채 미확인
  e(s.kr.id, devId, 'down', 500 * m, { ack: 501 * m, end: 900 * m, muted: 1 }); // 무음 — 제외
  e(s.kr.id, devId, 'cert', 600 * m, { ack: 601 * m }); // 인증서 — 제외
  e(s.us.id, dev2, 'down', 0, { ack: 10 * m, end: 50 * m });
  const r = buildWeekly(t.db, [{ id: s.kr.id, code: 'KR', name: '한국' }, { id: s.us.id, code: 'US', name: '미국' }], start, Date.now());
  const kr = r.corporations[0].response;
  assert.deepEqual(kr, { events: 5, acked: 3, ackRate: 60, openUnacked: 1, mttaMedianMin: 4, mttaAvgMin: 12, resolved: 4, mttrMedianMin: 30, mttrAvgMin: 32.5 });
  assert.equal(r.totals.response.events, 6);
  assert.equal(r.totals.response.mttaMedianMin, 7); // [2, 4, 30, 10] → 중앙값 (4 + 10) / 2
  assert.equal(r.totals.response.mttrMedianMin, 40); // [10, 20, 40, 50, 60]
});

test('컴퓨팅 — VM 목록 없는 법인은 null, 그 주의 VM 변경 수·많이 바뀐 주 문장·합계', async () => {
  const start = weekStart(Date.now()) - 35 * 86400000; // 5주 전(앞 테스트와 겹치지 않게)
  const corps = [{ id: s.kr.id, code: 'KR', name: '한국' }, { id: s.us.id, code: 'US', name: '미국' }];
  let r = buildWeekly(t.db, corps, start, Date.now());
  assert.equal(r.corporations[0].compute, null); // VM 목록도 클러스터 보고도 없음
  const vc = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'vcenter', name: 'kr-vc-w' })).body.id;
  t.db.prepare('INSERT INTO vm_sync (vcenter_id, corp_id, reported_at, count) VALUES (?, ?, ?, 0)').run(vc, s.kr.id, Date.now());
  const ins = t.db.prepare('INSERT INTO vm_changes (corp_id, vcenter_id, vm_key, name, kind, at) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 8; i++) ins.run(s.kr.id, vc, `a${i}`, `new-${i}`, 'added', start + i * 60000);
  for (let i = 0; i < 2; i++) ins.run(s.kr.id, vc, `r${i}`, `gone-${i}`, 'removed', start + 3600000);
  ins.run(s.kr.id, vc, 'm', 'mv', 'host', start + 7200000);
  ins.run(s.kr.id, vc, 'c', 'cpu', 'cpu', start + 7200000);
  ins.run(s.kr.id, vc, 'c', 'cpu', 'mem', start + 7200000);
  ins.run(s.kr.id, vc, 'x', 'out-of-week', 'added', start - 1); // 지난주 — 세지 않음
  r = buildWeekly(t.db, corps, start, Date.now());
  const c = r.corporations[0].compute;
  assert.deepEqual(c.vmChanges, { added: 8, removed: 2, moved: 1, power: 0, resized: 2, many: 0, total: 13 });
  assert.deepEqual([c.rightsize.judged, c.rightsize.over, c.rightsize.under], [0, 0, 0]); // 사용률 표본 없음
  assert.equal(c.clusters, null);
  assert.ok(r.corporations[0].highlights.some((h) => /VM 이 많이 바뀐 주입니다 — 새로 보임 8대 · 목록에서 빠짐 2대/.test(h.text)));
  assert.equal(r.corporations[1].compute, null);
  assert.deepEqual([r.totals.vmAdded, r.totals.vmRemoved, r.totals.rightsizeOver, r.totals.clustersImbalanced], [8, 2, 0, 0]);
  assert.deepEqual([c.lifecycle.osEol, c.lifecycle.osEolSoon, c.lifecycle.rebootNeeded, c.lifecycle.secureWarn], [0, 0, 0, 0]);
  assert.ok(!r.corporations[0].highlights.some((h) => /게스트 OS|재부팅이 필요한/.test(h.text)));

  // 수명·보안(지금) — 지원 끝난 게스트 OS VM(CentOS 7)·판을 적지 않은 이름(세지 않음), 재부팅 필요 ESXi 호스트
  const vm = t.db.prepare('INSERT INTO vms (vcenter_id, vm_key, corp_id, name, power, guest_os, snapshots, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)');
  vm.run(vc, 'o1', s.kr.id, 'old-01', 'on', 'CentOS 7 (64-bit)', Date.now(), Date.now());
  vm.run(vc, 'o2', s.kr.id, 'old-02', 'off', 'CentOS 7 (64-bit)', Date.now(), Date.now());
  vm.run(vc, 'u1', s.kr.id, 'ubu-01', 'on', 'Ubuntu Linux (64-bit)', Date.now(), Date.now());
  const esx = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name: 'kr-esx-w' })).body.id;
  t.db.prepare('INSERT INTO device_config (device_id, corp_id, data, updated_at) VALUES (?, ?, ?, ?)').run(esx, s.kr.id, JSON.stringify({ rebootRequired: '필요', bootTime: '2026-01-01T00:00Z' }), Date.now());
  r = buildWeekly(t.db, corps, start, Date.now());
  const lc = r.corporations[0].compute.lifecycle;
  assert.deepEqual([lc.osEol, lc.rebootNeeded, lc.bootKnown], [2, 1, 1]);
  assert.ok(r.corporations[0].highlights.some((h) => h.tone === 'warn' && /벤더 지원이 끝난 게스트 OS 를 쓰는 VM 2대/.test(h.text)));
  assert.ok(r.corporations[0].highlights.some((h) => /재부팅이 필요한 ESXi 호스트 1대/.test(h.text)));
  assert.deepEqual([r.totals.vmOsEol, r.totals.hostsRebootNeeded], [2, 1]);
  t.db.prepare("DELETE FROM vms WHERE vcenter_id = ? AND vm_key IN ('o1', 'o2', 'u1')").run(vc);
});

test('하드웨어·환경 — 데이터센터 흡기 최고·새 하드웨어 이벤트·BMC 위험 기록·교체 대상, 물리 서버 없는 법인은 null', () => {
  const start = weekStart(Date.now()) - 21 * 86400000; // 3주 전(앞 테스트와 겹치지 않게)
  const corps = [{ id: s.kr.id, code: 'KR', name: '한국' }];
  const add = rollupWriter(t.db);
  // 흡기: srv-1 이 주 안에 25 → 34°C, 주 밖(전주)에 40°C — 주 안 최고 34 만
  add(devId, s.kr.id, { state: 'up', hardware: { inletC: 25 } }, start + 3600000, { datacenterId: s.krDc1.id, type: 'server' });
  add(devId, s.kr.id, { state: 'up', hardware: { inletC: 34 } }, start + 2 * 3600000, { datacenterId: s.krDc1.id, type: 'server' });
  add(devId, s.kr.id, { state: 'up', hardware: { inletC: 40 } }, start - 3600000, { datacenterId: s.krDc1.id, type: 'server' });
  add.flush();
  t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail) VALUES (?, ?, 'hardware', ?, ?, '')").run(s.kr.id, devId, start + 3600000, start + 7200000);
  t.db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, ended_at, detail) VALUES (?, ?, 'hardware', ?, NULL, '')").run(s.kr.id, devId, start - 86400000); // 전주에 열림
  t.db.prepare('INSERT OR REPLACE INTO device_hardware (device_id, corp_id, health, data, observed_at) VALUES (?, ?, ?, ?, ?)').run(devId, s.kr.id, 'critical', JSON.stringify({ logs: [
    { at: start + 3600000, severity: 'critical', message: 'a' }, { at: start + 7200000, severity: 'warning', message: 'b' }, { at: start - 1, severity: 'critical', message: 'old' },
  ] }), Date.now());
  // 교체 대상: srv-1 보증이 이미 지남
  t.db.prepare("UPDATE devices SET warranty_until = '2020-01-01' WHERE id = ?").run(devId);
  const r = buildWeekly(t.db, corps, start, Date.now());
  const h = r.corporations[0].hardware;
  assert.deepEqual(h.inlet.datacenters.map((x) => [x.code, x.maxC]), [[s.krDc1.code, 34]]);
  assert.deepEqual([h.inlet.overRecommended, h.inlet.overAllowed], [1, 1]);
  assert.deepEqual(h.events, { opened: 1, devices: 1 });
  assert.deepEqual(h.bmc, { known: 1, critical: 1, devices: 1 });
  assert.deepEqual([h.refresh.past, h.refresh.soon, h.refresh.soonDays], [1, 0, 90]);
  const texts = r.corporations[0].highlights.map((x) => `${x.tone}:${x.text}`);
  assert.ok(texts.some((x) => x.startsWith(`bad:데이터센터 흡기 온도가 허용 상한(32°C, ASHRAE A1)을 넘은 때가 있습니다: ${s.krDc1.code} 34°C`)), texts.join('\n'));
  assert.ok(texts.some((x) => x === 'warn:새 하드웨어 이상 이벤트 1건(장비 1대) — BMC 위험 기록 1건(장비 1대).'));
  assert.ok(texts.some((x) => x.startsWith('warn:보증·EOL 이 이미 끝난 서버 1대 · 90일 안에 끝나는 서버 0대')));
  assert.deepEqual([r.totals.hwEventsOpened, r.totals.inletOverAllowed, r.totals.refreshPast], [1, 1, 1]);
  // 물리 서버가 없는 법인 — null
  const empty = t.db.prepare("INSERT INTO corporations (code, name, country, region, status, created_at, updated_at) VALUES ('ZZ', '빈 법인', 'KR', 'APAC', 'active', ?, ?)").run(Date.now(), Date.now()).lastInsertRowid;
  assert.equal(buildWeekly(t.db, [{ id: Number(empty), code: 'ZZ', name: '빈' }], start, Date.now()).corporations[0].hardware, null);
});
