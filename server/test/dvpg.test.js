// 분산 포트그룹(엣지 0.23.0) — 엣지 파싱(VLAN 형·보안 정책·업링크 제외)·중앙 정제·저장(더 새로 읽은 것만)·오래됨·글·볼 것·네트워크 칸·VM 화면.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseDvVlan, parseDvSecurity, parseDvPortgroups, dvPortgroupsOf } from '../../edge/vcenter.js';
import { sanitizeDvPortgroups, vlanText, dvpgChecks, dvpgInfo, DVPG_STALE_MIN, MAX_DVPG_LINES } from '../src/hostnet/dvpg.js';
import { networkSummary } from '../src/vms/networks.js';

const vlanXml = (type, inner) => `<val xsi:type="VMwareDVSPortSetting"><vlan xsi:type="VmwareDistributedVirtualSwitch${type}"><inherited>false</inherited>${inner}</vlan></val>`;

test('엣지 — VLAN 형: 태그 하나·트렁크 범위·PVLAN, 범위 밖·모르는 형은 모름', () => {
  assert.deepEqual(parseDvVlan(vlanXml('VlanIdSpec', '<vlanId>120</vlanId>')), { type: 'vlan', id: 120 });
  assert.deepEqual(parseDvVlan(vlanXml('VlanIdSpec', '<vlanId>0</vlanId>')), { type: 'vlan', id: 0 });
  assert.deepEqual(parseDvVlan(vlanXml('PvlanSpec', '<pvlanId>101</pvlanId>')), { type: 'pvlan', id: 101 });
  assert.deepEqual(parseDvVlan(vlanXml('TrunkVlanSpec', '<vlanId><start>0</start><end>4094</end></vlanId>')), { type: 'trunk', ranges: [[0, 4094]] });
  // 거꾸로 된 범위는 버림
  assert.deepEqual(parseDvVlan(vlanXml('TrunkVlanSpec', '<vlanId><start>20</start><end>10</end></vlanId><vlanId><start>30</start><end>40</end></vlanId>')), { type: 'trunk', ranges: [[30, 40]] });
  assert.equal(parseDvVlan(vlanXml('VlanIdSpec', '<vlanId>5000</vlanId>')), null);
  assert.equal(parseDvVlan(vlanXml('SomethingSpec', '<vlanId>10</vlanId>')), null);
  assert.equal(parseDvVlan('<val xsi:type="DVPortSetting"><blocked><value>false</value></blocked></val>'), null);
});

test('엣지 — 보안 정책: macManagementPolicy 먼저, 없으면 securityPolicy(BoolPolicy), 둘 다 없으면 모름', () => {
  const mm = '<macManagementPolicy><inherited>false</inherited><allowPromiscuous>false</allowPromiscuous><macChanges>true</macChanges><forgedTransmits>true</forgedTransmits></macManagementPolicy>';
  const sp = '<securityPolicy><inherited>false</inherited><allowPromiscuous><inherited>false</inherited><value>true</value></allowPromiscuous><macChanges><inherited>true</inherited><value>false</value></macChanges><forgedTransmits><inherited>false</inherited><value>false</value></forgedTransmits></securityPolicy>';
  assert.deepEqual(parseDvSecurity(`<val>${sp}${mm}</val>`), { promiscuous: false, macChanges: true, forged: true });
  assert.deepEqual(parseDvSecurity(`<val>${sp}</val>`), { promiscuous: true, macChanges: false, forged: false });
  assert.equal(parseDvSecurity('<val><blocked><inherited>false</inherited><value>false</value></blocked></val>'), null);
});

test('엣지 — 업링크 포트그룹은 빼고, 스위치 참조는 이름으로, 이름순', () => {
  const pg = (ref, name, tags = '') => `<objects><obj type="DistributedVirtualPortgroup">${ref}</obj><propSet><name>config.defaultPortConfig</name>${vlanXml('VlanIdSpec', '<vlanId>7</vlanId>')}</propSet>`
    + `<propSet><name>config.distributedVirtualSwitch</name><val type="VmwareDistributedVirtualSwitch" xsi:type="ManagedObjectReference">dvs-9</val></propSet>`
    + `<propSet><name>name</name><val xsi:type="xsd:string">${name}</val></propSet><propSet><name>tag</name><val xsi:type="ArrayOfTag">${tags}</val></propSet></objects>`;
  const p = parseDvPortgroups(`<x>${pg('dvportgroup-2', 'b-pg')}${pg('dvportgroup-1', 'a&amp;pg')}${pg('dvportgroup-3', 'up', '<Tag><key>SYSTEM/DVS.UPLINKPG</key></Tag>')}`
    + '<objects><obj type="VmwareDistributedVirtualSwitch">dvs-9</obj><propSet><name>name</name><val xsi:type="xsd:string">DSwitch</val></propSet></objects></x>');
  assert.deepEqual(dvPortgroupsOf(p.pgs, p.switches).map((x) => [x.name, x.dvs, x.vlan.id]), [['a&pg', 'DSwitch', 7], ['b-pg', 'DSwitch', 7]]);
  // 스위치를 못 읽었으면 dvs 는 null
  assert.equal(dvPortgroupsOf(p.pgs, {})[0].dvs, null);
});

test('중앙 — 정제·글·볼 것', () => {
  const at = Date.now();
  assert.equal(sanitizeDvPortgroups(null), null);
  assert.equal(sanitizeDvPortgroups({ list: 'x' }), null);
  const s = sanitizeDvPortgroups({ readAt: at + 3600000, list: [
    { name: ' a ', dvs: 'D', vlan: { type: 'vlan', id: 10 }, sec: { promiscuous: true, macChanges: 'yes', forged: false }, extra: 1 },
    { name: 'a', vlan: { type: 'vlan', id: 11 } }, // 이름 중복 — 버림
    { name: 'x\u0007y' }, { name: 'z'.repeat(81) }, 7, null,
    { name: 'b', vlan: { type: 'trunk', ranges: [[1, 2], [5, 3], ['1', 2], [4094, 4095]] }, sec: {} },
    { name: 'c', vlan: { type: 'vlan', id: 4096 }, dvs: 'bad\u0001' },
  ] }, at);
  assert.equal(s.readAt, at); // 받은 시각을 넘지 못함
  assert.deepEqual(s.list, [
    { name: 'a', dvs: 'D', vlan: { type: 'vlan', id: 10 }, sec: { promiscuous: true, macChanges: null, forged: false } },
    { name: 'b', dvs: null, vlan: { type: 'trunk', ranges: [[1, 2], [4094, 4095]] }, sec: null },
    { name: 'c', dvs: null, vlan: null, sec: null },
  ]);
  assert.deepEqual([vlanText({ type: 'vlan', id: 20 }), vlanText({ type: 'vlan', id: 0 }), vlanText({ type: 'pvlan', id: 101 }), vlanText({ type: 'trunk', ranges: [[0, 4094]] }), vlanText(null)],
    ['VLAN 20', '태그 없음', 'PVLAN 101', '트렁크 0-4094', null]);
  assert.equal(vlanText({ type: 'trunk', ranges: [[1, 1], [3, 4], [6, 6], [8, 9], [11, 11], [13, 13]] }), '트렁크 1,3-4,6,8-9 외 2');
  assert.deepEqual(dvpgInfo({ name: 'a', dvs: 'D', vlan: { type: 'vlan', id: 10 }, sec: { promiscuous: true, macChanges: false, forged: true } }),
    { dvs: 'D', vlanText: 'VLAN 10', vlan: { type: 'vlan', id: 10 }, secOpen: ['무차별 모드', '위조 전송'], secKnown: true });

  // 볼 것 — 켜진 VM 이 붙은 허용 포트그룹은 주의(최대 5줄 + 요약), 붙은 VM 없는 것은 참고 한 줄, 거부·모름은 없음
  const open = { promiscuous: true, macChanges: false, forged: false };
  const map = new Map([
    ...Array.from({ length: 7 }, (_, i) => [`used-${i}`, { name: `used-${i}`, dvs: 'D', sec: open }]),
    ['idle', { name: 'idle', dvs: null, sec: { promiscuous: false, macChanges: true, forged: false } }],
    ['shut', { name: 'shut', sec: { promiscuous: false, macChanges: false, forged: false } }],
    ['unk', { name: 'unk', sec: null }],
  ]);
  const usage = new Map(Array.from({ length: 7 }, (_, i) => [`used-${i}`, i + 1]));
  const c = dvpgChecks(map, usage);
  assert.equal(c.filter((x) => x.level === 'warn' && x.net).length, MAX_DVPG_LINES);
  assert.equal(c[0].net, 'used-6'); // 켜진 VM 많은 것부터
  assert.match(c[0].text, /used-6\(D\): 무차별 모드 허용 — 켜진 VM 7대/);
  assert.match(c[MAX_DVPG_LINES].text, /2곳 더/);
  assert.deepEqual(c.at(-1), { level: 'info', kind: 'dvpgsec', net: 'idle', text: c.at(-1).text });
  assert.match(c.at(-1).text, /VM 이 붙지 않은 분산 포트그룹 1곳/);
  assert.deepEqual(dvpgChecks(null), []);

  // 네트워크 칸 — 분산 포트그룹이면 dvpg, 모르면 dvpgKnown false
  const n = networkSummary([{ nets: '["used-0","std"]', power: 'on', host_name: 'h' }], new Map([['std', new Set([5])]]), map);
  assert.equal(n.dvpgKnown, true);
  assert.deepEqual(n.list.map((x) => [x.name, x.vlans, x.dvpg?.secOpen ?? null]), [['std', [5], null], ['used-0', null, ['무차별 모드']]]);
  assert.equal(networkSummary([{ nets: '["a"]', power: 'on' }]).dvpgKnown, false);
});

test('중앙 — 보고 저장(vCenter 만·더 새로 읽은 것만)·오래됨·가상화 화면·VM 화면', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    for (const [type, name] of [['vcenter', 'kr-vc-01'], ['esxi_host', 'kr-esx-01']]) {
      await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
    }
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    await post('vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'u-1', name: 'web-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-web-v110', 'VM Network'] },
      { key: 'u-2', name: 'lab-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-lab'] },
    ] });
    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const esxId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-esx-01'").get().id;
    const now = Date.now();
    const dv = (readAt, list) => ({ readAt, list });
    const LIST = [
      { name: 'dvpg-web-v110', dvs: 'DSwitch-Prod', vlan: { type: 'vlan', id: 110 }, sec: { promiscuous: false, macChanges: false, forged: false } },
      { name: 'dvpg-lab', dvs: 'DSwitch-Prod', vlan: { type: 'trunk', ranges: [[0, 4094]] }, sec: { promiscuous: true, macChanges: true, forged: true } },
    ];
    await post('report', { collectedAt: now, devices: [
      { name: 'kr-vc-01', state: 'up', dvPortgroups: dv(now - 60000, LIST) },
      { name: 'kr-esx-01', state: 'up', dvPortgroups: dv(now, LIST), nics: { readAt: now, nics: [{ device: 'vmnic0', up: true, speedMb: 25000 }], switches: [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0'] }], portgroups: [{ name: 'VM Network', vlan: 30, vswitch: 'vSwitch0' }] } },
    ] });
    // ESXi 장비에 실린 분산 포트그룹은 버린다
    assert.deepEqual(t.db.prepare('SELECT device_id, read_at FROM vcenter_dvpg').all().map((r) => [r.device_id, r.read_at]), [[vcId, now - 60000]]);
    // 같은·옛 읽은 시각은 덮지 않는다
    await post('report', { collectedAt: now, devices: [{ name: 'kr-vc-01', state: 'up', dvPortgroups: dv(now - 120000, []) }] });
    assert.equal(JSON.parse(t.db.prepare('SELECT data FROM vcenter_dvpg').get().data).length, 2);

    const v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body;
    const by = Object.fromEntries(v.networks.list.map((x) => [x.name, x]));
    assert.equal(v.networks.dvpgKnown, true);
    assert.deepEqual([by['dvpg-web-v110'].dvpg.vlanText, by['dvpg-web-v110'].dvpg.dvs, by['dvpg-web-v110'].dvpg.secOpen], ['VLAN 110', 'DSwitch-Prod', []]);
    assert.deepEqual([by['dvpg-lab'].dvpg.vlanText, by['dvpg-lab'].dvpg.secOpen], ['트렁크 0-4094', ['무차별 모드', '위조 전송', 'MAC 주소 변경']]);
    assert.equal(by['VM Network'].dvpg, null); // 표준 포트그룹(VLAN 은 클러스터 호스트 NIC 보고에서 — 여기서는 클러스터 보고 없음)
    const chk = v.checks.filter((c) => c.kind === 'dvpgsec');
    assert.deepEqual(chk.map((c) => [c.level, c.net]), [['warn', 'dvpg-lab']]);

    // VM 화면 — 분산은 스위치·VLAN, 표준은 이 VM 호스트의 VLAN, 허용 포트그룹이면 참고 줄
    const w = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/u-1`)).body;
    assert.deepEqual(w.networks.map((x) => [x.name, x.dvpg?.vlanText ?? null, x.std]), [['VM Network', null, { vswitch: 'vSwitch0', vlan: 30 }], ['dvpg-web-v110', 'VLAN 110', null]]);
    const lab = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/u-2`)).body;
    assert.ok(lab.checks.some((c) => c.level === 'info' && c.text.includes('dvpg-lab: 무차별 모드·위조 전송·MAC 주소 변경 허용')));
    assert.ok(esxId);

    // 오래됨 — 읽은 지 DVPG_STALE_MIN 넘으면 모름(칸·볼 것 모두)
    t.db.prepare('UPDATE vcenter_dvpg SET read_at = ?').run(now - (DVPG_STALE_MIN + 1) * 60000);
    const old = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body;
    assert.equal(old.networks.dvpgKnown, false);
    assert.equal(old.networks.list.find((x) => x.name === 'dvpg-lab').dvpg, null);
    assert.equal(old.checks.some((c) => c.kind === 'dvpgsec'), false);
    // 다른 법인은 그 vCenter 를 못 본다
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/compute/vcenters/${vcId}`)).status, 404);
  } finally { await t.close(); }
});

test('VLAN 으로 VM 찾기 — 분산(vCenter·이름 짝)·표준(호스트·이름 짝), 트렁크는 세지 않음, 범위·질문', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1, usDc1 } = s;
    for (const [corp, dc, type, name] of [[kr, krDc1, 'vcenter', 'kr-vc-01'], [kr, krDc1, 'esxi_host', 'kr-esx-01'], [kr, krDc1, 'esxi_host', 'kr-esx-02'], [us, usDc1, 'vcenter', 'us-vc-01']]) {
      await t.call(corp.code === 'KR' ? tok.kradmin : tok.usadmin, 'POST', `/api/corps/${corp.id}/devices`, { datacenterId: dc.id, type, name });
    }
    const krTok = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const usTok = (await t.call(tok.admin, 'POST', `/api/corps/${us.id}/agents`, { name: 'e2' })).body.token;
    const post = (token, path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const now = Date.now();
    const nics = (pgs) => ({ readAt: now, nics: [{ device: 'vmnic0', up: true, speedMb: 25000 }], switches: [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0'] }], portgroups: pgs });
    await post(krTok, 'report', { collectedAt: now, devices: [
      { name: 'kr-vc-01', state: 'up', dvPortgroups: { readAt: now, list: [
        { name: 'dvpg-app', vlan: { type: 'vlan', id: 120 } }, { name: 'dvpg-pv', vlan: { type: 'pvlan', id: 120 } },
        { name: 'dvpg-other', vlan: { type: 'vlan', id: 121 } }, { name: 'dvpg-trunk', vlan: { type: 'trunk', ranges: [[100, 199]] } }] } },
      // 표준 'VM Network' 는 esx-01 에서만 VLAN 120(esx-02 는 20) — 호스트마다 다를 수 있다
      { name: 'kr-esx-01', state: 'up', nics: nics([{ name: 'VM Network', vlan: 120, vswitch: 'vSwitch0' }, { name: 'guest-trunk', vlan: 4095, vswitch: 'vSwitch0' }]) },
      { name: 'kr-esx-02', state: 'up', nics: nics([{ name: 'VM Network', vlan: 20, vswitch: 'vSwitch0' }]) },
    ] });
    await post(usTok, 'report', { collectedAt: now, devices: [{ name: 'us-vc-01', state: 'up', dvPortgroups: { readAt: now, list: [{ name: 'dvpg-app', vlan: { type: 'vlan', id: 120 } }] } }] });
    await post(krTok, 'vms', { vcenter: 'kr-vc-01', vms: [
      { key: 'k1', name: 'app-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-app'] },
      { key: 'k2', name: 'pv-01', power: 'on', host: 'kr-esx-02', networks: ['dvpg-pv'] },
      { key: 'k3', name: 'other-01', power: 'on', host: 'kr-esx-02', networks: ['dvpg-other'] },
      { key: 'k4', name: 'tr-01', power: 'on', host: 'kr-esx-01', networks: ['dvpg-trunk'] },
      { key: 'k5', name: 'std-01', power: 'on', host: 'kr-esx-01', networks: ['VM Network'] },
      { key: 'k6', name: 'std-02', power: 'off', host: 'kr-esx-02', networks: ['VM Network'] },
      { key: 'k7', name: 'old-01', power: 'on', host: 'kr-esx-01' },
    ] });
    await post(usTok, 'vms', { vcenter: 'us-vc-01', vms: [{ key: 'u1', name: 'us-app-01', power: 'on', networks: ['dvpg-app'] }] });

    const kr120 = (await t.call(tok.krview, 'GET', '/api/vms?vlan=120')).body;
    assert.deepEqual(kr120.rows.map((v) => v.name), ['app-01', 'pv-01', 'std-01']);
    assert.deepEqual(kr120.vlan, { vlan: 120, dvpgPgs: 2, dvpgVcs: 1, stdPgs: 1, stdHosts: 1, trunks: 2, knownVcs: 1, knownHosts: 2 });
    // 중앙은 두 법인, US 범위 계정은 US 만
    assert.deepEqual((await t.call(tok.admin, 'GET', '/api/vms?vlan=120')).body.rows.map((v) => v.name), ['app-01', 'pv-01', 'std-01', 'us-app-01']);
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/vms?vlan=120')).body.rows.map((v) => v.name), ['us-app-01']);
    // 아무 포트그룹도 그 VLAN 이 아니면 0
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms?vlan=999')).body.total, 0);
    for (const bad of ['4095', '-1', 'x', '12.5']) assert.equal((await t.call(tok.krview, 'GET', `/api/vms?vlan=${bad}`)).status, 400);
    // 오래된 분산 포트그룹은 쓰지 않음
    t.db.prepare("UPDATE vcenter_dvpg SET read_at = ? WHERE device_id = (SELECT id FROM devices WHERE name = 'kr-vc-01')").run(now - (DVPG_STALE_MIN + 1) * 60000);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms?vlan=120')).body.rows.map((v) => v.name), ['std-01']);
    t.db.prepare('UPDATE vcenter_dvpg SET read_at = ?').run(now);

    // 질문 — 'VLAN 120 에 붙은 VM'·'VLAN 120 켜진 VM'·'VLAN 120'
    const ask = async (q) => (await t.call(tok.krview, 'POST', '/api/ask', { q })).body;
    let a = await ask('VLAN 120 에 붙은 VM');
    assert.deepEqual([a.topic, a.rows.map((v) => v.name), a.vmVlan.dvpgPgs, a.vmVlan.trunks], ['vms', ['app-01', 'pv-01', 'std-01'], 2, 2]);
    a = await ask('VLAN 120');
    assert.deepEqual([a.topic, a.total], ['vms', 3]);
    a = await ask('vlan 20 꺼진 VM');
    assert.deepEqual(a.rows.map((v) => v.name), ['std-02']);
  } finally { await t.close(); }
});
