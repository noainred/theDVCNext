// 게스트 OS 지원 종료 판정(vms/guestOs.js) — 이름 해석·판을 적지 않은 이름·표 밖 판·임박 경계.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOsRelease, guestOsLife, OS_SOON_DAYS } from '../src/vms/guestOs.js';
import { flagsOf, osNamesFor, flagSql } from '../src/vms/vms.js';

const DAY = 86400000;
const at = Date.parse('2026-12-18T03:00:00Z');

test('vCenter 게스트 OS 이름 → 제품·종료일', () => {
  const cases = [
    ['Microsoft Windows Server 2012 (64-bit)', 'Windows Server 2012', '2023-10-10'],
    ['Microsoft Windows Server 2008 R2 (64-bit)', 'Windows Server 2008', '2020-01-14'],
    ['Microsoft Windows Server 2016 (64-bit)', 'Windows Server 2016', '2027-01-12'],
    ['Microsoft Windows Server 2019 (64-bit)', 'Windows Server 2019', '2029-01-09'],
    ['Microsoft Windows Server 2022 (64-bit)', 'Windows Server 2022', '2031-10-14'],
    ['Microsoft Windows Server 2003 Standard (32-bit)', 'Windows Server 2003', '2015-07-14'],
    ['Microsoft Windows 7 (64-bit)', 'Windows 7', '2020-01-14'],
    ['Microsoft Windows 8.x (64-bit)', 'Windows 8', '2023-01-10'],
    ['Microsoft Windows XP Professional (32-bit)', 'Windows XP', '2014-04-08'],
    ['Red Hat Enterprise Linux 7 (64-bit)', 'RHEL 7', '2024-06-30'],
    ['Red Hat Enterprise Linux 9 (64-bit)', 'RHEL 9', '2032-05-31'],
    ['CentOS 7 (64-bit)', 'CentOS 7', '2024-06-30'],
    ['CentOS 8 (64-bit)', 'CentOS 8', '2021-12-31'],
    ['SUSE Linux Enterprise 12 (64-bit)', 'SLES 12', '2024-10-31'],
    ['Debian GNU/Linux 11 (64-bit)', 'Debian 11', '2026-08-31'],
    ['Ubuntu 20.04.6 LTS', 'Ubuntu 20.04 LTS', '2025-05-31'], // Tools 가 알려 준 모양
    ['Microsoft Windows Server 2025 (64-bit)', 'Windows Server 2025', '2034-11-14'],
    ['Red Hat Enterprise Linux 10 (64-bit)', 'RHEL 10', '2035-05-31'],
    ['Oracle Linux 7 (64-bit)', 'Oracle Linux 7', '2024-12-31'],
    ['Oracle Linux 8 (64-bit)', 'Oracle Linux 8', '2029-07-31'],
    ['Oracle Linux 9 (64-bit)', 'Oracle Linux 9', '2032-06-30'],
    ['Oracle Linux 10 (64-bit)', 'Oracle Linux 10', '2035-06-30'],
    ['Ubuntu 26.04.1 LTS', 'Ubuntu 26.04 LTS', '2031-05-31'],
  ];
  for (const [name, product, endDate] of cases) {
    const r = guestOsRelease(name);
    assert.ok(r, name);
    assert.deepEqual([r.product, r.endDate, r.older], [product, endDate, false], name);
  }
});

test('판을 적지 않은 이름·여러 판·표에 없는 새 판은 판정하지 않는다(null)', () => {
  for (const name of ['Microsoft Windows Server 2016 or later (64-bit)', 'Ubuntu Linux (64-bit)', 'Rocky Linux (64-bit)', 'Other 3.x or later Linux (64-bit)',
    'CentOS 4/5 or later (64-bit)', 'CentOS 4/5/6 (64-bit)', 'CentOS Stream 9 (64-bit)', 'Microsoft Windows 10 (64-bit)', 'Microsoft Windows Server 2028 (64-bit)',
    'Red Hat Enterprise Linux 11 (64-bit)', 'Oracle Linux 4/5 (64-bit)', 'Oracle Linux 11 (64-bit)', 'Ubuntu 23.10', '', null, undefined, 42]) {
    assert.equal(guestOsRelease(name), null, String(name));
    assert.equal(guestOsLife(name, at), null, String(name));
  }
});

test('표의 가장 오래된 판보다 오래된 판 — 그 날짜 이전에 끝남(older)', () => {
  const l = guestOsLife('Red Hat Enterprise Linux 4 (64-bit)', at);
  assert.deepEqual([l.product, l.endDate, l.older, l.state, l.days], ['RHEL 4', '2017-03-31', true, 'ended', null]);
  assert.equal(guestOsLife('Microsoft Windows 2000 Server', at).state, 'ended');
  assert.equal(guestOsLife('Debian GNU/Linux 7 (64-bit)', at).endDate, '2020-06-30');
  assert.deepEqual([guestOsLife('Oracle Linux 5 (64-bit)', at).endDate, guestOsLife('Oracle Linux 5 (64-bit)', at).older], ['2021-03-31', true]);
  assert.equal(guestOsLife('Oracle Linux 7 (64-bit)', at).state, 'ended');
});

test('상태 — 지남·180일 안·그 밖, 종료일 하루 끝까지는 지원', () => {
  assert.deepEqual(guestOsLife('CentOS 7 (64-bit)', at).state, 'ended');
  const soon = guestOsLife('Microsoft Windows Server 2016 (64-bit)', at);
  assert.deepEqual([soon.state, soon.days], ['soon', 26]);
  assert.equal(guestOsLife('Microsoft Windows Server 2019 (64-bit)', at).state, 'ok');
  const end = Date.parse('2027-01-12T23:59:59Z');
  assert.equal(guestOsLife('Microsoft Windows Server 2016 (64-bit)', end).state, 'soon'); // 마지막 날은 아직 지원
  assert.equal(guestOsLife('Microsoft Windows Server 2016 (64-bit)', end + 1000).state, 'ended');
  assert.equal(guestOsLife('Microsoft Windows Server 2016 (64-bit)', end - OS_SOON_DAYS * DAY - 1000).state, 'ok');
});

test('점검 항목 osEol·osEolSoon — 행 판정과 SQL 이름 목록이 같은 판정', () => {
  const row = (guest_os) => ({ guest_os, power: 'on', snapshots: 0, status: 'green' });
  assert.deepEqual(flagsOf(row('CentOS 7 (64-bit)'), at), ['osEol']);
  assert.deepEqual(flagsOf(row('Microsoft Windows Server 2016 (64-bit)'), at), ['osEolSoon']);
  assert.deepEqual(flagsOf(row('Ubuntu Linux (64-bit)'), at), []);
  assert.deepEqual(flagsOf(row(null), at), []);
  const names = osNamesFor(['CentOS 7 (64-bit)', 'Microsoft Windows Server 2016 (64-bit)', 'Ubuntu Linux (64-bit)', 'Microsoft Windows Server 2012 (64-bit)'], at);
  assert.deepEqual(names, { osEol: ['CentOS 7 (64-bit)', 'Microsoft Windows Server 2012 (64-bit)'], osEolSoon: ['Microsoft Windows Server 2016 (64-bit)'] });
  assert.deepEqual(flagSql('osEol', at, names)[1], [JSON.stringify(names.osEol)]);
  assert.deepEqual(flagSql('osEolSoon', at)[1], ['[]']); // 이름 목록이 없으면 아무것도 걸리지 않는다
});
