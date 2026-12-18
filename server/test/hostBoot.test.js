// ESXi 재부팅 — 엣지(연결된 호스트만) · 정제(미래·2000년 전 부팅 시각은 모름) · 판정(재부팅 필요 = 주의, 24시간 안 재부팅 = 참고) · 화면 응답 · 재부팅 기록.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { summarize } from '../../edge/vcenter.js';
import { sanitizeInventory } from '../src/inventory/inventory.js';
import { bootOf, bootChecks } from '../src/compute/hostBoot.js';

const HOUR = 3600000;
const DAY = 86400000;

test('엣지 — 재부팅 필요·부팅 시각은 연결된 호스트만', () => {
  const host = (ref, conn) => ({ type: 'HostSystem', ref, props: { name: ref, 'runtime.connectionState': conn, 'summary.rebootRequired': 'true', 'runtime.bootTime': '2026-11-02T03:15:22.123Z' } });
  const s = summarize([host('h1', 'connected'), host('h2', 'notResponding')]);
  assert.deepEqual([s.hosts[0].inventory.rebootRequired, s.hosts[0].inventory.bootTime], [true, '2026-11-02T03:15:22.123Z']);
  assert.deepEqual([s.hosts[1].inventory.rebootRequired, s.hosts[1].inventory.bootTime], [null, null]);
});

test('정제·판정', () => {
  const at = Date.parse('2026-12-18T00:00:00Z');
  const i = sanitizeInventory({ rebootRequired: true, bootTime: '2026-11-02T03:15:22.123Z' }, at);
  assert.deepEqual([i.rebootRequired, i.bootTime], ['필요', '2026-11-02T03:15Z']); // 분 단위 — 초 흔들림을 변경으로 세지 않게
  assert.equal(sanitizeInventory({ bootTime: '2026-12-18T01:00:00Z', esxiBuild: '1' }, at).bootTime, null); // 미래
  assert.equal(sanitizeInventory({ bootTime: '1999-12-31T00:00:00Z', esxiBuild: '1' }, at).bootTime, null);
  assert.equal(sanitizeInventory({ rebootRequired: 'yes', esxiBuild: '1' }, at).rebootRequired, null);
  assert.equal(sanitizeInventory({ rebootRequired: false }, at).rebootRequired, '없음');
  let b = bootOf({ rebootRequired: '필요', bootTime: '2026-11-02T03:15Z' }, at);
  assert.deepEqual([b.known, b.rebootRequired, b.uptimeDays, b.recent], [true, true, 45, false]);
  b = bootOf({ bootTime: new Date(at - 3 * HOUR).toISOString() }, at);
  assert.deepEqual([b.rebootRequired, b.recent], [null, true]);
  assert.equal(bootOf({}, at).known, false);
  const ks = bootChecks({ key: 'c1', name: 'prod' }, [
    { name: 'a', deviceId: 1, boot: bootOf({ rebootRequired: '필요', bootTime: '2026-11-02T03:15Z' }, at) },
    { name: 'b', deviceId: 2, boot: bootOf({ rebootRequired: '없음', bootTime: new Date(at - 3 * HOUR).toISOString() }, at) },
    { name: 'c', deviceId: 3, boot: null },
  ], at);
  assert.deepEqual(ks.map((k) => [k.level, k.host, k.text]), [
    ['warn', 'a', 'prod: 재부팅이 필요한 호스트 1대(a) — 설치한 패치·구성이 재부팅 뒤에 적용됩니다.'],
    ['info', 'b', 'prod: 24시간 안에 재부팅한 호스트 1대(b) 3시간 전 — 계획한 재부팅인지 확인하세요.'],
  ]);
});

test('가상화 화면·물리 서버 — 재부팅 필요 볼 것, 부팅 시각이 바뀌면 재부팅 기록', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const mk = async (type, name) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name })).body.id;
    const vc = await mk('vcenter', 'kr-vc-01');
    const a = await mk('esxi_host', 'esx-a'); await mk('esxi_host', 'esx-b');
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 32, cpuTotal: 100000, cpuUsed: 10000, memTotalMb: 524288, memUsedMb: 102400 });
    const report = (inv, at) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: at, devices: [
        { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'c1', name: 'prod', ha: true, drs: true, hosts: ['esx-a', 'esx-b'].map(host) }] },
        ...['esx-a', 'esx-b'].map((n, i) => ({ name: n, state: 'up', inventory: { esxiBuild: '24022510', ...inv[i] } })),
      ] }) }).then((r) => r.status);
    const now = Date.now();
    const old = new Date(now - 40 * DAY).toISOString();
    assert.equal(await report([{ rebootRequired: true, bootTime: old }, { rebootRequired: false, bootTime: old }], now), 200);
    let v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    let c = v.clusters.find((x) => x.name === 'prod');
    assert.deepEqual(c.hosts.map((h) => [h.name, h.boot.rebootRequired, h.boot.uptimeDays, h.boot.recent]), [['esx-a', true, 40, false], ['esx-b', false, 40, false]]);
    assert.deepEqual(v.checks.filter((k) => k.kind === 'reboot').map((k) => [k.level, k.host]), [['warn', 'esx-a']]);
    assert.ok((await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'reboot' && k.deviceId === a));
    let d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${a}`)).body;
    assert.deepEqual([d.host.boot.rebootRequired, d.host.boot.uptimeDays], [true, 40]);
    assert.ok(d.checks.some((k) => k.level === 'warn' && /^재부팅이 필요합니다/.test(k.text)));
    // esx-a 재부팅 → 재부팅 필요 풀림, 24시간 안 재부팅(참고), 구성 변경 기록에 부팅 시각
    const boot = new Date(now - 2 * HOUR).toISOString();
    assert.equal(await report([{ rebootRequired: false, bootTime: boot }, { rebootRequired: false, bootTime: old }], now + 1000), 200);
    v = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vc}`)).body;
    assert.deepEqual(v.checks.filter((k) => k.kind === 'reboot').map((k) => [k.level, k.host]), [['info', 'esx-a']]);
    assert.ok(!(await t.call(tok.krview, 'GET', '/api/compute/checks')).body.items.some((k) => k.kind === 'reboot')); // 참고는 전체 볼 것에 안 나옴
    const ch = t.db.prepare("SELECT field, old_value, new_value FROM config_changes WHERE device_id = ? AND field IN ('bootTime', 'rebootRequired') ORDER BY field").all(a);
    assert.deepEqual(ch.map((r) => [r.field, r.old_value, r.new_value]), [['bootTime', `${old.slice(0, 16)}Z`, `${boot.slice(0, 16)}Z`], ['rebootRequired', '필요', '없음']]);
    d = (await t.call(tok.krview, 'GET', `/api/compute/servers/${a}`)).body;
    assert.ok(d.checks.some((k) => k.level === 'info' && /^24시간 안에 재부팅했습니다/.test(k.text)));
  } finally { await t.close(); }
});
