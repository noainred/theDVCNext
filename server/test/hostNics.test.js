// ESXi 물리 NIC 링크·업링크 — 중앙 정제 · 판정(모두 끊김 = 문제, 일부 끊김·속도 다름 = 주의, 하나뿐 = 참고, 오래됨 = 판정 안 함) · 볼 것 · 화면 응답 · 변경 기록.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { sanitizeHostNics, nicLinksText, nicOf, nicChecks, speedText, NIC_STALE_MIN } from '../src/hostnet/nics.js';

const MIN = 60000;
const nic = (device, speedMb, extra = {}) => ({ device, up: speedMb !== null, speedMb, duplex: speedMb !== null ? true : null, driver: 'ixgben', ...extra });

test('중앙 정제 — 아는 필드만, 업링크는 같은 보고의 NIC 만, 속도는 켜진 NIC 만, 시각은 수신 시각까지', () => {
  const now = Date.now();
  assert.equal(sanitizeHostNics(null, now), null);
  assert.equal(sanitizeHostNics({ nics: 'x' }, now), null);
  const r = sanitizeHostNics({
    nics: [nic('vmnic0', 25000), { device: 'vmnic1', up: false, speedMb: 25000, duplex: true }, { device: 'bad name!', up: true }, nic('vmnic0', 1000), 'x', { device: 'vmnic2', up: 'yes', speedMb: '10000' }],
    switches: [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0', 'vmnic1', 'vmnic9', 'vmnic0'] }, { name: 'dvs', kind: 'nsx', uplinks: [] }, { name: '', kind: 'vds' }, { name: 'vSwitch0', kind: 'vss', uplinks: [] }],
    readAt: now + 3600000, extra: 1,
  }, now);
  assert.deepEqual(r.nics.map((x) => [x.device, x.up, x.speedMb, x.duplex]), [['vmnic0', true, 25000, true], ['vmnic1', false, null, null], ['vmnic2', null, null, null]]);
  assert.deepEqual(r.switches, [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0', 'vmnic1'] }]);
  assert.equal(r.readAt, now); // 미래 시각 → 수신 시각
  assert.equal(Object.hasOwn(r, 'extra'), false);
  assert.equal(sanitizeHostNics({ nics: Array.from({ length: 50 }, (_, i) => nic(`vmnic${i}`, 1000)) }, now).nics.length, 32);
  assert.deepEqual([speedText(25000), speedText(2500), speedText(100), speedText(null)], ['25G', '2.5G', '100M', null]);
  // 변경 기록 값 — 업링크 NIC 만, 숫자 순(vmnic2 < vmnic10)
  assert.equal(nicLinksText({ nics: [nic('vmnic10', 10000), nic('vmnic2', null), nic('vmnic3', 1000)], switches: [{ name: 's', kind: 'vss', uplinks: ['vmnic10', 'vmnic2'] }] }), 'vmnic2 끊김 · vmnic10 10G');
  assert.equal(nicLinksText({ nics: [nic('vmnic0', 1000)], switches: [{ name: 's', kind: 'vss', uplinks: [] }] }), null);
});

test('판정 — 모두 끊김 문제, 하나 남음 이중화 끊김, 일부 끊김, 속도 다름, 하나뿐 참고, 묶이지 않은 NIC·내부 스위치는 보지 않음, 오래되면 판정 안 함', () => {
  const at = Date.now();
  const row = (nics, switches, ago = 0) => ({ data: { nics, switches, readAt: at - ago }, observedAt: at - ago });
  const sw = (name, uplinks, kind = 'vss') => ({ name, kind, uplinks });
  // 정상 — 두 업링크 25G, 묶이지 않은 vmnic4 끊김은 보지 않음
  let n = nicOf(row([nic('vmnic0', 25000), nic('vmnic1', 25000), nic('vmnic4', null)], [sw('vSwitch0', ['vmnic0', 'vmnic1']), sw('internal', [])]), at);
  assert.deepEqual([n.tone, n.issues, n.up, n.total, n.stale], ['ok', [], 2, 2, false]);
  // 이중화 끊김(하나만 남음) — 주의
  n = nicOf(row([nic('vmnic0', 25000), nic('vmnic1', null)], [sw('vSwitch0', ['vmnic0', 'vmnic1'])]), at);
  assert.deepEqual([n.tone, n.issues.map((i) => [i.level, i.label]), n.up, n.total], ['warn', [['warn', '이중화 끊김']], 1, 2]);
  assert.match(n.issues[0].text, /vSwitch0: 이중화 끊김 — vmnic1 끊김, vmnic0 하나만 남음/);
  // 모두 끊김 — 문제(나쁜 스위치가 앞으로)
  n = nicOf(row([nic('vmnic0', 25000), nic('vmnic1', 25000), nic('vmnic2', null), nic('vmnic3', null)], [sw('vSwitch0', ['vmnic0', 'vmnic1']), sw('dvs-prod', ['vmnic2', 'vmnic3'], 'vds')]), at);
  assert.deepEqual([n.tone, n.switches.map((s) => [s.name, s.level]), n.issues.map((i) => i.label)], ['bad', [['dvs-prod', 'bad'], ['vSwitch0', null]], ['업링크 모두 끊김']]);
  // 셋 중 하나 끊김 — 일부 끊김
  n = nicOf(row([nic('vmnic0', 10000), nic('vmnic1', 10000), nic('vmnic2', null)], [sw('vSwitch1', ['vmnic0', 'vmnic1', 'vmnic2'])]), at);
  assert.deepEqual(n.issues.map((i) => [i.level, i.label]), [['warn', '업링크 일부 끊김']]);
  // 속도 다름 — 주의(한쪽이 1G 로 협상)
  n = nicOf(row([nic('vmnic0', 25000), nic('vmnic1', 1000)], [sw('vSwitch0', ['vmnic0', 'vmnic1'])]), at);
  assert.deepEqual(n.issues.map((i) => [i.level, i.label]), [['warn', '업링크 속도 다름']]);
  assert.match(n.issues[0].text, /vmnic0 25G · vmnic1 1G/);
  // 하나뿐 — 참고
  n = nicOf(row([nic('vmnic0', 10000)], [sw('vSwitch0', ['vmnic0'])]), at);
  assert.deepEqual([n.tone, n.issues.map((i) => i.label)], ['info', ['업링크 하나뿐']]);
  // 상태 모름(up null)은 끊김에도 정상에도 세지 않음
  n = nicOf(row([nic('vmnic0', 10000), { device: 'vmnic1', up: null, speedMb: null, duplex: null }], [sw('vSwitch0', ['vmnic0', 'vmnic1'])]), at);
  assert.deepEqual([n.tone, n.up, n.total], ['ok', 1, 1]);
  // 오래됨 — 판정하지 않음
  n = nicOf(row([nic('vmnic0', 25000), nic('vmnic1', null)], [sw('vSwitch0', ['vmnic0', 'vmnic1'])], (NIC_STALE_MIN + 1) * MIN), at);
  assert.deepEqual([n.tone, n.stale, n.issues], ['stale', true, []]);
  assert.equal(nicOf(null, at), null);

  // 볼 것 — 모두 끊김은 호스트마다 문제(유지보수 모드면 주의), 주의는 클러스터 한 줄(한 대면 그 호스트로)
  const v = (tone, level, label) => ({ tone, stale: false, issues: [{ level, label, text: `vSwitch0: ${label}` }] });
  const cl = { key: 'c1', name: 'prod' };
  let ch = nicChecks(cl, [
    { name: 'esx-a', deviceId: 1, vmsOn: 5, nic: v('bad', 'bad', '업링크 모두 끊김') },
    { name: 'esx-b', deviceId: 2, vmsOn: 3, maintenance: true, nic: v('bad', 'bad', '업링크 모두 끊김') },
    { name: 'esx-c', deviceId: 3, nic: v('warn', 'warn', '이중화 끊김') },
    { name: 'esx-d', deviceId: 4, nic: v('warn', 'warn', '업링크 속도 다름') },
    { name: 'esx-e', deviceId: 5, nic: v('info', 'info', '업링크 하나뿐') },
    { name: 'esx-f', deviceId: 6, nic: null },
  ]);
  assert.deepEqual(ch.map((k) => [k.level, k.kind, k.host ?? null]), [['bad', 'nic', 'esx-a'], ['warn', 'nic', 'esx-b'], ['warn', 'nic', null], ['info', 'nic', 'esx-e']]);
  assert.match(ch[0].text, /켜진 VM 5대/);
  assert.match(ch[2].text, /prod: 업링크 이중화가 끊기거나 속도가 다른 호스트 2대\(esx-c, esx-d\)/);
  ch = nicChecks(cl, [{ name: 'esx-c', deviceId: 3, nic: v('warn', 'warn', '이중화 끊김') }]);
  assert.deepEqual([ch[0].host, ch[0].deviceId, ch[0].text], ['esx-c', 3, 'esx-c: vSwitch0: 이중화 끊김.']);
});

test('가상화 화면·물리 서버·볼 것 — 보고한 NIC 로 판정, 끊김은 변경 기록에, ESXi 가 아닌 장비의 NIC 는 버림', async () => {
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
    const nics = (b) => ({ nics: [nic('vmnic0', 25000), nic('vmnic1', b)], switches: [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0', 'vmnic1'] }], readAt: Date.now() });
    const report = (bLink, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b'].map(host) }] },
        { name: 'esx-a', state: 'up', nics: nics(25000) },
        { name: 'esx-b', state: 'up', nics: nics(bLink) },
        { name: 'bm-01', state: 'up', nics: nics(null) },
      ] }) }).then((r) => r.status);
    assert.equal(await report(25000, Date.now() - 2 * MIN), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    let c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.nic.tone, h.nic.up, h.nic.total]), [['esx-a', 'ok', 2, 2], ['esx-b', 'ok', 2, 2]]);
    assert.equal(v.checks.filter((k) => k.kind === 'nic').length, 0);
    // esx-b vmnic1 끊김 → 이중화 끊김(주의), 볼 것·전체 볼 것·물리 서버, 변경 기록 '업링크 링크'
    assert.equal(await report(null, Date.now() - MIN), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.nic.tone]), [['esx-a', 'ok'], ['esx-b', 'warn']]);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'nic').map((k) => [k.level, k.host, k.deviceId]), [['warn', 'esx-b', ids['esx-b']]]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'nic' && k.host === 'esx-b'));
    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-b']}`)).body;
    assert.deepEqual([d.host.nics.tone, d.host.nics.nics.map((x) => [x.device, x.up]), d.host.nics.switches[0].name], ['warn', [['vmnic0', true], ['vmnic1', false]], 'vSwitch0']);
    assert.ok(d.checks.some((k) => k.level === 'warn' && /물리 NIC: vSwitch0: 이중화 끊김/.test(k.text)));
    const ch = t.db.prepare("SELECT old_value, new_value FROM config_changes WHERE device_id = ? AND field = 'nicLinks'").all(ids['esx-b']);
    assert.deepEqual(ch.map((x) => [x.old_value, x.new_value]), [['vmnic0 25G · vmnic1 25G', 'vmnic0 25G · vmnic1 끊김']]);
    // ESXi 가 아닌 장비에 실린 NIC 는 저장하지 않는다
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM host_nics WHERE device_id = ?').get(srv).n, 0);
    // 요약 수 · 질문 '업링크 끊긴 호스트'(장비 장애·종류로 읽지 않음) · 속도 다름은 없음
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.nicIssues, 1);
    const ask = async (tk, qq) => (await t.call(tk, 'POST', '/api/ask', { q: qq })).body;
    let a = await ask(tok.krview, '업링크 끊긴 호스트');
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => [r.name, r.tone, r.up, r.total, r.corpCode]), a.nicKnown, a.nicKey, a.unknown], ['nics', 1, [['esx-b', 'warn', 1, 2, 'KR']], 2, 'down', []]);
    a = await ask(tok.krview, 'NIC 속도 다른 ESXi 몇 대?');
    assert.deepEqual([a.topic, a.count, a.total, a.nicKey], ['nics', true, 0, 'speed']);
    assert.equal((await ask(tok.krview, '이중화 끊긴 호스트 esx-a')).total, 0);
    assert.equal((await ask(tok.usadmin, '업링크 끊긴 호스트')).total, 0);
    // 범위 — 다른 법인 사람은 이 서버를 못 본다
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/servers/${ids['esx-b']}`)).status, 404);
  } finally { await t.close(); }
});
