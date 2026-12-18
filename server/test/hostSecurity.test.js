// ESXi 보안 구성 점검 — 엣지 파싱(서비스·NTP·잠금 모드) · 중앙 정제 · 판정(켜진 지 24시간 안 = 참고, 넘거나 모름·부팅 때 시작 = 주의) · 화면 응답.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseHostConfig, hostConfigInventory, parseOptionValue, advDue, ADV_KEYS, ADV_PER_CYCLE } from '../../edge/vcenter.js';
import { sanitizeInventory } from '../src/inventory/inventory.js';
import { hostSecurityOf, ntpDriftOf, securityChecks, securityCounts } from '../src/compute/hostSecurity.js';

const HOUR = 3600000;
const svc = (key, running, policy) => `<HostService><key>${key}</key><label>${key}</label><required>false</required><uninstallable>false</uninstallable>`
  + `<running>${running}</running><ruleset>sshServer</ruleset><policy>${policy}</policy><sourcePackage><sourcePackageName>esx-base</sourcePackageName><description>x</description></sourcePackage></HostService>`;
const hostObj = (ref, { lock, tz = 'UTC', ntp, services }) => `<objects><obj type="HostSystem">${ref}</obj>`
  + (lock ? `<propSet><name>config.lockdownMode</name><val xsi:type="HostLockdownMode">${lock}</val></propSet>` : '')
  + (tz ? `<propSet><name>config.dateTimeInfo.timeZone.key</name><val xsi:type="xsd:string">${tz}</val></propSet>` : '')
  + (ntp ? `<propSet><name>config.dateTimeInfo.ntpConfig.server</name><val xsi:type="ArrayOfString">${ntp.map((x) => `<string>${x}</string>`).join('')}</val></propSet>` : '')
  + (services ? `<propSet><name>config.service.service</name><val xsi:type="ArrayOfHostService">${services}</val></propSet>` : '')
  + (services ? `<propSet><name>configManager.advancedOption</name><val type="OptionManager">EsxHostAdvSettings-${ref.slice(5)}</val></propSet>` : '')
  + '</objects>';

test('엣지 — 호스트 구성 응답 파싱과 보고 값', () => {
  const xml = `<RetrievePropertiesExResponse><returnval>${[
    hostObj('host-1', { lock: 'lockdownNormal', ntp: ['10.0.0.2', '10.0.0.1'], services: svc('DCUI', 'true', 'on') + svc('TSM-SSH', 'true', 'off') + svc('TSM', 'false', 'off') + svc('ntpd', 'true', 'on') }),
    hostObj('host-2', { lock: 'lockdownDisabled', services: svc('TSM-SSH', 'false', 'on') + svc('ntpd', 'false', 'off') }), // 시간대는 읽음 + 서버 속성 없음 = 서버 없음
    hostObj('host-3', { tz: null }), // 끊긴 호스트 — 구성 못 읽음
  ].join('')}</returnval></RetrievePropertiesExResponse>`;
  const r = parseHostConfig(xml);
  assert.deepEqual(r['host-1'], { readable: true, lockdown: 'lockdownNormal', ntpServers: ['10.0.0.2', '10.0.0.1'], services: { ssh: { running: true, policy: 'off' }, shell: { running: false, policy: 'off' }, ntpd: { running: true, policy: 'on' } }, optMgr: 'EsxHostAdvSettings-1' });
  assert.deepEqual(r['host-2'].ntpServers, []);
  assert.deepEqual(r['host-3'], { readable: false, lockdown: null, ntpServers: null, services: {}, optMgr: null });
  assert.deepEqual(hostConfigInventory(r['host-1']), { sshRunning: true, sshPolicy: 'off', shellRunning: false, shellPolicy: 'off', ntpdRunning: true, ntpServers: ['10.0.0.2', '10.0.0.1'], lockdown: 'lockdownNormal' });
  assert.deepEqual(hostConfigInventory(r['host-3']), {}); // 못 읽은 항목은 보내지 않는다(중앙이 이전 값을 그대로 둔다)
  assert.deepEqual(hostConfigInventory(undefined), {});
  // 고급 설정(0.22.0) — 읽은 값만 얹는다(모름 null 은 빼서 중앙이 이전 값을 둔다), 구성을 못 읽어도 고급 설정은 실린다
  assert.deepEqual(hostConfigInventory(r['host-3'], { syslogHost: '', mobEnabled: false, lockFailures: null, shellIdleTimeout: 600, shellTimeout: 0 }),
    { syslogHost: '', mobEnabled: false, shellIdleTimeout: 600, shellTimeout: 0 });
});

test('엣지 — 고급 설정(QueryOptions) 값 해석 · 한 수집에 읽을 호스트(30분 넘은 것부터, 상한)', () => {
  const resp = (v) => `<soapenv:Body><QueryOptionsResponse xmlns="urn:vim25"><returnval><key>x</key>${v}</returnval></QueryOptionsResponse></soapenv:Body>`;
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:string">udp://10.0.0.5:514,ssl://log.corp:1514</value>')), 'udp://10.0.0.5:514,ssl://log.corp:1514');
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:string"></value>')), '');
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:string"/>')), '');
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:boolean">true</value>')), true);
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:long">5</value>')), 5);
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:int">0</value>')), 0);
  assert.equal(parseOptionValue(resp('<value xsi:type="xsd:int">abc</value>')), null);
  assert.equal(parseOptionValue('<x/>'), null);
  assert.deepEqual(Object.keys(ADV_KEYS), ['Syslog.global.logHost', 'Config.HostAgent.plugins.solo.enableMob', 'Security.AccountLockFailures', 'UserVars.ESXiShellInteractiveTimeOut', 'UserVars.ESXiShellTimeOut']);
  const at = Date.parse('2026-12-18T00:00:00Z');
  const live = Array.from({ length: 20 }, (_, k) => ({ ref: `host-${k}` }));
  const cfg = Object.fromEntries(live.map((h, k) => [h.ref, { optMgr: k === 3 ? null : `om-${k}` }]));
  const byRef = new Map([['host-0', { at: at - 40 * 60000 }], ['host-1', { at: at - 5 * 60000 }], ['host-2', { at: at - 90 * 60000 }]]);
  const due = advDue(live, byRef, cfg, at).map((h) => h.ref);
  // 처음 보는 호스트(시각 0) 먼저, 그다음 오래된 것 — 방금 읽은 host-1 과 OptionManager 를 모르는 host-3 은 빠짐, 상한 ADV_PER_CYCLE
  assert.equal(due.length, ADV_PER_CYCLE);
  assert.ok(!due.includes('host-1') && !due.includes('host-3'));
  assert.deepEqual(advDue(live.slice(0, 3), byRef, cfg, at).map((h) => h.ref), ['host-2', 'host-0']);
});

test('중앙 정제 — 아는 값만, 원형 이름 거름, NTP 정렬·빈 목록 = 없음', () => {
  const i = sanitizeInventory({ sshRunning: true, sshPolicy: 'on', shellRunning: 'yes', shellPolicy: 'constructor', ntpServers: ['b.ntp', 'a.ntp', 'a.ntp', 'bad name<'], ntpdRunning: false, lockdown: '__proto__' });
  assert.deepEqual([i.sshRunning, i.sshPolicy, i.shellRunning, i.shellPolicy, i.ntpServers, i.ntpdRunning, i.lockdown], ['켜짐', '부팅 때 시작', null, null, 'a.ntp, b.ntp', '꺼짐', null]);
  assert.equal(sanitizeInventory({ ntpServers: [] }).ntpServers, '없음');
  assert.equal(sanitizeInventory({ ntpServers: ['<x>'], esxiBuild: '1' }).ntpServers, null); // 모양이 다 틀리면 모름
  assert.equal(sanitizeInventory({ ntpServers: 'a.ntp' }), null); // 배열이 아니면 모름
  assert.equal(sanitizeInventory({ lockdown: 'lockdownStrict' }).lockdown, '엄격');
  // 고급 설정(0.22.0) — syslog 빈 값 = 없음, 모양 맞는 대상만 4개(사용자@ 모양 거름), 수는 0 이상 정수만
  const a = sanitizeInventory({ syslogHost: 'udp://10.0.0.5:514, ssl://log.corp:1514,user:pw@x,tcp://[fd00::1]:514', mobEnabled: true, lockFailures: 5, shellIdleTimeout: 600, shellTimeout: 0 });
  assert.deepEqual([a.syslogHost, a.mobEnabled, a.lockFailures, a.shellIdleTimeout, a.shellTimeout], ['udp://10.0.0.5:514, ssl://log.corp:1514, tcp://[fd00::1]:514', '켜짐', '5', '600', '0']);
  assert.equal(sanitizeInventory({ syslogHost: '' }).syslogHost, '없음');
  assert.equal(sanitizeInventory({ syslogHost: ' , ' }).syslogHost, '없음');
  assert.equal(sanitizeInventory({ syslogHost: 'a@b', esxiBuild: '1' }).syslogHost, null);
  assert.deepEqual(['-1', -1, 1.5, '3'].map((v) => sanitizeInventory({ lockFailures: v, esxiBuild: '1' }).lockFailures), [null, null, null, null]);
});

test('판정 — 켜진 지 24시간 안은 참고, 넘거나 모름·부팅 때 시작은 주의, NTP 없음·멈춤, 못 읽음은 세지 않음', () => {
  const at = Date.parse('2026-12-18T00:00:00Z');
  const base = { sshRunning: '꺼짐', shellRunning: '꺼짐', ntpServers: 'a.ntp', ntpdRunning: '켜짐', lockdown: '꺼짐' };
  assert.deepEqual(hostSecurityOf(base, {}, at).issues, []);
  assert.equal(hostSecurityOf(null, {}, at).known, false);
  let r = hostSecurityOf({ ...base, sshRunning: '켜짐', sshPolicy: '수동' }, { sshRunning: at - 3 * HOUR }, at);
  assert.deepEqual(r.issues.map((x) => [x.key, x.level, x.text]), [['ssh', 'info', 'SSH 켜짐 — 3시간 전 켬']]);
  r = hostSecurityOf({ ...base, sshRunning: '켜짐', sshPolicy: '수동' }, { sshRunning: at - 30 * HOUR }, at);
  assert.equal(r.issues[0].level, 'warn');
  r = hostSecurityOf({ ...base, sshRunning: '켜짐' }, {}, at);
  assert.deepEqual([r.issues[0].level, r.issues[0].text], ['warn', 'SSH 켜짐 — 처음 수집 때부터']);
  r = hostSecurityOf({ ...base, shellRunning: '켜짐', shellPolicy: '부팅 때 시작' }, { shellRunning: at - HOUR }, at);
  assert.deepEqual([r.issues[0].key, r.issues[0].level, r.issues[0].text], ['shell', 'warn', 'ESXi Shell 켜짐(부팅 때 시작) — 1시간 전 켬']);
  assert.deepEqual(hostSecurityOf({ ...base, ntpServers: '없음', ntpdRunning: '꺼짐' }, {}, at).issues.map((x) => x.key), ['ntp']); // 서버가 없으면 그 한 줄만
  assert.deepEqual(hostSecurityOf({ ...base, ntpdRunning: '꺼짐' }, {}, at).issues.map((x) => x.key), ['ntpd']);
  assert.deepEqual(hostSecurityOf({ lockdown: '일반' }, {}, at).issues, []); // 잠금 모드는 값만
  // 고급 설정 — 원격 syslog 없음·MOB 켜짐·계정 잠금 꺼짐 = 주의, 셸 시간 제한은 값만
  assert.deepEqual(hostSecurityOf({ ...base, syslogHost: '없음', mobEnabled: '켜짐', lockFailures: '0', shellIdleTimeout: '0', shellTimeout: '0' }, {}, at).issues.map((x) => [x.key, x.level, x.label]),
    [['syslog', 'warn', '원격 syslog 없음'], ['mob', 'warn', 'MOB 켜짐'], ['lock', 'warn', '계정 잠금 꺼짐']]);
  assert.deepEqual(hostSecurityOf({ ...base, syslogHost: 'udp://x:514', mobEnabled: '꺼짐', lockFailures: '5' }, {}, at).issues, []);
  assert.equal(hostSecurityOf({ syslogHost: 'udp://x:514' }, {}, at).known, true);
  // NTP 갈림 — 다수와 다른 호스트, 없음·모름은 비교에서 뺀다
  const d = ntpDriftOf([{ name: 'a', ntpServers: 'x' }, { name: 'b', ntpServers: 'x' }, { name: 'c', ntpServers: 'y' }, { name: 'e', ntpServers: '없음' }, { name: 'f', ntpServers: null }]);
  assert.deepEqual([d.kinds, d.common, d.commonCount, d.odd], [2, 'x', 2, ['c']]);
  assert.equal(ntpDriftOf([{ name: 'a', ntpServers: 'x' }, { name: 'b', ntpServers: 'x' }]), null);
  // 볼 것 — 종류마다 한 줄, 한 대면 그 호스트로 데려간다
  const ks = securityChecks({ key: 'c1', name: 'prod' }, [
    { name: 'h1', deviceId: 1, sec: hostSecurityOf({ ...base, sshRunning: '켜짐' }, {}, at) },
    { name: 'h2', deviceId: 2, sec: hostSecurityOf({ ...base, sshRunning: '켜짐', sshPolicy: '부팅 때 시작' }, {}, at) },
    { name: 'h3', deviceId: 3, sec: hostSecurityOf({ ...base, ntpServers: '없음' }, {}, at) },
  ], d);
  assert.deepEqual(ks.map((k) => [k.level, k.host ?? null, k.text]), [
    ['warn', null, 'prod: SSH 가 켜진 호스트 2대(h1, h2) · 부팅 때 시작 1대 — 작업이 끝났으면 끄세요.'],
    ['warn', 'h3', 'prod: NTP 서버가 없는 호스트 1대(h3) — 시간이 어긋나면 HA·인증·로그 시각이 틀어집니다(PTP 로 맞추면 무시).'],
    ['info', null, 'prod: NTP 서버 설정이 2가지 — c 가 다수(x, 2대)와 다릅니다.'],
  ]);
});

test('가상화 화면·물리 서버 — 보안 구성 칸·볼 것, SSH 를 방금 켜면 참고로', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const ids = {};
    for (const n of ['esx-a', 'esx-b', 'esx-c']) ids[n] = await mk('esxi_host', n);
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const report = (inv, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b', 'esx-c'].map(host) }] },
        ...['esx-a', 'esx-b', 'esx-c'].map((n, i) => ({ name: n, state: 'up', inventory: { esxiVersion: '8.0.3', esxiBuild: '24022510', ...inv[i] } })),
      ] }) }).then((r) => r.status);
    const ok = { sshRunning: false, sshPolicy: 'off', shellRunning: false, shellPolicy: 'off', ntpdRunning: true, ntpServers: ['10.0.0.1'], lockdown: 'lockdownDisabled' };
    // 처음 보고: esx-b 는 SSH 가 켜져 있음(언제부터인지 모름 → 주의), esx-c 는 NTP 서버가 다름(참고)
    assert.equal(await report([ok, { ...ok, sshRunning: true }, { ...ok, ntpServers: ['10.9.9.9'] }], Date.now()), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    let c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.sec.issues.map((i) => `${i.key}:${i.level}`), h.sec.lockdown]), [['esx-a', [], '꺼짐'], ['esx-b', ['ssh:warn'], '꺼짐'], ['esx-c', [], '꺼짐']]);
    assert.deepEqual([c.ntpDrift.common, c.ntpDrift.odd], ['10.0.0.1', ['esx-c']]);
    const sec = v.checks.filter((k) => k.kind === 'secure');
    assert.deepEqual(sec.map((k) => [k.level, k.host ?? null, k.deviceId ?? null]), [['warn', 'esx-b', ids['esx-b']], ['info', null, null]]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'secure' && k.host === 'esx-b'));
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.secureWarn, 1); // 컴퓨팅 요약·아침 요약 수
    // 질문 — 'SSH 켜진 호스트' 는 VM 전원·장비 종류로 읽지 않고 보안 구성 주제로
    const ask = async (tk, q) => (await t.call(tk, 'POST', '/api/ask', { q })).body;
    let a = await ask(tok.krview, 'SSH 켜진 호스트');
    assert.deepEqual([a.topic, a.total, a.rows.map((r) => [r.name, r.level, r.corpCode]), a.secKnown, a.unknown], ['hostsec', 1, [['esx-b', 'warn', 'KR']], 3, []]);
    a = await ask(tok.krview, 'NTP 없는 ESXi 몇 대?');
    assert.deepEqual([a.topic, a.count, a.total], ['hostsec', true, 0]);
    assert.equal((await ask(tok.krview, 'esx-a 보안 구성')).total, 0); // 이름 조각
    assert.equal((await ask(tok.usadmin, 'SSH 켜진 호스트')).total, 0); // 볼 수 없는 법인은 세지 않는다
    // 물리 서버 한 대 — 값과 볼 것
    const d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-b']}`)).body;
    assert.equal(d.host.security.values.sshRunning, '켜짐');
    assert.ok(d.checks.some((k) => k.level === 'warn' && k.text === 'ESXi 보안 구성: SSH 켜짐 — 처음 수집 때부터. 작업이 끝났으면 끄세요.'));
    // esx-b 는 끄고 esx-a 는 방금 켬 → esx-a 참고(작업 중), 전체 볼 것에서는 빠짐. 변경 기록에도 남는다.
    assert.equal(await report([{ ...ok, sshRunning: true }, ok, { ...ok, ntpServers: ['10.9.9.9'] }], Date.now() + 1000), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => h.sec.issues.map((i) => `${i.key}:${i.level}`)), [['ssh:info'], [], []]);
    assert.ok(!(await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'secure' && k.level === 'warn'));
    assert.deepEqual(securityCounts(t.db, [kr.id]), { known: 3, warn: 0, info: 1, byKey: { ssh: 1, shell: 0, ntp: 0, ntpd: 0, syslog: 0, mob: 0, lock: 0 } });
    assert.equal((await t.call(tok.krview, 'GET', '/api/compute/summary')).body.secureWarn, 0);
    const ch = t.db.prepare("SELECT device_id, old_value, new_value FROM config_changes WHERE field = 'sshRunning' ORDER BY device_id").all();
    assert.deepEqual(ch.map((r) => [r.device_id, r.old_value, r.new_value]), [[ids['esx-a'], '꺼짐', '켜짐'], [ids['esx-b'], '켜짐', '꺼짐']]);
    // 고급 설정(엣지 0.22.0) — esx-c 원격 syslog 없음·MOB 켜짐 → 주의 두 줄, 질문 'syslog 없는 호스트'·'MOB 켜진 호스트', 변경 기록 '원격 syslog'
    assert.equal(await report([{ ...ok, sshRunning: true, syslogHost: 'udp://10.0.0.5:514', lockFailures: 5 }, ok, { ...ok, ntpServers: ['10.9.9.9'], syslogHost: '', mobEnabled: true }], Date.now() + 1500), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(v.clusters.find((x) => x.name === 'prod').hosts[2].sec.issues.map((i) => `${i.key}:${i.level}`), ['syslog:warn', 'mob:warn']);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'secure' && k.level === 'warn').map((k) => k.text),
      ['prod: 원격 syslog 가 없는 호스트 1대(esx-c) — 호스트가 멈추면 그 전 로그를 잃습니다.', 'prod: MOB 가 켜진 호스트 1대(esx-c) — 보안 구성 가이드는 끄기를 권장합니다.']);
    assert.deepEqual([(await ask(tok.krview, 'syslog 없는 호스트')).secKey, (await ask(tok.krview, 'syslog 없는 호스트')).total], ['syslog', 1]);
    assert.deepEqual([(await ask(tok.krview, 'MOB 켜진 ESXi')).secKey, (await ask(tok.krview, '계정 잠금 꺼진 호스트')).secKey, (await ask(tok.krview, '계정 잠금 꺼진 호스트')).total], ['mob', 'lock', 0]);
    assert.equal((await ask(tok.krview, '잠금 모드 호스트')).secKey, null); // 잠금 모드는 계정 잠금이 아니다
    const sd = (await t.call(tok.krview, 'GET', `/api/compute/servers/${ids['esx-a']}`)).body.host.security.values;
    assert.deepEqual([sd.syslogHost, sd.lockFailures, sd.mobEnabled], ['udp://10.0.0.5:514', '5', null]);
    const sc = t.db.prepare("SELECT new_value FROM config_changes WHERE field = 'syslogHost'").all();
    assert.equal(sc.length, 0); // 처음 값은 기준으로만(변경 아님)
    // 옛 엣지(보안 구성 없음) 보고는 값을 지우지 않는다
    assert.equal(await report([{}, {}, {}], Date.now() + 2000), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.equal(v.clusters.find((x) => x.name === 'prod').hosts[0].sec.issues[0].key, 'ssh');
  } finally { await t.close(); }
});
