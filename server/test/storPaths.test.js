// ESXi 스토리지 경로(멀티패스, 엣지 0.20.0) — 엣지 파싱(LUN 안 <lun> 자식·옛 pathState·전송 방식) · 중앙 정제 ·
// 판정(모든 경로 끊김 = 문제, 일부 끊김·이중화 끊김 = 주의, 꺼 둠·공유 LUN 경로 하나뿐 = 참고, 오래됨 = 판정 안 함) · 볼 것 · 화면 응답 · 변경 기록.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseHostPaths, pathParts, MAX_PATH_PROBLEMS } from '../../edge/vcenter.js';
import { sanitizeHostPaths, pathOf, pathChecks, storPathsText, PATH_STALE_MIN } from '../src/hoststor/paths.js';

const MIN = 60000;
const TR = { fc: 'HostFibreChannelTargetTransport', iscsi: 'HostInternetScsiTargetTransport', sas: 'HostSerialAttachedTargetTransport', block: 'HostBlockAdapterTargetTransport' };

/** vSphere multipathInfo 모양 — 경로 안에도 <lun>(LogicalUnit 키), LUN 안에도 <lun>(ScsiLun 키)이 있다. old = 4.0 전처럼 pathState 만. */
function pathXml(name, state, tr, { old = false } = {}) {
  const hba = name.split(':')[0];
  return `<path><key>key-vim.host.MultipathInfo.Path-${name}</key><name>${name}</name><pathState>${state}</pathState>${old ? '' : `<state>${state}</state>`}`
    + `<isWorkingPath>${state === 'active'}</isWorkingPath><adapter>key-vim.host.FibreChannelHba-${hba}</adapter><lun>key-vim.host.MultipathInfo.LogicalUnit-x</lun>`
    + `<transport xsi:type="${TR[tr]}"><portWorldWideName>1</portWorldWideName></transport></path>`;
}
function lunXml(id, paths, { typed = false } = {}) {
  return `<lun${typed ? ' xsi:type="HostMultipathInfoLogicalUnit"' : ''}><key>key-vim.host.MultipathInfo.LogicalUnit-${id}</key><id>${id}</id><lun>key-vim.host.ScsiDisk-${id}</lun>`
    + `${paths.join('')}<policy xsi:type="HostMultipathInfoFixedLogicalUnitPolicy"><policy>VMW_PSP_FIXED</policy></policy><storageArrayTypePolicy><policy>VMW_SATP_ALUA</policy></storageArrayTypePolicy></lun>`;
}
const hostObj = (ref, luns) => `<objects><obj type="HostSystem">${ref}</obj><propSet><name>config.storageDevice.multipathInfo</name><val xsi:type="HostMultipathInfo">${luns.join('')}</val></propSet></objects>`;

test('엣지 파싱 — LUN 마다 경로 상태, 공유(FC·iSCSI)만 하나뿐을 셈, 끊긴 LUN 먼저, 속성이 없는 호스트는 빠짐', () => {
  assert.deepEqual(pathParts('vmhba3:C0:T1:L12'), { hba: 'vmhba3', lunNo: 12 });
  assert.deepEqual(pathParts('fc.2000-naa.600'), { hba: null, lunNo: null });
  const xml = hostObj('host-10', [
    // FC 2 경로 중 하나 끊김(이중화 끊김)
    lunXml('A0', [pathXml('vmhba2:C0:T0:L0', 'active', 'fc'), pathXml('vmhba3:C0:T0:L0', 'dead', 'fc')]),
    // iSCSI 두 경로 모두 끊김(옛 pathState 만) — 모양 둘째(xsi:type 붙은 원소)
    lunXml('B1', [pathXml('vmhba64:C0:T1:L1', 'dead', 'iscsi', { old: true }), pathXml('vmhba64:C1:T1:L1', 'dead', 'iscsi', { old: true })], { typed: true }),
    // 로컬 SAS 한 경로 — 공유가 아니라 '하나뿐' 으로 세지 않음
    lunXml('C2', [pathXml('vmhba0:C0:T0:L0', 'active', 'sas')]),
    // FC 한 경로 — 공유인데 하나뿐
    lunXml('D3', [pathXml('vmhba2:C0:T1:L3', 'active', 'fc')]),
    // FC 경로 하나 꺼 둠 + 이상한 상태 값은 unknown
    lunXml('E4', [pathXml('vmhba2:C0:T0:L4', 'active', 'fc'), pathXml('vmhba3:C0:T0:L4', 'disabled', 'fc'), pathXml('vmhba3:C0:T1:L4', 'weird', 'fc')]),
  ]) + '<objects><obj type="HostSystem">host-11</obj></objects>';
  const r = parseHostPaths(`<x>${xml}</x>`);
  assert.deepEqual(Object.keys(r), ['host-10']);
  const h = r['host-10'];
  assert.deepEqual([h.luns, h.shared, h.single, h.downLuns, h.degradedLuns], [5, 4, 1, 1, 2]);
  // 모든 경로 끊김 먼저, 그다음 끊긴 경로가 있는 LUN
  assert.deepEqual(h.problems.map((p) => [p.id, p.lunNo, p.transport, p.total, p.active, p.dead, p.disabled, p.unknown, p.downPaths]), [
    ['B1', 1, 'iscsi', 2, 0, 2, 0, 0, ['vmhba64:C0:T1:L1', 'vmhba64:C1:T1:L1']],
    ['A0', 0, 'fc', 2, 1, 1, 0, 0, ['vmhba3:C0:T0:L0']],
    ['E4', 4, 'fc', 3, 1, 0, 1, 1, ['vmhba3:C0:T0:L4', 'vmhba3:C0:T1:L4']],
  ]);
  // 문제 LUN 은 상한까지만, 수는 전체
  const many = hostObj('host-12', Array.from({ length: 40 }, (_, k) => lunXml(`L${k}`, [pathXml(`vmhba2:C0:T0:L${k}`, 'active', 'fc'), pathXml(`vmhba3:C0:T0:L${k}`, 'dead', 'fc')])));
  const m = parseHostPaths(many)['host-12'];
  assert.deepEqual([m.luns, m.degradedLuns, m.problems.length], [40, 40, MAX_PATH_PROBLEMS]);
});

test('중앙 정제 — 수는 서로 맞게 자르고, 문제 없는 줄·모양이 다른 경로 이름은 버리고, 시각은 수신 시각까지', () => {
  const now = Date.now();
  assert.equal(sanitizeHostPaths(null, now), null);
  assert.equal(sanitizeHostPaths({ luns: -1 }, now), null);
  assert.equal(sanitizeHostPaths({ luns: '3' }, now).luns, 3);
  const r = sanitizeHostPaths({
    luns: 10, shared: 50, single: 20, downLuns: 3, degradedLuns: 30, readAt: now + 3600000, extra: 1,
    problems: [
      { id: 'A0', lunNo: 0, transport: 'fc', active: 1, dead: 1, downPaths: ['vmhba3:C0:T0:L0', 'rm -rf /', 'vmhba3:C0:T0:L0'] },
      { id: 'ok', lunNo: 1, transport: 'fc', active: 2 }, // 문제 없음 → 버림
      { id: 'x\u0001y', lunNo: 'z', transport: 'constructor', active: 0, dead: 2 },
      'x', null,
    ],
  }, now);
  assert.deepEqual([r.luns, r.shared, r.single, r.downLuns, r.degradedLuns, r.readAt], [10, 10, 10, 3, 7, now]);
  assert.equal(Object.hasOwn(r, 'extra'), false);
  assert.deepEqual(r.problems.map((p) => [p.id, p.lunNo, p.transport, p.total, p.dead, p.downPaths]), [['A0', 0, 'fc', 2, 1, ['vmhba3:C0:T0:L0']], [null, null, null, 2, 2, []]]);
  assert.equal(sanitizeHostPaths({ luns: 40, problems: Array.from({ length: 50 }, () => ({ active: 1, dead: 1 })) }, now).problems.length, 32);
});

test('판정 — 모든 경로 끊김 문제, 남은 경로 하나면 이중화 끊김, 둘 이상이면 일부 끊김, 꺼 둠·하나뿐 참고, HBA 로 묶음, 오래되면 판정 안 함', () => {
  const at = Date.now();
  const P = (lunNo, active, dead, downPaths, extra = {}) => ({ id: `id${lunNo}`, lunNo, transport: 'fc', total: active + dead + (extra.disabled || 0), active, standby: 0, dead, disabled: 0, unknown: 0, downPaths, ...extra });
  const row = (data, ago = 0) => ({ data: { luns: 20, shared: 18, single: 0, downLuns: 0, degradedLuns: 0, problems: [], readAt: at - ago, ...data }, observedAt: at - ago });
  let p = pathOf(row({}), at);
  assert.deepEqual([p.tone, p.issues, p.hbas, p.stale], ['ok', [], [], false]);
  assert.equal(storPathsText(row({}).data), 'LUN 20 · 정상');
  // 이중화 끊김 — vmhba3 를 지나는 LUN 두 개가 경로 하나만 남음
  p = pathOf(row({ degradedLuns: 2, problems: [P(0, 1, 1, ['vmhba3:C0:T0:L0']), P(1, 1, 1, ['vmhba3:C0:T0:L1'])] }), at);
  assert.deepEqual([p.tone, p.issues.map((i) => [i.level, i.label]), p.hbas], ['warn', [['warn', '경로 이중화 끊김']], [{ hba: 'vmhba3', luns: 2 }]]);
  assert.match(p.issues[0].text, /스토리지 경로 이중화가 끊긴 LUN 2개 — 끊긴 경로 vmhba3 — 남은 경로 하나에 기대고 있습니다/);
  // 일부 끊김(남은 경로 셋)
  p = pathOf(row({ degradedLuns: 1, problems: [P(5, 3, 1, ['vmhba3:C0:T1:L5'])] }), at);
  assert.deepEqual(p.issues.map((i) => [i.level, i.label]), [['warn', '경로 일부 끊김']]);
  // 모든 경로 끊김 + 꺼 둠 + 공유 LUN 하나뿐 — 문제가 앞, 칸 색은 문제
  const data = { downLuns: 1, single: 2, problems: [P(4, 1, 0, ['vmhba3:C0:T0:L4'], { disabled: 1 }), P(9, 0, 2, ['vmhba64:C0:T1:L9', 'vmhba64:C1:T1:L9'], { transport: 'iscsi' })] };
  p = pathOf(row(data), at);
  assert.equal(p.tone, 'bad');
  assert.deepEqual(p.issues.map((i) => [i.level, i.label]), [['bad', '모든 경로 끊김'], ['info', '경로 꺼둠'], ['info', '경로 하나뿐']]);
  assert.match(p.issues[0].text, /모든 스토리지 경로가 끊긴 LUN 1개\(LUN 9\) — 끊긴 경로 vmhba64/);
  assert.deepEqual(p.problems.map((x) => [x.lunNo, x.level]), [[9, 'bad'], [4, 'info']]);
  assert.deepEqual(p.hbas, [{ hba: 'vmhba64', luns: 1 }]); // 꺼 둔 경로는 '끊긴 HBA' 로 세지 않음
  assert.equal(storPathsText(row(data).data), 'LUN 20 · 모두 끊김 1 (vmhba64)');
  // 오래됨 — 판정하지 않음
  p = pathOf(row(data, (PATH_STALE_MIN + 1) * MIN), at);
  assert.deepEqual([p.tone, p.issues, p.stale], ['stale', [], true]);
  assert.equal(pathOf(null, at), null);
});

test('볼 것 — 모든 경로 끊김은 호스트마다 문제(유지보수면 주의), 주의 여러 대는 클러스터 한 줄', () => {
  const at = Date.now();
  const mk = (data) => pathOf({ data: { luns: 10, shared: 10, single: 0, downLuns: 0, degradedLuns: 0, problems: [], readAt: at, ...data }, observedAt: at }, at);
  const down = mk({ downLuns: 1, problems: [{ id: 'a', lunNo: 2, transport: 'fc', total: 2, active: 0, standby: 0, dead: 2, disabled: 0, unknown: 0, downPaths: ['vmhba2:C0:T0:L2'] }] });
  const deg = mk({ degradedLuns: 3, problems: [{ id: 'b', lunNo: 1, transport: 'fc', total: 2, active: 1, standby: 0, dead: 1, disabled: 0, unknown: 0, downPaths: ['vmhba3:C0:T0:L1'] }] });
  const cl = { key: 'c1', name: 'prod' };
  let xs = pathChecks(cl, [{ name: 'esx-a', deviceId: 1, vmsOn: 12, path: down }, { name: 'esx-b', deviceId: 2, path: deg }, { name: 'esx-c', deviceId: 3, path: deg }, { name: 'esx-d', deviceId: 4, path: mk({}) }]);
  assert.deepEqual(xs.map((k) => [k.level, k.kind, k.host ?? null]), [['bad', 'storpath', 'esx-a'], ['warn', 'storpath', null]]);
  assert.match(xs[0].text, /esx-a: 모든 스토리지 경로가 끊긴 LUN 1개\(LUN 2\) — 끊긴 경로 vmhba2 — 켜진 VM 12대\./);
  assert.match(xs[1].text, /prod: 스토리지 경로 일부가 끊긴 호스트 2대\(esx-b, esx-c\) — 여러 호스트가 함께 끊겼으면/);
  xs = pathChecks(cl, [{ name: 'esx-a', deviceId: 1, vmsOn: 0, maintenance: true, path: down }, { name: 'esx-b', deviceId: 2, path: deg }]);
  assert.deepEqual(xs.map((k) => [k.level, k.host, k.deviceId]), [['warn', 'esx-a', 1], ['warn', 'esx-b', 2]]);
  assert.match(xs[0].text, /\(유지보수 모드\)\.$/);
});

test('가상화 화면·물리 서버·볼 것 — 보고한 경로로 판정, 끊김은 변경 기록에, ESXi 가 아닌 장비의 경로는 버림', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const ids = {};
    for (const n of ['esx-a', 'esx-b']) ids[n] = await mk('esxi_host', n);
    const srv = await mk('server', 'bm-01');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const paths = (broken) => ({ luns: 12, shared: 11, single: 0, downLuns: 0, degradedLuns: broken ? 11 : 0, readAt: Date.now(),
      problems: broken ? Array.from({ length: 11 }, (_, k) => ({ id: `id${k}`, lunNo: k, transport: 'fc', total: 2, active: 1, standby: 0, dead: 1, disabled: 0, unknown: 0, downPaths: [`vmhba3:C0:T0:L${k}`] })) : [] });
    const report = (broken, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b'].map(host) }] },
        { name: 'esx-a', state: 'up', paths: paths(false) },
        { name: 'esx-b', state: 'up', paths: paths(broken) },
        { name: 'bm-01', state: 'up', paths: paths(true) },
      ] }) }).then((r) => r.status);
    assert.equal(await report(false, Date.now() - 2 * MIN), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    let c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.path.tone, h.path.luns]), [['esx-a', 'ok', 12], ['esx-b', 'ok', 12]]);
    assert.equal(v.checks.filter((k) => k.kind === 'storpath').length, 0);
    // esx-b vmhba3 끊김 → 이중화 끊김(주의), 볼 것·전체 볼 것·물리 서버, 변경 기록 '스토리지 경로'
    assert.equal(await report(true, Date.now() - MIN), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.path.tone]), [['esx-a', 'ok'], ['esx-b', 'warn']]);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'storpath').map((k) => [k.level, k.host, k.deviceId]), [['warn', 'esx-b', ids['esx-b']]]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'storpath' && k.host === 'esx-b'));
    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-b']}`)).body;
    assert.deepEqual([d.host.paths.tone, d.host.paths.degradedLuns, d.host.paths.hbas, d.host.paths.problems.length, d.host.pathStaleMin], ['warn', 11, [{ hba: 'vmhba3', luns: 11 }], 11, PATH_STALE_MIN]);
    assert.ok(d.checks.some((k) => k.level === 'warn' && /^스토리지 경로 이중화가 끊긴 LUN 11개 — 끊긴 경로 vmhba3/.test(k.text)));
    const ch = t.db.prepare("SELECT old_value, new_value FROM config_changes WHERE device_id = ? AND field = 'storPaths'").all(ids['esx-b']);
    assert.deepEqual(ch.map((x) => [x.old_value, x.new_value]), [['LUN 12 · 정상', 'LUN 12 · 일부 끊김 11 (vmhba3)']]);
    // ESXi 가 아닌 장비에 실린 경로는 저장하지 않고 변경 기록에도 남기지 않는다
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM host_paths WHERE device_id = ?').get(srv).n, 0);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM config_changes WHERE device_id = ? AND field = 'storPaths'").get(srv).n, 0);
    // 범위 — 다른 법인 사람은 이 서버를 못 본다
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers/${ids['esx-b']}`)).status, 404);
    // 요약 수(#176) — 컴퓨팅 요약·아침 요약·주간 리포트
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.pathIssues, 1);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/compute/summary')).body.pathIssues, 0);
    const krCorp = t.db.prepare('SELECT * FROM corporations WHERE id = ?').get(kr.id);
    const { dailyBriefing, buildDailyPayload } = await import('../src/notify/daily.js');
    const b = dailyBriefing(t.db, [krCorp]);
    assert.equal(b.compute.pathIssues, 1);
    assert.match(buildDailyPayload('text', b, '2026-12-19').text, /스토리지 경로 끊긴 호스트 1\(멀티패스\)/);
    const { buildWeekly, weekStart } = await import('../src/report/weekly.js');
    const w = buildWeekly(t.db, [krCorp], weekStart(Date.now()));
    const lc = w.corporations[0].compute.lifecycle;
    assert.deepEqual([lc.pathKnown, lc.pathDown, lc.pathIssues, w.totals.hostsPathIssues], [2, 0, 1, 1]);
    assert.ok(w.corporations[0].highlights.some((h) => h.tone === 'warn' && /스토리지 경로\(멀티패스\)가 끊긴 ESXi 호스트 1대 —/.test(h.text)));
    // 질문 — '스토리지 경로 끊긴 호스트'(장비 종류 '스토리지'·장애로 읽지 않음) · 항목 · 이름 조각 · 범위 · NIC 질문은 그대로
    const ask = async (tk, qq) => (await t.call(tk, 'POST', '/api/ask', { q: qq })).body;
    let a = await ask(tok.krview, '스토리지 경로 끊긴 호스트');
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => [r.name, r.tone, r.degradedLuns, r.hbas, r.corpCode]), a.pathKnown, a.pathKey, a.unknown],
      ['storpaths', 1, [['esx-b', 'warn', 11, [{ hba: 'vmhba3', luns: 11 }], 'KR']], 2, 'down', []]);
    assert.equal(a.text, "스토리지 경로가 걸린 ESXi 호스트 1대를 찾았습니다.");
    a = await ask(tok.krview, '멀티패스 경로 하나뿐인 ESXi 몇 대?');
    assert.deepEqual([a.topic, a.count, a.total, a.pathKey], ['storpaths', true, 0, 'single']);
    assert.deepEqual([(await ask(tok.krview, 'APD 호스트')).pathKey, (await ask(tok.krview, 'APD 호스트')).total], ['all', 0]);
    assert.equal((await ask(tok.krview, 'HBA 경로 끊긴 호스트 esx-a')).total, 0);
    assert.equal((await ask(tok.krview, '경로 이중화 끊긴 호스트')).total, 1);
    assert.equal((await ask(tok.usadmin, '스토리지 경로 끊긴 호스트')).total, 0);
    assert.equal((await ask(tok.krview, '이중화 끊긴 호스트')).topic, 'nics');
  } finally { await t.close(); }
});

test('질문 주제마다 답 머리글 이름·단위가 있다(없으면 "undefined" 로 보임)', async () => {
  const { readFileSync } = await import('node:fs');
  const { NOUN, UNIT } = await import('../src/ask/routes.js');
  const src = readFileSync(new URL('../src/ask/parse.js', import.meta.url), 'utf8');
  // 직접 정하는 주제 + TOPICS 표의 주제 + 기본 'devices' · 'datastores'·'clusters'(삼항)
  const table = src.slice(src.indexOf('const TOPICS = ['), src.indexOf('\n];', src.indexOf('const TOPICS = [')));
  const topics = [...new Set([...src.matchAll(/out\.topic = '([a-z]+)'/g), ...table.matchAll(/^ {2}\[.+, '([a-z]+)', '[^']+'\],$/gm)].map((m) => m[1]).concat(['devices', 'datastores', 'clusters']))];
  assert.ok(topics.includes('storpaths') && topics.includes('certs') && topics.length > 25, topics.join(','));
  assert.deepEqual(topics.filter((t) => !NOUN[t] || !UNIT[t]), []);
});
