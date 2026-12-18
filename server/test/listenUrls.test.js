import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listenUrls, parseHost } from '../src/util/listenUrls.js';

const IFACES = {
  lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }, { address: '::1', family: 'IPv6', internal: true }],
  eth0: [{ address: '192.168.0.10', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
  wlan0: [{ address: '10.1.2.3', family: 4, internal: false }], // 옛 Node 는 family 가 숫자
  apipa: [{ address: '169.254.7.7', family: 'IPv4', internal: false }],
};

test('모든 네트워크에서 받으면 localhost 와 이 PC 의 IPv4 주소를 보여 준다', () => {
  assert.deepEqual(listenUrls(8080, null, IFACES), ['http://localhost:8080', 'http://192.168.0.10:8080', 'http://10.1.2.3:8080']);
  assert.deepEqual(listenUrls(8080, '0.0.0.0', IFACES), listenUrls(8080, '', IFACES));
  assert.deepEqual(listenUrls(8080, '::', IFACES), listenUrls(8080, undefined, IFACES));
});

test('특정 주소만 받게 했으면 그 주소 하나 — IPv6 는 괄호', () => {
  assert.deepEqual(listenUrls(8080, '127.0.0.1', IFACES), ['http://127.0.0.1:8080']);
  assert.deepEqual(listenUrls(9000, '::1', IFACES), ['http://[::1]:9000']);
});

test('네트워크 정보가 비거나 이상해도 localhost 는 남는다 · 주소는 8개까지', () => {
  assert.deepEqual(listenUrls(8080, null, null), ['http://localhost:8080']);
  assert.deepEqual(listenUrls(8080, null, { x: 'bad', y: [null, { family: 'IPv4' }] }), ['http://localhost:8080']);
  const many = { e: Array.from({ length: 20 }, (_, i) => ({ address: `10.0.0.${i + 1}`, family: 'IPv4', internal: false })) };
  assert.equal(listenUrls(8080, null, many).length, 8);
});

test('HOST 값 — 비우면 null, 주소 모양만 받는다', () => {
  assert.equal(parseHost(undefined), null);
  assert.equal(parseHost('  '), null);
  assert.equal(parseHost('0.0.0.0'), '0.0.0.0');
  assert.equal(parseHost('192.168.0.10'), '192.168.0.10');
  assert.equal(parseHost('[::1]'), '::1');
  assert.equal(parseHost('portal.local'), 'portal.local');
  assert.throws(() => parseHost('http://192.168.0.10:8080'));
  assert.throws(() => parseHost('a b'));
});
