// 엣지 vCenter 수집기 — 가짜 vCenter(SOAP)로 로그인·페이지·집계·인증 실패 중단·시한을 확인한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize, collectVcenter } from '../../edge/vcenter.js';
import { runOnce } from '../../edge/agent.js';

const obj = (type, ref, props) => `<objects><obj type="${type}">${ref}</obj>${Object.entries(props)
  .map(([k, v]) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`).join('')}</objects>`;
const GB = 1024 ** 3;
const PAGE1 = [
  obj('HostSystem', 'host-1', { name: 'kr-esx-01', 'runtime.connectionState': 'connected', 'runtime.inMaintenanceMode': 'false', 'summary.hardware.cpuMhz': 2000, 'summary.hardware.numCpuCores': 10, 'summary.hardware.memorySize': 100 * GB, 'summary.quickStats.overallCpuUsage': 5000, 'summary.quickStats.overallMemoryUsage': 51200 }),
  obj('HostSystem', 'host-2', { name: 'kr-esx-02', 'runtime.connectionState': 'notResponding', 'summary.hardware.cpuMhz': 2000, 'summary.hardware.numCpuCores': 10, 'summary.hardware.memorySize': 100 * GB, 'summary.quickStats.overallCpuUsage': 0, 'summary.quickStats.overallMemoryUsage': '' }),
].join('');
const PAGE2 = [
  obj('VirtualMachine', 'vm-1', { 'runtime.powerState': 'poweredOn', 'summary.config.template': 'false' }),
  obj('VirtualMachine', 'vm-2', { 'runtime.powerState': 'poweredOff', 'summary.config.template': 'false' }),
  obj('VirtualMachine', 'vm-t', { 'runtime.powerState': 'poweredOff', 'summary.config.template': 'true' }),
  obj('Datastore', 'ds-1', { 'summary.capacity': 1000, 'summary.freeSpace': 250, 'summary.accessible': 'true' }),
  obj('Datastore', 'ds-2', { 'summary.capacity': 1000, 'summary.freeSpace': '', 'summary.accessible': 'true' }),
].join('');

function fakeVcenter({ hang = false } = {}) {
  const stats = { logins: 0, logouts: 0, destroyed: 0 };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (hang && body.includes('RetrievePropertiesEx')) return; // 응답하지 않는다
      const ok = (inner) => { res.setHeader('content-type', 'text/xml'); res.end(`<soapenv:Envelope><soapenv:Body>${inner}</soapenv:Body></soapenv:Envelope>`); };
      if (body.includes('RetrieveServiceContent')) {
        return ok('<RetrieveServiceContentResponse><returnval><rootFolder type="Folder">group-d1</rootFolder><propertyCollector type="PropertyCollector">propertyCollector</propertyCollector><viewManager type="ViewManager">ViewManager</viewManager><sessionManager type="SessionManager">SessionManager</sessionManager><about><version>8.0.2</version></about></returnval></RetrieveServiceContentResponse>');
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
});

test('수집 — 로그인·페이지 이어 받기·뷰 정리·로그아웃', async () => {
  const r = await collectVcenter({ url: vc.url, username: 'svc', password: 'Good&Pass' });
  assert.equal(r.version, '8.0.2');
  assert.equal(r.hostCount, 2);
  assert.equal(r.vms, 2);
  assert.equal(vc.stats.destroyed, 1);
  assert.equal(vc.stats.logouts, 1);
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
  assert.equal(by['kr-vc-bad'].live.state, 'unknown');
  assert.match(by['kr-vc-bad'].live.detail, /인증 실패/);
});
