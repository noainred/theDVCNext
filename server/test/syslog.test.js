// syslog — 엣지 해석(3164·5424)·패턴 가림·장비 찾기 · 중앙 정제·저장 · 심각 로그 이벤트 열고 닫기 · 조회 범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseSyslog, maskPattern, createSyslogCollector } from '../../edge/syslog.js';
import { sanitizeLogs } from '../src/logs/logs.js';

test('엣지 syslog 해석과 요약', () => {
  assert.deepEqual(parseSyslog('<187>Dec 18 07:00:01 kr-sw1 Ebra: %LINEPROTO-5-UPDOWN: Line protocol on Interface Ethernet12, changed state to down'),
    { sev: 3, host: 'kr-sw1', msg: 'Ebra: %LINEPROTO-5-UPDOWN: Line protocol on Interface Ethernet12, changed state to down' });
  const r5 = parseSyslog('<10>1 2026-12-18T07:00:00Z kr-sw2 app 123 ID47 [ex@1 a="b"] PSU 2 failed');
  assert.deepEqual([r5.sev, r5.host, r5.msg], [2, 'kr-sw2', 'PSU 2 failed']);
  assert.equal(parseSyslog('no pri'), null);
  assert.equal(parseSyslog('<999>x'), null);
  assert.equal(maskPattern('Login failed from 10.1.2.3:5544 user admin id 0x1f mac aa:bb:cc:dd:ee:ff after 3 tries'), 'Login failed from <ip> user admin id <hex> mac <mac> after * tries');
  // 긴 입력도 바로 끝난다(선형)
  const t0 = Date.now(); parseSyslog(`<1>${'a '.repeat(100000)}`); maskPattern('1.'.repeat(100000)); assert.ok(Date.now() - t0 < 500);

  const c = createSyslogCollector();
  c.setDevices([{ name: 'kr-sw1', mgmtAddress: '10.0.0.1' }, { name: 'kr-sw2', mgmtAddress: 'https://10.0.0.2:443' }]);
  assert.equal(c.ingest('<10>Dec 18 07:00:01 whatever PSU 1 failed', '::ffff:10.0.0.1'), true); // 보낸 주소로
  assert.equal(c.ingest('<10>Dec 18 07:00:02 whatever PSU 1 failed', '10.0.0.1'), true);
  assert.equal(c.ingest('<14>Dec 18 07:00:03 KR-SW2.corp.local link up', '192.168.9.9'), true); // 호스트 이름으로
  assert.equal(c.ingest('<14>Dec 18 07:00:03 nobody hi', '192.168.9.9'), false);
  const { logs, stat } = c.drain();
  assert.deepEqual(logs['kr-sw1'].counts, [0, 0, 2, 0, 0, 0, 0, 0]);
  assert.deepEqual(logs['kr-sw1'].patterns, [{ p: 'PSU * failed', sev: 2, n: 2 }]);
  assert.equal(logs['kr-sw2'].counts[6], 1);
  assert.deepEqual(stat, { received: 4, unmatched: 1 });
  assert.deepEqual(c.drain().logs, {});
  assert.equal(sanitizeLogs({ counts: [1, 2] }), null);
  assert.deepEqual(sanitizeLogs({ counts: [0, 0, 1, 0, 0, 0, 0, -5], patterns: [{ p: 'x', sev: 9, n: 1 }, { p: 'y', sev: 2, n: 1 }] }),
    { counts: [0, 0, 1, 0, 0, 0, 0, 0], patterns: [{ p: 'y', sev: 2, n: 1 }], critical: 1 });
});

test('심각 로그 이벤트와 조회', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const dev = (await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'network', name: 'kr-sw1' })).body;
    const agent = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e1' })).body;
    const rep = (logs) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${agent.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ collectedAt: Date.now(), devices: [{ name: 'kr-sw1', state: 'up', ...(logs ? { logs } : {}) }] }) }).then((r) => r.json());
    const ev = () => t.db.prepare("SELECT value, detail, ended_at FROM events WHERE device_id = ? AND kind = 'log' ORDER BY id DESC").get(dev.id);
    await rep({ counts: [0, 0, 3, 1, 0, 0, 5, 0], patterns: [{ p: 'PSU * failed', sev: 2, n: 3 }, { p: 'link up', sev: 6, n: 5 }] });
    let e = ev();
    assert.equal(e.value, 3);
    assert.match(e.detail, /PSU \* failed ×3/);
    assert.equal(e.ended_at, null);
    await rep(null); // syslog 요약이 없으면 판단하지 않는다
    assert.equal(ev().ended_at, null);
    await rep({ counts: [0, 0, 0, 0, 0, 0, 0, 0], patterns: [] });
    assert.ok(ev().ended_at);

    const l = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}/logs`)).body;
    assert.deepEqual(l.totals, { crit: 3, err: 1, warn: 0, other: 5 });
    assert.deepEqual(l.patterns.map((p) => [p.pattern, p.count]), [['PSU * failed', 3], ['link up', 5]]);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/devices/${dev.id}/logs`)).status, 404);
  } finally { await t.close(); }
});
