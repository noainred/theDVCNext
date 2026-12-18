import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { sanitizeInventory, trackedFrom, diffConfig } from '../src/inventory/inventory.js';
import { versionSpread } from '../src/inventory/routes.js';
import { summarize } from '../../edge/vcenter.js';

test('sanitizeInventory — 아는 문자열만, 모두 비면 null', () => {
  assert.deepEqual(sanitizeInventory({ esxiVersion: ' 8.0.2 ', esxiBuild: 22380479, x: 'y' }),
    { vcVersion: null, vcBuild: null, esxiVersion: '8.0.2', esxiBuild: null, hwVendor: null, hwModel: null, storageVersion: null, netVersion: null,
      sshRunning: null, sshPolicy: null, shellRunning: null, shellPolicy: null, ntpServers: null, ntpdRunning: null, lockdown: null, rebootRequired: null, bootTime: null,
      syslogHost: null, mobEnabled: null, lockFailures: null, shellIdleTimeout: null, shellTimeout: null });
  assert.equal(sanitizeInventory({ esxiVersion: '' }), null);
  assert.equal(sanitizeInventory('x'), null);
});

test('diffConfig — 처음 값은 기준, 모르는 값(null)은 변경 아님, 다른 값만 변경', () => {
  let r = diffConfig(undefined, { bios: '2.1', bmcFirmware: null });
  assert.deepEqual(r, { next: { bios: '2.1' }, changes: [] });
  r = diffConfig(r.next, { bios: null, bmcFirmware: '7.0' });
  assert.deepEqual(r.changes, []); assert.deepEqual(r.next, { bios: '2.1', bmcFirmware: '7.0' });
  r = diffConfig(r.next, { bios: '2.2', bmcFirmware: '7.0' });
  assert.deepEqual(r.changes, [{ field: 'bios', old: '2.1', new: '2.2' }]);
});

test('trackedFrom — 하드웨어·인벤토리·인증서에서 모으고, 하드웨어 모델이 우선', () => {
  const t = trackedFrom({ inventory: { esxiVersion: '8.0.2', hwModel: 'R750', hwVendor: 'Dell Inc.' }, hardware: { bios: '1.9', model: 'PowerEdge R750', cpuCount: 2 }, tls: { fingerprint: 'AA:BB', error: null } });
  assert.equal(t.model, 'PowerEdge R750'); assert.equal(t.vendor, 'Dell Inc.'); assert.equal(t.cpuCount, '2'); assert.equal(t.certFingerprint, 'AA:BB');
  assert.equal(trackedFrom({ tls: { error: 'x' } }).certFingerprint, null);
});

test('vCenter summarize — 호스트 버전·모델을 inventory 로', () => {
  const s = summarize([{ type: 'HostSystem', ref: 'host-1', props: { name: 'esx1', 'runtime.connectionState': 'connected', 'summary.config.product.version': '8.0.2', 'summary.config.product.build': '22380479', 'summary.hardware.model': 'R750' } }]);
  assert.deepEqual(s.hosts[0].inventory, { esxiVersion: '8.0.2', esxiBuild: '22380479', hwVendor: null, hwModel: 'R750', rebootRequired: null, bootTime: null });
});

test('versionSpread — 같은 모델 안 BIOS 가 여럿이면 drift, ESXi 는 장비 종류 단위', () => {
  const rows = [
    { deviceId: 1, name: 'a', type: 'esxi_host', data: { model: 'R750', bios: '1.9', esxiVersion: '8.0.2' } },
    { deviceId: 2, name: 'b', type: 'esxi_host', data: { model: 'R750', bios: '1.9', esxiVersion: '8.0.2' } },
    { deviceId: 3, name: 'c', type: 'esxi_host', data: { model: 'R750', bios: '1.7', esxiVersion: '7.0.3' } },
    { deviceId: 4, name: 'd', type: 'esxi_host', data: { model: 'DL380', bios: 'U46' } },
  ];
  const s = versionSpread(rows);
  const bios750 = s.find((g) => g.field === 'bios' && g.scope === 'R750');
  assert.equal(bios750.drift, true); assert.deepEqual(bios750.values.map((v) => [v.value, v.count]), [['1.9', 2], ['1.7', 1]]);
  assert.equal(s.find((g) => g.field === 'bios' && g.scope === 'DL380').drift, false);
  assert.equal(s.find((g) => g.field === 'esxiVersion').scope, 'esxi_host');
  assert.ok(s.findIndex((g) => !g.drift) > s.findIndex((g) => g.drift));
});

test('엣지 보고 → 구성 기준·변경 이력·늦은 보고 무시·장비 상세·범위', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'esxi_host', name: 'kr-esx-01' })).body;
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const send = (collectedAt, extra) => fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt, devices: [{ name: 'kr-esx-01', state: 'up', ...extra }] }),
    }).then((r) => r.json());
    const t0 = Date.now() - 3 * 3600000;
    assert.equal((await send(t0, { inventory: { esxiVersion: '8.0.1', esxiBuild: '21495797' }, hardware: { health: 'ok', bios: '1.9' } })).configChanges, 0);
    assert.equal((await send(t0 + 300000, { inventory: { esxiVersion: '8.0.1', esxiBuild: '21495797' } })).configChanges, 0); // 하드웨어 없음 = 모름
    assert.equal((await send(t0 + 600000, { inventory: { esxiVersion: '8.0.2', esxiBuild: '22380479' }, hardware: { health: 'ok', bios: '2.0' } })).configChanges, 3);
    assert.equal((await send(t0 + 100000, { inventory: { esxiVersion: '8.0.1' } })).configChanges, 0); // 늦게 온 옛 보고
    const ch = await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/changes`);
    assert.deepEqual(ch.body.items.map((c) => [c.field, c.old, c.new]).sort(), [['bios', '1.9', '2.0'], ['esxiBuild', '21495797', '22380479'], ['esxiVersion', '8.0.1', '8.0.2']]);
    assert.equal(ch.body.items[0].fieldLabel.length > 0, true);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/changes`)).status, 404);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/versions`)).status, 404);
    const ask = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: '구성 변경 이력' })).body;
    assert.equal(ask.topic, 'changes'); assert.equal(ask.total, 3);
    const d = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}`)).body;
    assert.equal(d.config.values.esxiVersion, '8.0.2');
    assert.equal(d.configChanges.length, 3);
    const v = (await t.call(s.tok.cview, 'GET', `/api/corps/${s.kr.id}/versions`)).body;
    assert.ok(v.some((g) => g.field === 'esxiVersion' && g.values[0].value === '8.0.2'));
  } finally { await t.close(); }
});
