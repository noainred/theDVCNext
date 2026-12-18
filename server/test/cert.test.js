import { test } from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, seed } from './_helpers.js';
import { sanitizeTls } from '../src/edge/agentApi.js';
import { diffConditions, falseKinds } from '../src/edge/events.js';
import { normalizeRules } from '../src/policy/engine.js';
import { certState } from '../src/cert/tls.js';
import { probeTls, collectTls, _resetTlsCache } from '../../edge/agent.js';

const DAY = 86400000;

function selfSigned(days) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k.pem'),
    '-out', path.join(dir, 'c.pem'), '-days', String(days), '-subj', '/CN=bmc.test.local'], { stdio: 'ignore' });
  const out = { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) };
  fs.rmSync(dir, { recursive: true });
  return out;
}
let haveOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { haveOpenssl = false; }

test('probeTls — 자체 서명 인증서의 만료일·CN·신뢰 여부를 읽고, TLS 가 아닌 포트는 오류', { skip: !haveOpenssl && 'openssl 없음' }, async () => {
  const srv = tls.createServer(selfSigned(10), (s) => s.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const plain = (await import('node:net')).createServer((s) => s.end('SSH-2.0-x\r\n'));
  await new Promise((r) => plain.listen(0, '127.0.0.1', r));
  try {
    const r = await probeTls({ host: '127.0.0.1', port: srv.address().port }, 3000);
    assert.equal(r.error, undefined);
    assert.equal(r.subject, 'bmc.test.local');
    assert.equal(r.selfSigned, true);
    assert.equal(r.trusted, false);
    assert.ok(r.authError);
    const days = (r.notAfter - Date.now()) / DAY;
    assert.ok(days > 9 && days <= 10.01, String(days));
    assert.match(r.fingerprint, /^[0-9A-F:]+$/);
    const bad = await probeTls({ host: '127.0.0.1', port: plain.address().port }, 3000);
    assert.ok(bad.error, JSON.stringify(bad));
    assert.match((await probeTls({ host: '127.0.0.1', port: 1 }, 1000)).error, /ECONNREFUSED/);
  } finally { srv.close(); plain.close(); }
});

test('collectTls — 장비마다 주기에 한 번만, 주소가 바뀌면 다시', async () => {
  _resetTlsCache();
  const calls = [];
  const probe = async (a) => { calls.push(`${a.host}:${a.port}`); return { notAfter: 1 }; };
  const cfg = { devices: [{ name: 'a', mgmtAddress: '10.0.0.1' }, { name: 'b', mgmtAddress: '10.0.0.2:8443' }, { name: 'c', mgmtAddress: '' }] };
  const t0 = 1_800_000_000_000;
  const r1 = await collectTls(cfg, { at: t0, probe });
  assert.deepEqual(Object.keys(r1).sort(), ['a', 'b']);
  assert.deepEqual(calls.sort(), ['10.0.0.1:443', '10.0.0.2:8443']);
  assert.deepEqual(await collectTls(cfg, { at: t0 + 3600000, probe }), {});
  cfg.devices[0].mgmtAddress = '10.0.0.9';
  assert.deepEqual(Object.keys(await collectTls(cfg, { at: t0 + 3600000, probe })), ['a']);
  assert.deepEqual(Object.keys(await collectTls(cfg, { at: t0 + 7 * 3600000, probe })).sort(), ['a', 'b']);
});

test('sanitizeTls — 남은 날수는 중앙 수신 시각 기준, 아는 필드만, 오류는 오류로', () => {
  const at = 1_800_000_000_000;
  const t = sanitizeTls({ notAfter: at + 12.34 * DAY, subject: 'x'.repeat(500), fingerprint: '<script>', selfSigned: 'yes', trusted: true, checkedAt: at + 5000, extra: 1 }, at);
  assert.equal(t.daysLeft, 12.3);
  assert.equal(t.subject.length, 128);
  assert.equal(t.fingerprint, '');
  assert.equal(t.selfSigned, false);
  assert.equal(t.checkedAt, at); // 미래 시각은 수신 시각으로
  assert.equal(t.extra, undefined);
  assert.deepEqual(sanitizeTls({ error: 'TLS 22 ECONNRESET' }, at), { error: 'TLS 22 ECONNRESET', checkedAt: at, notAfter: null, daysLeft: null });
  assert.equal(sanitizeTls({ notAfter: 'abc' }, at).error, '만료일을 읽지 못함');
  assert.equal(sanitizeTls(null, at), null);
  assert.equal(sanitizeTls([], at), null);
});

test('인증서 이벤트 판정 — 경고 날수(기본 30) 이하 열림·값 갱신, 갱신되면 닫힘, 0 이면 끔, 결과 없으면 그대로', () => {
  const rep = (daysLeft) => ({ state: 'up', tls: daysLeft === undefined ? null : { daysLeft, notAfter: 1_800_000_000_000, subject: 'vc01', issuer: 'Corp CA', selfSigned: false } });
  let d = diffConditions(rep(20), {}, new Set());
  assert.equal(d.open[0].kind, 'cert'); assert.equal(d.open[0].threshold, 30); assert.match(d.open[0].detail, /CN vc01 · 발급 Corp CA/);
  assert.equal(diffConditions(rep(-2), {}, new Set()).open[0].detail.startsWith('만료됨'), true);
  d = diffConditions(rep(19), {}, new Set(['cert']));
  assert.deepEqual(d.update, [{ kind: 'cert', value: 19 }]);
  assert.deepEqual(diffConditions(rep(400), {}, new Set(['cert'])).close, ['cert']);
  assert.deepEqual(diffConditions(rep(undefined), {}, new Set(['cert'])).close, []); // 점검 결과 없는 회차
  assert.deepEqual(diffConditions(rep(undefined), { certDays: 0 }, new Set(['cert'])).close, ['cert']);
  assert.equal(diffConditions(rep(5), { certDays: 0 }, new Set()).open.length, 0);
  assert.equal(diffConditions(rep(50), { certDays: 60 }, new Set()).open[0].threshold, 60);
  assert.ok(falseKinds(rep(400), {}).includes('cert'));
  assert.ok(!falseKinds(rep(undefined), {}).includes('cert'));
  assert.equal(certState({ daysLeft: -1 }, 30), 'expired');
  assert.equal(certState({ daysLeft: 3 }, 30), 'expiring');
  assert.equal(certState({ daysLeft: 3 }, 0), 'ok');
  assert.equal(certState({ error: 'x', daysLeft: null }, 30), 'error');
});

test('감시 정책 certDays 검증', () => {
  assert.equal(normalizeRules('monitoring', { thresholds: { certDays: 45 } }).rules.thresholds.certDays, 45);
  assert.equal(normalizeRules('monitoring', { thresholds: { certDays: 0 } }).rules.thresholds.certDays, 0);
  for (const v of [-1, 366, 1.5, 'x']) assert.ok(normalizeRules('monitoring', { thresholds: { certDays: v } }).error, String(v));
});

test('엣지 보고 → 인증서 저장·이벤트(사건에 묶지 않음)·법인 목록·장비 상세·범위', async () => {
  const t = await startServer();
  try {
    const s = await seed(t);
    for (const name of ['kr-vc-01', 'kr-bmc-01', 'kr-sw-01']) {
      await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name, mgmtAddress: '10.0.0.1' });
    }
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const now = Date.now();
    const res = await fetch(`${t.base}/api/agent/v1/report`, {
      method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        collectedAt: now, devices: [
          { name: 'kr-vc-01', state: 'up', tls: { notAfter: now + 10 * DAY, subject: 'kr-vc-01', issuer: 'KR CA', trusted: true, checkedAt: now } },
          { name: 'kr-bmc-01', state: 'up', tls: { notAfter: now - 3 * DAY, subject: 'idrac', selfSigned: true, checkedAt: now } },
          { name: 'kr-sw-01', state: 'up', tls: { error: 'TLS 443 ECONNRESET', checkedAt: now } },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const ev = t.db.prepare("SELECT d.name, e.value, e.incident_id FROM events e JOIN devices d ON d.id = e.device_id WHERE e.kind = 'cert' ORDER BY d.name").all();
    assert.deepEqual(ev.map((e) => e.name), ['kr-bmc-01', 'kr-vc-01']);
    assert.ok(ev.every((e) => e.incident_id === null));
    const certs = await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/certs`);
    assert.equal(certs.status, 200);
    assert.deepEqual(certs.body.counts, { expired: 1, expiring: 1, error: 1, ok: 0 });
    assert.deepEqual(certs.body.items.map((x) => x.state), ['expired', 'expiring', 'error']);
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/certs`)).status, 404);
    const sum = (await t.call(s.tok.cview, 'GET', '/api/certs/summary')).body;
    assert.deepEqual(sum.map((x) => [x.code, x.expired, x.expiring]), [['KR', 1, 1]]);
    assert.deepEqual((await t.call(s.tok.usadmin, 'GET', '/api/certs/summary')).body, []);
    const ask = (await t.call(s.tok.krview, 'POST', '/api/ask', { q: 'KR 인증서' })).body;
    assert.equal(ask.topic, 'certs'); assert.equal(ask.total, 3); assert.equal(ask.rows[0].state, 'expired');
    assert.equal((await t.call(s.tok.usadmin, 'POST', '/api/ask', { q: '인증서' })).body.total, 0);
    const dev = certs.body.items.find((x) => x.name === 'kr-vc-01');
    const detail = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${dev.deviceId}`)).body;
    assert.equal(detail.tls.issuer, 'KR CA');
    assert.ok(detail.tls.daysLeft >= 9.9 && detail.tls.daysLeft <= 10);
  } finally { await t.close(); }
});
