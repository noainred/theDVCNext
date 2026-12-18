// SNMP v2c — BER 왕복 · 가짜 에이전트(UDP)로 GET·GETBULK 걷기 · 지표 요약 · 시한 · 엣지 보고 조립(재부팅 감지·응답 없음 = down).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { encodeRequest, encodeResponse, decodeMessage, encOid, PDU, OIDS, collectSnmp, summarize } from '../../edge/snmp.js';
import { collectSnmpAll, _resetSnmpUptime } from '../../edge/agent.js';

test('BER 왕복 — 정수 경계·OID 큰 숫자·문자열', () => {
  const m = decodeMessage(encodeResponse({ community: 'pub', requestId: 70000, varbinds: [
    ['1.3.6.1.2.1.1.3.0', { type: 'timeticks', value: 4294967295 }], ['1.3.6.1.4.1.2636.3.1.13.1.8.9.1.0.0', { type: 'int', value: -129 }],
    ['1.3.6.1.2.1.1.1.0', { type: 'str', value: 'Linux 장비' }], ['1.3.6.1.2.1.1.2.0', { type: 'endOfMibView' }],
  ] }));
  assert.equal(m.requestId, 70000);
  assert.equal(m.pduType, PDU.RESPONSE);
  assert.deepEqual(m.varbinds.map(([o]) => o), ['1.3.6.1.2.1.1.3.0', '1.3.6.1.4.1.2636.3.1.13.1.8.9.1.0.0', '1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.2.0']);
  assert.deepEqual(m.varbinds.map(([, v]) => v), [4294967295, -129, 'Linux 장비', { endOfMib: true }]);
  const r = decodeMessage(encodeRequest({ community: 'c', pduType: PDU.GETBULK, requestId: 5, oids: [OIDS.hrProcessorLoad], nonRepeaters: 0, maxRepetitions: 25 }));
  assert.equal(r.errorIndex, 25);
  assert.throws(() => decodeMessage(Buffer.from([0x30, 0x84, 1, 2, 3, 4])));
  assert.throws(() => decodeMessage(encOid('1.3.6')));
  assert.throws(() => decodeMessage(Buffer.from([0x30, 0x05, 0x02, 0x01])));
});

/** 가짜 에이전트 — mib: 정렬된 [oid, value] 목록. community 가 다르면 답하지 않는다(v2c 동작). */
function fakeAgent(mib, community = 'secret') {
  const sorted = [...mib].sort((a, b) => cmp(a[0], b[0]));
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    const m = decodeMessage(msg);
    if (m.community !== community) return;
    let vbs = [];
    if (m.pduType === PDU.GET) vbs = m.varbinds.map(([o]) => [o, sorted.find(([x]) => x === o)?.[1] || { type: 'noSuchObject' }]);
    if (m.pduType === PDU.GETBULK) {
      let i = sorted.findIndex(([x]) => cmp(x, m.varbinds[0][0]) > 0);
      for (let k = 0; k < m.errorIndex; k += 1, i += 1) vbs.push(i >= 0 && i < sorted.length ? sorted[i] : [m.varbinds[0][0], { type: 'endOfMibView' }]);
      if (i < 0) vbs = [[m.varbinds[0][0], { type: 'endOfMibView' }]];
    }
    sock.send(encodeResponse({ community, requestId: m.requestId, varbinds: vbs }), rinfo.port, rinfo.address);
  });
  return new Promise((r) => sock.bind(0, '127.0.0.1', () => r({ port: sock.address().port, close: () => sock.close() })));
}
function cmp(a, b) {
  const x = a.split('.').map(Number); const y = b.split('.').map(Number);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

const MIB = (uptime = 8640000 * 3) => [
  [OIDS.sysDescr, { type: 'str', value: 'Linux fw01 5.15' }], [OIDS.sysUpTime, { type: 'timeticks', value: uptime }], [OIDS.sysName, { type: 'str', value: 'fw01' }],
  ...[10, 30, 50, 70].map((v, i) => [`${OIDS.hrProcessorLoad}.${196608 + i}`, { type: 'int', value: v }]),
  // hrStorage: 1 = RAM(4KiB 단위 1000 중 600), 31 = / (1000 중 900), 32 = /boot(1000 중 100), 40 = 가상 메모리(무시)
  [`${OIDS.hrStorageType}.1`, { type: 'oid', value: OIDS.hrStorageRam }], [`${OIDS.hrStorageType}.31`, { type: 'oid', value: OIDS.hrStorageFixedDisk }],
  [`${OIDS.hrStorageType}.32`, { type: 'oid', value: OIDS.hrStorageFixedDisk }], [`${OIDS.hrStorageType}.40`, { type: 'oid', value: '1.3.6.1.2.1.25.2.1.3' }],
  ...[1, 31, 32, 40].map((i) => [`${OIDS.hrStorageUnits}.${i}`, { type: 'int', value: 4096 }]),
  ...[1, 31, 32, 40].map((i) => [`${OIDS.hrStorageSize}.${i}`, { type: 'int', value: 1000 }]),
  [`${OIDS.hrStorageUsed}.1`, { type: 'int', value: 600 }], [`${OIDS.hrStorageUsed}.31`, { type: 'int', value: 900 }], [`${OIDS.hrStorageUsed}.32`, { type: 'int', value: 100 }], [`${OIDS.hrStorageUsed}.40`, { type: 'int', value: 999 }],
  // 포트 60개(걷기가 여러 번 이어지는지) — 1~50 up, 51~55 down, 56~60 관리자 끔
  ...Array.from({ length: 60 }, (_, i) => [`${OIDS.ifAdminStatus}.${i + 1}`, { type: 'int', value: i >= 55 ? 2 : 1 }]),
  ...Array.from({ length: 60 }, (_, i) => [`${OIDS.ifOperStatus}.${i + 1}`, { type: 'int', value: i < 50 ? 1 : 2 }]),
  ['1.3.6.1.2.1.31.1.1.1.1.1', { type: 'str', value: 'eth0' }],
];

test('가짜 에이전트로 수집 — CPU 평균·RAM·가장 찬 디스크·포트·업타임', async () => {
  const a = await fakeAgent(MIB());
  try {
    const s = await collectSnmp({ host: '127.0.0.1', port: a.port, community: 'secret' });
    assert.deepEqual({ cpu: s.cpu, memory: s.memory, disk: s.disk, ports: s.ports, up: s.uptimeSec, name: s.sysName, partial: s.partial },
      { cpu: 40, memory: 60, disk: 90, ports: { up: 50, down: 5, adminDown: 5 }, up: 259200, name: 'fw01', partial: [] });
    // 커뮤니티가 틀리면 응답 없음(시한)
    await assert.rejects(collectSnmp({ host: '127.0.0.1', port: a.port, community: 'wrong' }, { timeoutMs: 150 }), /응답 없음/);
  } finally { a.close(); }
});

test('표가 없는 장비 — 값은 null, 일부 못 읽음 없이 비움', () => {
  assert.deepEqual(summarize({}), { cpu: null, memory: null, disk: null, ports: null });
  const bad = summarize({ cpuLoads: new Map([['1', 150], ['2', null]]), stType: new Map([['1', OIDS.hrStorageRam]]), stUnits: new Map([['1', 4096]]), stSize: new Map([['1', 0]]), stUsed: new Map([['1', 5]]) });
  assert.equal(bad.cpu, null); // 0~100 밖은 버린다
  assert.equal(bad.memory, null); // 크기 0 은 계산하지 않는다
});

test('엣지 보고 조립 — 재부팅 감지·응답 없음은 down·모르는 장비 무시', async () => {
  _resetSnmpUptime();
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'snmp-')), 'snmp.json');
  fs.writeFileSync(file, JSON.stringify([{ device: 'fw', host: '127.0.0.1', communityEnv: 'T_SNMP_C' }, { device: 'gone', host: '127.0.0.1', community: 'x' }, { device: 'ups', host: '127.0.0.1', community: 'x' }]));
  process.env.T_SNMP_C = 'from-env';
  const config = { devices: [{ name: 'fw' }, { name: 'ups' }] };
  let up = 500000;
  const seen = [];
  const collector = async (v) => {
    seen.push(v.community);
    if (v.device === 'ups') throw new Error('응답 없음(시한 초과 — 주소·포트·커뮤니티·ACL 확인)');
    return { sysName: 'fw', sysDescr: 'FortiGate', uptimeSec: up, cpu: 12, memory: 40, disk: null, ports: { up: 4, down: 1, adminDown: 0 }, partial: ['storage'] };
  };
  let r = await collectSnmpAll(config, file, { collector });
  assert.deepEqual(seen.sort(), ['from-env', 'x']);
  assert.equal(r.fw.state, 'up');
  assert.match(r.fw.detail, /포트 up 4 · down 1/);
  assert.doesNotMatch(r.fw.detail, /재부팅/);
  assert.equal(r.ups.state, 'down');
  assert.equal(r.gone, undefined);
  up = 60;
  r = await collectSnmpAll(config, file, { collector });
  assert.match(r.fw.detail, /재부팅 감지/);
  assert.match(r.fw.detail, /일부 못 읽음\(storage\)/);
  delete process.env.T_SNMP_C;
});
