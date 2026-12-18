// 엣지 vCenter 수집기 — 가짜 vCenter(SOAP)로 로그인·페이지·집계·인증 실패 중단·시한을 확인한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize, collectVcenter, _resetAdvCache, _resetDvpgCache } from '../../edge/vcenter.js';
import { runOnce } from '../../edge/agent.js';

const obj = (type, ref, props) => `<objects><obj type="${type}">${ref}</obj>${Object.entries(props)
  .map(([k, v]) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`).join('')}</objects>`;
const GB = 1024 ** 3;
const PAGE1 = [
  obj('HostSystem', 'host-1', { name: 'kr-esx-01', parent: 'domain-c1', 'runtime.connectionState': 'connected', 'runtime.inMaintenanceMode': 'false', 'summary.hardware.cpuMhz': 2000, 'summary.hardware.numCpuCores': 10, 'summary.hardware.memorySize': 100 * GB, 'summary.quickStats.overallCpuUsage': 5000, 'summary.quickStats.overallMemoryUsage': 51200 }),
  obj('HostSystem', 'host-2', { name: 'kr-esx-02', parent: 'domain-c1', 'runtime.connectionState': 'notResponding', 'summary.hardware.cpuMhz': 2000, 'summary.hardware.numCpuCores': 10, 'summary.hardware.memorySize': 100 * GB, 'summary.quickStats.overallCpuUsage': 0, 'summary.quickStats.overallMemoryUsage': '' }),
].join('');
const PAGE2 = [
  obj('VirtualMachine', 'vm-1', { 'runtime.powerState': 'poweredOn', 'summary.config.template': 'false' }),
  obj('VirtualMachine', 'vm-2', { 'runtime.powerState': 'poweredOff', 'summary.config.template': 'false' }),
  obj('VirtualMachine', 'vm-t', { 'runtime.powerState': 'poweredOff', 'summary.config.template': 'true' }),
  obj('Datastore', 'ds-1', { 'summary.capacity': 1000, 'summary.freeSpace': 250, 'summary.accessible': 'true' }),
  obj('Datastore', 'ds-2', { 'summary.capacity': 1000, 'summary.freeSpace': '', 'summary.accessible': 'true' }),
].join('');

const dvpg = (ref, name, vlan, sec, tags = '') => `<objects><obj type="DistributedVirtualPortgroup">${ref}</obj>`
  + `<propSet><name>config.defaultPortConfig</name><val xsi:type="VMwareDVSPortSetting"><blocked><inherited>false</inherited><value>false</value></blocked>${vlan}${sec}</val></propSet>`
  + '<propSet><name>config.distributedVirtualSwitch</name><val type="VmwareDistributedVirtualSwitch" xsi:type="ManagedObjectReference">dvs-21</val></propSet>'
  + `<propSet><name>name</name><val xsi:type="xsd:string">${name}</val></propSet><propSet><name>tag</name><val xsi:type="ArrayOfTag">${tags}</val></propSet></objects>`;
const MM = (p, f) => `<macManagementPolicy><inherited>false</inherited><allowPromiscuous>${p}</allowPromiscuous><macChanges>false</macChanges><forgedTransmits>${f}</forgedTransmits><macLearningPolicy><inherited>false</inherited><enabled>false</enabled></macLearningPolicy></macManagementPolicy>`;
const DVPG_XML = dvpg('dvportgroup-1', 'dvpg-app-v120', '<vlan xsi:type="VmwareDistributedVirtualSwitchVlanIdSpec"><inherited>false</inherited><vlanId>120</vlanId></vlan>', MM('true', 'false'))
  + dvpg('dvportgroup-2', 'dvpg-trunk', '<vlan xsi:type="VmwareDistributedVirtualSwitchTrunkVlanSpec"><inherited>false</inherited><vlanId><start>100</start><end>199</end></vlanId><vlanId><start>300</start><end>300</end></vlanId></vlan>', MM('false', 'false'))
  + dvpg('dvportgroup-3', 'DSwitch-Prod-DVUplinks-21', '<vlan xsi:type="VmwareDistributedVirtualSwitchTrunkVlanSpec"><inherited>false</inherited><vlanId><start>0</start><end>4094</end></vlanId></vlan>', '', '<Tag><key>SYSTEM/DVS.UPLINKPG</key></Tag>')
  + '<objects><obj type="VmwareDistributedVirtualSwitch">dvs-21</obj><propSet><name>name</name><val xsi:type="xsd:string">DSwitch-Prod</val></propSet></objects>';

function fakeVcenter({ hang = false } = {}) {
  const stats = { logins: 0, logouts: 0, destroyed: 0 };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (hang && body.includes('RetrievePropertiesEx')) return; // 응답하지 않는다
      const ok = (inner) => { res.setHeader('content-type', 'text/xml'); res.end(`<soapenv:Envelope><soapenv:Body>${inner}</soapenv:Body></soapenv:Envelope>`); };
      if (body.includes('RetrieveServiceContent')) {
        return ok('<RetrieveServiceContentResponse><returnval><rootFolder type="Folder">group-d1</rootFolder><propertyCollector type="PropertyCollector">propertyCollector</propertyCollector><viewManager type="ViewManager">ViewManager</viewManager><sessionManager type="SessionManager">SessionManager</sessionManager><perfManager type="PerformanceManager">PerfMgr</perfManager><about><version>8.0.2</version></about></returnval></RetrieveServiceContentResponse>');
      }
      if (body.includes('<Login ')) {
        stats.logins += 1;
        if (!body.includes('<password>Good&amp;Pass</password>')) {
          res.statusCode = 500;
          return ok('<soapenv:Fault><faultcode>ServerFaultCode</faultcode><faultstring>Cannot complete login due to an incorrect user name or password.</faultstring><detail><InvalidLoginFault xsi:type="InvalidLogin"/></detail></soapenv:Fault>');
        }
        res.setHeader('set-cookie', 'vmware_soap_session="abc"; Path=/; HttpOnly');
        return ok('<LoginResponse><returnval><key>k</key></returnval></LoginResponse>');
      }
      if (!String(req.headers.cookie || '').includes('vmware_soap_session')) { res.statusCode = 500; return ok('<soapenv:Fault><faultstring>NotAuthenticated</faultstring></soapenv:Fault>'); }
      if (body.includes('<pathSet>perfCounter</pathSet>')) { stats.counterReads = (stats.counterReads || 0) + 1; return ok(COUNTERS_XML); }
      if (body.includes('<QueryPerf ')) {
        stats.perfQueries = (stats.perfQueries || 0) + 1;
        return ok('<QueryPerfResponse><returnval xsi:type="PerfEntityMetricCSV"><entity type="HostSystem">host-1</entity><sampleInfoCSV>20,x</sampleInfoCSV>'
          + '<value><id><counterId>100</counterId><instance></instance></id><value>4000</value></value>'
          + '<value><id><counterId>106</counterId><instance></instance></id><value>12</value></value></returnval></QueryPerfResponse>');
      }
      if (body.includes('<pathSet>triggeredAlarmState</pathSet>')) {
        stats.alarmReads = (stats.alarmReads || 0) + 1;
        const st = (key, type, ref, alarm, status, ack) => `<AlarmState xsi:type="AlarmState"><key>${key}</key><entity type="${type}">${ref}</entity><alarm type="Alarm">${alarm}</alarm><overallStatus>${status}</overallStatus><time>2026-12-18T01:00:00Z</time><acknowledged>${ack}</acknowledged></AlarmState>`;
        // 호스트 경보가 클러스터에도 올라와 겹쳐 보이는 경우 — key 로 한 번만 센다
        return ok(`<RetrievePropertiesExResponse><returnval><objects><obj type="ClusterComputeResource">domain-c1</obj><propSet><name>name</name><val xsi:type="xsd:string">kr-prod</val></propSet>`
          + `<propSet><name>triggeredAlarmState</name><val xsi:type="ArrayOfAlarmState">${st('alarm-5.host-1', 'HostSystem', 'host-1', 'alarm-5', 'red', 'false')}${st('alarm-9.domain-c1', 'ClusterComputeResource', 'domain-c1', 'alarm-9', 'yellow', 'false')}</val></propSet></objects>`
          + `<objects><obj type="HostSystem">host-1</obj><propSet><name>name</name><val xsi:type="xsd:string">kr-esx-01</val></propSet><propSet><name>triggeredAlarmState</name><val xsi:type="ArrayOfAlarmState">${st('alarm-5.host-1', 'HostSystem', 'host-1', 'alarm-5', 'red', 'false')}${st('alarm-1.host-1', 'HostSystem', 'host-1', 'alarm-1', 'gray', 'false')}</val></propSet></objects></returnval></RetrievePropertiesExResponse>`);
      }
      if (body.includes('<obj type="Alarm">')) {
        stats.alarmNameReads = (stats.alarmNameReads || 0) + 1;
        return ok(`<RetrievePropertiesExResponse><returnval>${obj('Alarm', 'alarm-5', { 'info.name': 'Host hardware sensor status' })}${obj('Alarm', 'alarm-9', { 'info.name': 'vSphere HA failover in progress' })}</returnval></RetrievePropertiesExResponse>`);
      }
      if (body.includes('RetrievePropertiesEx') && body.includes('<pathSet>config.service.service</pathSet>')) {
        stats.hostCfgReads = (stats.hostCfgReads || 0) + 1;
        return ok('<RetrievePropertiesExResponse><returnval><objects><obj type="HostSystem">host-1</obj>'
          + '<propSet><name>config.dateTimeInfo.ntpConfig.server</name><val xsi:type="ArrayOfString"><string>10.0.0.1</string></val></propSet>'
          + '<propSet><name>config.service.service</name><val xsi:type="ArrayOfHostService"><HostService><key>TSM-SSH</key><running>true</running><policy>off</policy></HostService></val></propSet>'
          + '<propSet><name>configManager.advancedOption</name><val type="OptionManager">EsxHostAdvSettings-1</val></propSet>'
          + '</objects></returnval></RetrievePropertiesExResponse>');
      }
      // 고급 설정(0.22.0) — 호스트 OptionManager 의 QueryOptions. MOB 이름은 없는 것처럼(InvalidName) — 그 값만 모름
      if (body.includes('<QueryOptions ')) {
        stats.advReads = (stats.advReads || 0) + 1;
        if (!body.includes('EsxHostAdvSettings-1')) { res.statusCode = 500; return ok('<soapenv:Fault><faultstring>bad ref</faultstring><detail><ManagedObjectNotFoundFault xsi:type="ManagedObjectNotFound"/></detail></soapenv:Fault>'); }
        if (stats.advDenied) { res.statusCode = 500; return ok('<soapenv:Fault><faultstring>Permission to perform this operation was denied.</faultstring><detail><NoPermissionFault xsi:type="NoPermission"/></detail></soapenv:Fault>'); }
        const val = body.includes('Syslog.global.logHost') ? '<value xsi:type="xsd:string"></value>' : body.includes('AccountLockFailures') ? '<value xsi:type="xsd:long">0</value>'
          : body.includes('ESXiShellInteractiveTimeOut') ? '<value xsi:type="xsd:long">600</value>' : body.includes('ESXiShellTimeOut') ? '<value xsi:type="xsd:long">0</value>' : null;
        if (!val) { res.statusCode = 500; return ok('<soapenv:Fault><faultstring>A specified parameter was not correct.</faultstring><detail><InvalidNameFault xsi:type="InvalidName"><name>x</name></InvalidNameFault></detail></soapenv:Fault>'); }
        return ok(`<QueryOptionsResponse xmlns="urn:vim25"><returnval><key>k</key>${val}</returnval></QueryOptionsResponse>`);
      }
      if (body.includes('RetrievePropertiesEx') && body.includes('<pathSet>config.network.pnic</pathSet>')) {
        stats.hostNetReads = (stats.hostNetReads || 0) + 1;
        // linkSpeed 가 없는 vmnic1 = 끊김. spec·validLinkSpecification 의 speedMb 는 링크 속도가 아니다.
        const pn = (d, sp) => `<PhysicalNic xsi:type="PhysicalNic"><key>key-vim.host.PhysicalNic-${d}</key><device>${d}</device><driver>ixgben</driver>`
          + `${sp ? `<linkSpeed><speedMb>${sp}</speedMb><duplex>true</duplex></linkSpeed>` : ''}<validLinkSpecification><speedMb>1000</speedMb><duplex>true</duplex></validLinkSpecification>`
          + '<spec><linkSpeed><speedMb>100</speedMb><duplex>false</duplex></linkSpeed></spec><mac>00:50:56:00:00:01</mac></PhysicalNic>';
        return ok('<RetrievePropertiesExResponse><returnval><objects><obj type="HostSystem">host-1</obj>'
          + `<propSet><name>config.network.pnic</name><val xsi:type="ArrayOfPhysicalNic">${pn('vmnic0', 25000)}${pn('vmnic1', 0)}</val></propSet>`
          + '<propSet><name>config.network.vswitch</name><val xsi:type="ArrayOfHostVirtualSwitch"><HostVirtualSwitch><name>vSwitch0</name><pnic>key-vim.host.PhysicalNic-vmnic0</pnic><pnic>key-vim.host.PhysicalNic-vmnic1</pnic></HostVirtualSwitch></val></propSet>'
          + '</objects></returnval></RetrievePropertiesExResponse>');
      }
      if (body.includes('RetrievePropertiesEx') && body.includes('<pathSet>config.storageDevice.multipathInfo</pathSet>')) {
        stats.hostStorReads = (stats.hostStorReads || 0) + 1;
        // FC LUN 0 — vmhba2 경로 살아 있음, vmhba3 경로 끊김(이중화 끊김). 경로 안 <lun> 은 LogicalUnit 키.
        const pa = (n, st) => `<path><key>key-vim.host.MultipathInfo.Path-${n}</key><name>${n}</name><pathState>${st}</pathState><state>${st}</state><lun>key-vim.host.MultipathInfo.LogicalUnit-0200</lun>`
          + '<transport xsi:type="HostFibreChannelTargetTransport"><portWorldWideName>1</portWorldWideName><nodeWorldWideName>2</nodeWorldWideName></transport></path>';
        return ok('<RetrievePropertiesExResponse><returnval><objects><obj type="HostSystem">host-1</obj>'
          + `<propSet><name>config.storageDevice.multipathInfo</name><val xsi:type="HostMultipathInfo"><lun><key>key-vim.host.MultipathInfo.LogicalUnit-0200</key><id>0200</id><lun>key-vim.host.ScsiDisk-0200</lun>${pa('vmhba2:C0:T0:L0', 'active')}${pa('vmhba3:C0:T0:L0', 'dead')}</lun></val></propSet>`
          + '</objects></returnval></RetrievePropertiesExResponse>');
      }
      if (body.includes('RetrievePropertiesEx') && body.includes('<pathSet>runtime.healthSystemRuntime.hardwareStatusInfo</pathSet>')) {
        stats.hostHwReads = (stats.hostHwReads || 0) + 1;
        // 센서 둘(정상 팬·빨강 전원) + 메모리 요소 노랑
        const se = (n, k, ty, rd, mo, u) => `<HostNumericSensorInfo><name>${n}</name><healthState><label>${k}</label><summary>s</summary><key>${k}</key></healthState><currentReading>${rd}</currentReading><unitModifier>${mo}</unitModifier><baseUnits>${u}</baseUnits><rateUnits>none</rateUnits><sensorType>${ty}</sensorType></HostNumericSensorInfo>`;
        return ok('<RetrievePropertiesExResponse><returnval><objects><obj type="HostSystem">host-1</obj>'
          + `<propSet><name>runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo</name><val xsi:type="ArrayOfHostNumericSensorInfo">${se('Fan 1', 'green', 'fan', 840000, -2, 'RPM')}${se('PS2 AC lost', 'red', 'power', 0, 0, 'unspecified')}</val></propSet>`
          + '<propSet><name>runtime.healthSystemRuntime.hardwareStatusInfo</name><val xsi:type="HostHardwareStatusInfo"><memoryStatusInfo xsi:type="HostHardwareElementInfo"><name>DIMM_A2</name><status><label>Yellow</label><summary>s</summary><key>Yellow</key></status></memoryStatusInfo></val></propSet>'
          + '</objects></returnval></RetrievePropertiesExResponse>');
      }
      // 분산 포트그룹(0.23.0) — VLAN 120(무차별 모드 허용, macManagementPolicy) · 트렁크 · 업링크(빠짐) + 분산 스위치 이름
      if (body.includes('RetrievePropertiesEx') && body.includes('<pathSet>config.defaultPortConfig</pathSet>')) {
        stats.dvpgReads = (stats.dvpgReads || 0) + 1;
        return ok(`<RetrievePropertiesExResponse><returnval>${DVPG_XML}</returnval></RetrievePropertiesExResponse>`);
      }
      if (body.includes('RetrievePropertiesEx') && body.includes('<type>ClusterComputeResource</type>')) {
        stats.clusterReads = (stats.clusterReads || 0) + 1;
        return ok(`<RetrievePropertiesExResponse><returnval>${obj('ClusterComputeResource', 'domain-c1', { name: 'kr-prod', 'configuration.dasConfig.enabled': 'true', 'configuration.drsConfig.enabled': 'true' })}</returnval></RetrievePropertiesExResponse>`);
      }
      if (body.includes('CreateContainerView')) return ok('<CreateContainerViewResponse><returnval type="ContainerView">session[1]view</returnval></CreateContainerViewResponse>');
      if (body.includes('ContinueRetrievePropertiesEx')) return ok(`<ContinueRetrievePropertiesExResponse><returnval>${PAGE2}</returnval></ContinueRetrievePropertiesExResponse>`);
      if (body.includes('RetrievePropertiesEx')) return ok(`<RetrievePropertiesExResponse><returnval><token>t1</token>${PAGE1}</returnval></RetrievePropertiesExResponse>`);
      if (body.includes('DestroyView')) { stats.destroyed += 1; return ok('<DestroyViewResponse/>'); }
      if (body.includes('<Logout ')) { stats.logouts += 1; return ok('<LogoutResponse/>'); }
      res.statusCode = 500; return ok('<soapenv:Fault><faultstring>unknown</faultstring></soapenv:Fault>');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

let vc; let t; let s;
before(async () => { vc = await fakeVcenter(); t = await startServer(); s = await seed(t); });
after(async () => { vc.srv.close(); await t.close(); });

test('응답 파싱과 집계 — 끊긴 호스트 quickStats 는 쓰지 않고, 빈 값은 0 이 아니라 결측', () => {
  const sum = summarize(parseObjects(`<x>${PAGE1}${PAGE2}</x>`));
  assert.equal(sum.hostCount, 2);
  assert.equal(sum.disconnected, 1);
  assert.equal(sum.cpu, 25);      // 5000 / (2000×10) — 끊긴 호스트 제외
  assert.equal(sum.memory, 50);   // 51200MB / 102400MB
  assert.equal(sum.disk, 75);     // ds-2 는 freeSpace 결측이라 제외
  assert.deepEqual([sum.vms, sum.vmsOn], [2, 1]); // 템플릿 제외
  assert.equal(sum.hosts.find((h) => h.name === 'kr-esx-02').cpu, null);
  // 유지보수 모드 — 읽은 'false' 는 거짓, 못 읽었으면 null(중앙 기록을 건드리지 않게)
  assert.deepEqual(sum.hosts.map((h) => h.maintenance), [false, null]);
});

test('수집 — 로그인·페이지 이어 받기·뷰 정리·로그아웃', async () => {
  const r = await collectVcenter({ url: vc.url, username: 'svc', password: 'Good&Pass' });
  assert.equal(r.version, '8.0.2');
  assert.equal(r.hostCount, 2);
  assert.equal(r.vms, 2);
  assert.equal(vc.stats.destroyed, 8); // 기본 뷰 + 클러스터 뷰 + 호스트 구성 뷰 + 호스트 NIC 뷰 + 호스트 스토리지 경로 뷰 + 호스트 센서 뷰 + 분산 포트그룹 뷰 + 경보 뷰
  // 분산 포트그룹(0.23.0) — 업링크 포트그룹은 빠지고, 스위치 참조는 이름으로, 보안 정책은 macManagementPolicy
  assert.deepEqual(r.dvPortgroups.list, [
    { name: 'dvpg-app-v120', dvs: 'DSwitch-Prod', vlan: { type: 'vlan', id: 120 }, sec: { promiscuous: true, macChanges: false, forged: false } },
    { name: 'dvpg-trunk', dvs: 'DSwitch-Prod', vlan: { type: 'trunk', ranges: [[100, 199], [300, 300]] }, sec: { promiscuous: false, macChanges: false, forged: false } },
  ]);
  assert.deepEqual([typeof r.dvPortgroups.readAt, r.dvpgError], ['number', null]);
  // 하드웨어 센서(0.21.0) — 연결된 host-1 만
  assert.deepEqual([r.hosts[0].sensors.total, r.hosts[0].sensors.green, r.hosts[0].sensors.red, r.hosts[0].sensors.problems.map((x) => x.name), r.hosts[0].sensors.parts, r.hosts[1].sensors, r.hostSensorsError],
    [2, 1, 1, ['PS2 AC lost'], [{ part: 'memory', name: 'DIMM_A2', state: 'yellow' }], undefined, null]);
  // 스토리지 경로(0.20.0) — 연결된 host-1 만, LUN 하나가 경로 하나를 잃음
  assert.deepEqual([r.hosts[0].paths.luns, r.hosts[0].paths.shared, r.hosts[0].paths.degradedLuns, r.hosts[0].paths.problems.map((x) => x.downPaths), typeof r.hosts[0].paths.readAt, r.hosts[1].paths, r.hostPathsError],
    [1, 1, 1, [['vmhba3:C0:T0:L0']], 'number', undefined, null]);
  // 물리 NIC(0.16.0) — 연결된 host-1 만, 링크 속도는 linkSpeed 것만(spec·validLinkSpecification 무시)
  assert.deepEqual(r.hosts[0].nics.nics.map((n) => [n.device, n.up, n.speedMb]), [['vmnic0', true, 25000], ['vmnic1', false, null]]);
  assert.deepEqual(r.hosts[0].nics.switches, [{ name: 'vSwitch0', kind: 'vss', uplinks: ['vmnic0', 'vmnic1'] }]);
  assert.deepEqual([typeof r.hosts[0].nics.readAt, r.hosts[1].nics, r.hostNetError], ['number', undefined, null]);
  // 호스트 보안 구성(0.13.0) — 연결된 host-1 만, 보고 inventory 에 얹힘
  assert.deepEqual([r.hosts[0].inventory.sshRunning, r.hosts[0].inventory.ntpServers, r.hosts[1].inventory.sshRunning, r.hostConfigError], [true, ['10.0.0.1'], undefined, null]);
  // 고급 설정(0.22.0) — host-1 만, 이름 다섯 번 질의, 없는 이름(MOB)은 빠짐
  assert.deepEqual([r.hosts[0].inventory.syslogHost, r.hosts[0].inventory.lockFailures, r.hosts[0].inventory.shellIdleTimeout, r.hosts[0].inventory.shellTimeout, 'mobEnabled' in r.hosts[0].inventory, r.hostAdvError, vc.stats.advReads],
    ['', 0, 600, 0, false, null, 5]);
  assert.deepEqual(r.alarmList.map((a) => [a.key, a.entity, a.alarm, a.status]), [['alarm-5.host-1', 'kr-esx-01', 'Host hardware sensor status', 'red'], ['alarm-9.domain-c1', 'kr-prod', 'vSphere HA failover in progress', 'yellow']]);
  assert.equal(r.alarmError, null);
  assert.deepEqual([r.clusterList.length, r.clusterList[0].name, r.clusterList[0].ha, r.clusterList[0].hosts.length, r.clusterError], [1, 'kr-prod', true, 2, null]);
  assert.equal(vc.stats.logouts, 1);
  assert.deepEqual([r.perf.cpuReadyPct, r.perf.diskLatencyMs], [2, 12]); // 연결된 host-1 만 질의
  assert.equal(r.hosts.find((h) => h.name === 'kr-esx-02').perf, null);
  assert.equal(r.perfError, null);
  const again = await collectVcenter({ url: vc.url, username: 'svc', password: 'Good&Pass' });
  assert.equal(again.dvPortgroups, null);
  assert.equal(vc.stats.counterReads, 1); // 카운터 목록은 vCenter 별로 한 번만 읽는다
  assert.equal(vc.stats.clusterReads, 1); // 클러스터 설정도 30분 안에는 다시 읽지 않는다(호스트 소속이 그대로면)
  assert.equal(vc.stats.hostCfgReads, 1); // 호스트 보안 구성도 30분 캐시
  assert.equal(vc.stats.advReads, 5); // 고급 설정도 호스트마다 30분 — 두 번째 수집은 다시 묻지 않는다
  assert.equal(vc.stats.hostNetReads, 1); // 호스트 NIC 도 10분 캐시
  assert.equal(vc.stats.dvpgReads, 1); // 분산 포트그룹은 30분 캐시 — 읽은 회차에만 싣는다
  assert.deepEqual([vc.stats.alarmReads, vc.stats.alarmNameReads], [2, 1]); // 경보 상태는 매번, 이름은 1시간 캐시
  // 권한 없음(NoPermission) — 이번 수집은 오류만 적고 구성은 그대로, 그 vCenter 는 6시간 다시 묻지 않는다
  _resetAdvCache(); vc.stats.advDenied = true;
  const r2 = await collectVcenter({ url: vc.url, username: 'svc', password: 'Good&Pass' });
  assert.deepEqual([r2.hosts[0].inventory.sshRunning, r2.hosts[0].inventory.syslogHost, /Permission/.test(r2.hostAdvError || ''), vc.stats.advReads], [true, undefined, true, 6]);
  const r3 = await collectVcenter({ url: vc.url, username: 'svc', password: 'Good&Pass' });
  assert.deepEqual([r3.hostAdvError, vc.stats.advReads], [null, 6]);
  vc.stats.advDenied = false;
});

test('시한을 넘기면 요청을 끊고 실패로 보고한다', async () => {
  const slow = await fakeVcenter({ hang: true });
  const t0 = Date.now();
  await assert.rejects(collectVcenter({ url: slow.url, username: 'svc', password: 'Good&Pass' }, { deadlineMs: 300 }), /시한/);
  assert.ok(Date.now() - t0 < 2000);
  slow.srv.closeAllConnections(); slow.srv.close();
});

test('엣지 실행 — vCenter·ESXi 호스트 장비에 반영, 인증 실패는 다시 시도하지 않는다', async () => {
  const { kr, tok, krDc1 } = s;
  for (const [type, name] of [['vcenter', 'kr-vc-01'], ['vcenter', 'kr-vc-bad'], ['esxi_host', 'kr-esx-01'], ['esxi_host', 'kr-esx-02']]) {
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
  }
  const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-'));
  const file = path.join(dir, 'vcenters.json');
  fs.writeFileSync(file, JSON.stringify([
    { device: 'kr-vc-01', url: vc.url, username: 'svc', passwordEnv: 'TEST_VC_PW' },
    { device: 'kr-vc-bad', url: vc.url, username: 'svc', password: 'wrong' },
  ]));
  process.env.TEST_VC_PW = 'Good&Pass';
  const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, VCENTERS_FILE: file, PROBE_TIMEOUT_MS: '300' };
  const log = console.log; console.log = () => {};
  _resetDvpgCache();
  try {
    const before = vc.stats.logins;
    await runOnce(env);
    await runOnce(env);
    // kr-vc-01 은 두 번, kr-vc-bad 는 첫 회차에 한 번만 로그인 시도
    assert.equal(vc.stats.logins - before, 3);
  } finally { console.log = log; }
  const list = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices`)).body;
  const by = Object.fromEntries(list.map((d) => [d.name, d]));
  assert.equal(by['kr-vc-01'].live.state, 'up');
  assert.equal(by['kr-vc-01'].live.cpu, 25);
  assert.match(by['kr-vc-01'].live.detail, /호스트 2대\(연결 끊김 1\)/);
  assert.equal(by['kr-esx-01'].live.state, 'up');
  assert.equal(by['kr-esx-01'].live.memory, 50);
  assert.equal(by['kr-esx-02'].live.state, 'down');
  assert.equal(by['kr-esx-01'].live.perf.diskLatencyMs, 12);
  assert.equal(by['kr-vc-01'].live.perf.cpuReadyPct, 2);
  const m = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${by['kr-esx-01'].id}/metrics?range=1h`)).body;
  assert.equal(m.summary.latency.max, 12); // 추이에도 쌓인다
  assert.equal(by['kr-vc-bad'].live.state, 'unknown');
  // 분산 포트그룹 — vCenter 장비 한 줄로 중앙에 쌓임(엣지 0.23.0)
  const dv = t.db.prepare('SELECT data FROM vcenter_dvpg WHERE device_id = ?').get(by['kr-vc-01'].id);
  assert.deepEqual(JSON.parse(dv.data).map((p) => [p.name, p.vlan.type]), [['dvpg-app-v120', 'vlan'], ['dvpg-trunk', 'trunk']]);
  assert.match(by['kr-vc-bad'].live.detail, /인증 실패/);
  // 유지보수 모드 — 엣지가 읽은 '거짓' 은 기록을 지우고, 못 읽은 호스트(kr-esx-02)는 건드리지 않는다
  const ins = t.db.prepare('INSERT INTO host_maintenance (device_id, corp_id, since, seen_at) VALUES (?, ?, 1, 1)');
  ins.run(by['kr-esx-01'].id, kr.id); ins.run(by['kr-esx-02'].id, kr.id);
  console.log = () => {};
  try { await runOnce(env); } finally { console.log = log; }
  assert.deepEqual(t.db.prepare('SELECT device_id FROM host_maintenance').all().map((r) => r.device_id), [by['kr-esx-02'].id]);
});

// ── 성능 카운터 ──
import { parsePerfCounters, parsePerfCsv, perfOf, aggregatePerf, PERF_COUNTERS } from '../../edge/vcenter.js';
import { sanitizePerf } from '../src/edge/agentApi.js';

const COUNTERS_XML = '<RetrievePropertiesExResponse><returnval><objects><obj type="PerformanceManager">PerfMgr</obj><propSet><name>perfCounter</name><val xsi:type="ArrayOfPerfCounterInfo">'
  + Object.values(PERF_COUNTERS).map((n, i) => { const [g, k, r] = n.split('.'); return `<PerfCounterInfo><key>${100 + i}</key><nameInfo><label>L</label><summary>S</summary><key>${k}</key></nameInfo><groupInfo><label>G</label><summary>S</summary><key>${g}</key></groupInfo><unitInfo><label>U</label><summary>S</summary><key>u</key></unitInfo><rollupType>${r}</rollupType><statsType>rate</statsType><level>1</level></PerfCounterInfo>`; }).join('')
  + '</val></propSet></objects></returnval></RetrievePropertiesExResponse>';

test('성능 카운터 — 이름으로 id 찾기, CSV 최신값, -1 은 결측, 인스턴스 값은 버림', () => {
  const ids = parsePerfCounters(COUNTERS_XML);
  assert.equal(ids['cpu.ready.summation'], 100);
  assert.equal(ids['disk.maxTotalLatency.latest'], 106);
  const xml = '<QueryPerfResponse><returnval xsi:type="PerfEntityMetricCSV"><entity type="HostSystem">host-1</entity><sampleInfoCSV>20,2026-12-18T00:00:00Z</sampleInfoCSV>'
    + '<value><id><counterId>100</counterId><instance></instance></id><value>4000</value></value>'
    + '<value><id><counterId>103</counterId><instance></instance></id><value>12500</value></value>'
    + '<value><id><counterId>106</counterId><instance></instance></id><value>-1</value></value>'
    + '<value><id><counterId>103</counterId><instance>vmnic0</instance></id><value>99999</value></value>'
    + '</returnval></QueryPerfResponse>';
  const raw = parsePerfCsv(xml);
  assert.deepEqual(raw['host-1'], { 100: 4000, 103: 12500, 106: null });
  const map = Object.fromEntries(Object.keys(PERF_COUNTERS).map((k, i) => [k, 100 + i]));
  const p = perfOf(raw['host-1'], map, 10);
  assert.equal(p.cpuReadyPct, 2);     // 4000ms / (20s × 10코어)
  assert.equal(p.netMbps, 100);       // 12500KBps × 8 / 1000
  assert.equal(p.diskLatencyMs, null); // -1 → 결측
  assert.equal(p.memSwapInKBps, null); // 안 온 카운터 → 결측(0 아님)
  const agg = aggregatePerf([{ ...p, diskLatencyMs: 5 }, { ...p, diskLatencyMs: 40, netMbps: null }]);
  assert.deepEqual([agg.diskLatencyMs, agg.netMbps, agg.cpuReadyPct], [40, 100, 2]);
  assert.equal(sanitizePerf({ cpuReadyPct: '3.5', diskLatencyMs: -4, evil: 1 }).cpuReadyPct, 3.5);
  assert.equal(sanitizePerf({ diskLatencyMs: -4 }), null);
  assert.equal('evil' in sanitizePerf({ cpuReadyPct: 1, evil: 1 }), false);
});
