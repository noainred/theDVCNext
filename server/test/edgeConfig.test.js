// 엣지 설정 초안(web/src/edgeConfig.js) — 종류·제조사별 수집 방식 · 비밀값 없음 · 폐기 장비 제외 · 주소 → URL/호스트.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEdgeConfig, entryFor, envText } from '../../web/src/edgeConfig.js';

const devs = [
  { name: 'vc1', type: 'vcenter', mgmtAddress: 'vc1.corp.local', vendor: 'VMware' },
  { name: 'esx1', type: 'esxi_host', mgmtAddress: '10.0.0.11', vendor: 'Dell' },
  { name: 'srv1', type: 'server', mgmtAddress: '10.0.0.21', vendor: 'Dell' },
  { name: 'unity1', type: 'storage', mgmtAddress: 'https://unity1.corp.local', vendor: 'Dell EMC', model: 'Unity XT 480' },
  { name: 'nas1', type: 'storage', mgmtAddress: '10.0.0.31', vendor: 'NetApp' },
  { name: 'leaf1', type: 'network', mgmtAddress: '10.0.1.1', vendor: 'Arista' },
  { name: 'nx1', type: 'network', mgmtAddress: '10.0.1.2', vendor: 'Cisco', model: 'Nexus 93180YC' },
  { name: 'fw1', type: 'other', mgmtAddress: 'fd00::5', vendor: 'Fortinet' },
  { name: 'old', type: 'server', mgmtAddress: '10.0.0.99', status: 'retired' },
];

test('엣지 설정 초안', () => {
  const { files, skipped } = buildEdgeConfig(devs);
  assert.equal(skipped, 1);
  assert.deepEqual(Object.fromEntries(Object.entries(files).map(([k, l]) => [k, l.map((e) => e.device)])), {
    VCENTERS_FILE: ['vc1'], REDFISH_FILE: ['srv1'], STORAGE_FILE: ['unity1'], SNMP_FILE: ['fw1', 'nas1'], NETWORK_FILE: ['leaf1', 'nx1'],
  });
  assert.deepEqual(Object.keys(files), ['VCENTERS_FILE', 'REDFISH_FILE', 'STORAGE_FILE', 'NETWORK_FILE', 'SNMP_FILE']);
  assert.equal(files.VCENTERS_FILE[0].url, 'https://vc1.corp.local');
  assert.equal(files.STORAGE_FILE[0].url, 'https://unity1.corp.local');
  assert.equal(files.STORAGE_FILE[0].kind, 'unity');
  assert.equal(files.NETWORK_FILE[1].kind, 'nxos');
  assert.equal(files.SNMP_FILE[0].host, 'fd00::5');
  // 비밀값은 넣지 않는다 — 환경 변수 이름만
  const text = JSON.stringify(files);
  assert.ok(!/"password"|"community"/.test(text));
  assert.equal(buildEdgeConfig(devs, { esxiRedfish: true }).files.REDFISH_FILE.length, 2);
  assert.equal(entryFor({ name: 'x', type: 'server', mgmtAddress: '' })[1].url, 'https://<관리 주소>');
  const env = envText('https://portal.example', files);
  assert.match(env, /^CENTRAL_URL=https:\/\/portal\.example\nAGENT_TOKEN=<발급받은 dvce_ 토큰>/);
  assert.match(env, /SNMP_FILE=\/etc\/dvc\/snmp\.json/);
  assert.match(env, /SNMP_COMMUNITY=<값/);
});
