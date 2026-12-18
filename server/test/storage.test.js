// 엣지 스토리지 REST 수집기 — 가짜 Unity · PowerStore 로 요약·인증 실패·시한·중앙 반영(용량·풀·버전 변경)을 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, seed } from './_helpers.js';
import { collectStorage, unityHealth, latestSpacePoint, summarizeUnity, summarizePowerStore } from '../../edge/storage.js';
import { runOnce } from '../../edge/agent.js';
import { sanitizeStorage, storageOut } from '../src/storage/storage.js';

const TiB = 1024 ** 4;
const BASIC = `Basic ${Buffer.from('mon:pw').toString('base64')}`;

function fakeUnity({ version = '5.3.0.0.5.120', poolHealth = 5, failPools = false, hang = false } = {}) {
  const stats = { auth: 0, req: 0, restClient: 0 };
  const list = (...content) => ({ entries: content.map((c) => ({ content: c })) });
  const srv = http.createServer((req, res) => {
    stats.req += 1;
    if (req.headers.authorization !== BASIC) { stats.auth += 1; res.writeHead(401); return res.end(); }
    if (req.headers['x-emc-rest-client'] === 'true') stats.restClient += 1;
    if (hang) return;
    const p = req.url.split('?')[0];
    let body = null;
    if (p === '/api/types/system/instances') body = list({ name: 'kr-unity-01', model: 'Unity 480F', serialNumber: 'CKM00123', health: { value: 5 } });
    else if (p === '/api/types/systemCapacity/instances') body = list({ sizeTotal: 100 * TiB, sizeUsed: 72 * TiB, sizeFree: 28 * TiB });
    else if (p === '/api/types/pool/instances') {
      if (failPools) { res.writeHead(500); return res.end(); }
      body = list({ name: 'Pool-A', sizeTotal: 60 * TiB, sizeUsed: 54 * TiB, health: { value: poolHealth } }, { name: 'Pool-B', sizeTotal: 40 * TiB, sizeUsed: 18 * TiB, health: { value: 5 } });
    } else if (p === '/api/types/storageProcessor/instances') body = list({ name: 'SP A', health: { value: 5 } }, { name: 'SP B', health: { value: 5 } });
    else if (p === '/api/types/installedSoftwareVersion/instances') body = list({ version });
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'mod_sec_emc=abc; Path=/' }); res.end(JSON.stringify(body));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

function fakePowerStore({ csrf = true } = {}) {
  const stats = { posts: [], tokenOk: 0 };
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== BASIC) { res.writeHead(401); return res.end(); }
    const p = req.url.split('?')[0];
    const send = (b, h = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
    if (p === '/api/rest/login_session') return send([{ id: 's1' }], { 'dell-emc-token': 'TKN' });
    if (p === '/api/rest/metrics/generate' && req.method === 'POST') {
      let raw = ''; req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const b = JSON.parse(raw); stats.posts.push(b.interval);
        if (csrf && req.headers['dell-emc-token'] !== 'TKN') { res.writeHead(403); return res.end(); }
        if (req.headers['dell-emc-token'] === 'TKN') stats.tokenOk += 1;
        // One_Day 는 아직 집계 전(값 없음) → One_Hour 의 최신 점을 써야 한다.
        if (b.interval === 'One_Day') return send([{ timestamp: '2026-12-18T00:00:00Z', physical_total: null }]);
        return send([
          { timestamp: '2026-12-18T01:00:00Z', physical_total: 50 * TiB, physical_used: 20 * TiB },
          { timestamp: '2026-12-18T02:00:00Z', physical_total: 50 * TiB, physical_used: 21 * TiB },
          { timestamp: '2026-12-18T03:00:00Z', physical_total: null },
        ]);
      });
      return undefined;
    }
    if (p === '/api/rest/appliance') return send([{ id: 'A1', name: 'kr-ps-01', model: 'PowerStore 1200T', service_tag: 'ST123' }]);
    if (p === '/api/rest/software_installed') return send([{ release_version: '3.6.0.0' }]);
    if (p === '/api/rest/node') return send([{ id: 'N1', name: 'Node A', slot: 0 }, { id: 'N2', name: 'Node B', slot: 1 }]);
    if (p === '/api/rest/alert') return send([{ id: '1', severity: 'Major' }, { id: '2', severity: 'Minor' }, { id: '3', severity: 'Info' }]);
    res.writeHead(404); return res.end();
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('Unity health 해석 — 0(모름)은 null, 7 은 정상, 15 경고, 20 이상 심각', () => {
  assert.equal(unityHealth({ value: 0 }), null);
  assert.equal(unityHealth({ value: 7 }), 'ok');
  assert.equal(unityHealth({ value: 15 }), 'warning');
  assert.equal(unityHealth({ value: 25 }), 'critical');
  assert.equal(unityHealth(undefined), null);
  assert.equal(unityHealth({ value: '' }), null); // 빈 문자열은 0 이 아니다
});

test('PowerStore 시계열 — physical_total 이 있는 가장 최근 점', () => {
  assert.equal(latestSpacePoint([{ timestamp: 'b', physical_total: null }, { timestamp: 'a', physical_total: 5 }]).timestamp, 'a');
  assert.equal(latestSpacePoint([]), null);
  assert.equal(latestSpacePoint(null), null);
});

test('요약 — 못 읽은 용량은 null(0 아님), 경보 목록을 못 읽으면 상태도 null', () => {
  const u = summarizeUnity({ system: null, capacity: null, pools: null, sps: null, version: null });
  assert.equal(u.totalBytes, null); assert.equal(u.usedPct, null); assert.equal(u.health, null);
  const p = summarizePowerStore({ appliances: [], software: null, nodes: null, space: null, alerts: null });
  assert.equal(p.health, null); assert.equal(p.usedBytes, null); assert.equal(p.alerts, null);
  assert.equal(summarizePowerStore({ alerts: [{ severity: 'Critical' }] }).health, 'critical');
  assert.equal(summarizePowerStore({ alerts: [] }).health, 'ok');
});

test('Unity 수집 — 용량·풀·SP·버전, X-EMC-REST-CLIENT 헤더, 풀 하나 이상이면 경고', async () => {
  const u = await fakeUnity({ poolHealth: 15 });
  try {
    const s = await collectStorage({ kind: 'unity', url: u.url, username: 'mon', password: 'pw' });
    assert.equal(s.model, 'Unity 480F'); assert.equal(s.serial, 'CKM00123'); assert.equal(s.version, '5.3.0.0.5.120');
    assert.equal(s.usedPct, 72); assert.equal(s.pools.length, 2); assert.equal(s.nodes.length, 2);
    assert.equal(s.health, 'warning'); assert.deepEqual(s.partial, []);
    assert.equal(u.stats.restClient, u.stats.req);
  } finally { u.srv.close(); }
});

test('Unity 일부 실패는 partial · https 아닌 원격 주소 거부 · 시한 초과는 끊는다', async () => {
  const u = await fakeUnity({ failPools: true });
  const h = await fakeUnity({ hang: true });
  try {
    const s = await collectStorage({ kind: 'unity', url: u.url, username: 'mon', password: 'pw' });
    assert.deepEqual(s.partial, ['pools']); assert.equal(s.usedPct, 72);
    await assert.rejects(collectStorage({ kind: 'unity', url: 'http://10.0.0.5', username: 'mon', password: 'pw' }), /https/);
    const t0 = Date.now();
    await assert.rejects(collectStorage({ kind: 'unity', url: h.url, username: 'mon', password: 'pw' }, { deadlineMs: 300 }), /시한|읽은 값/);
    assert.ok(Date.now() - t0 < 3000);
    await assert.rejects(collectStorage({ kind: 'unity', url: u.url, username: 'mon', password: 'x' }), (e) => e.authFailed === true);
  } finally { u.srv.close(); h.srv.close(); }
});

test('PowerStore 수집 — CSRF 토큰을 실어 공간 지표를 뽑고, 빈 최신 점은 건너뛴다 · 경보로 상태', async () => {
  const p = await fakePowerStore();
  try {
    const s = await collectStorage({ kind: 'powerstore', url: p.url, username: 'mon', password: 'pw' });
    assert.deepEqual(p.stats.posts, ['One_Day', 'One_Hour']);
    assert.equal(p.stats.tokenOk, 2);
    assert.equal(s.usedBytes, 21 * TiB); assert.equal(s.usedPct, 42);
    assert.deepEqual(s.alerts, { critical: 0, major: 1, minor: 1 });
    assert.equal(s.health, 'warning'); assert.equal(s.version, '3.6.0.0'); assert.equal(s.serial, 'ST123');
  } finally { p.srv.close(); }
});

test('중앙 정제 — 아는 필드만, 사용 > 전체는 버림, 음수·문자열 수치', () => {
  const s = sanitizeStorage({ kind: 'x', usedBytes: '10', totalBytes: 5, evil: 1, pools: [{ name: 'p', usedBytes: -1, totalBytes: 9, health: 'bad' }, 'x'], alerts: { critical: '2' } });
  assert.equal(s.kind, null); assert.equal(s.usedBytes, null); assert.equal(s.totalBytes, null); assert.equal(s.evil, undefined);
  assert.deepEqual(s.pools, [{ name: 'p', usedBytes: null, totalBytes: 9, health: null }]);
  assert.deepEqual(s.alerts, { critical: 2, major: null, minor: null });
  assert.equal(sanitizeStorage([]), null);
  const out = storageOut({ data: JSON.stringify({ usedBytes: 1, totalBytes: 4, pools: [] }), observed_at: 0 }, 3 * 3600 * 1000);
  assert.equal(out.usedPct, 25); assert.equal(out.stale, true);
  assert.equal(storageOut({ data: '{', observed_at: 0 }, 0), null);
});

test('엣지 → 중앙: 용량이 disk 사용률·장비 상세·법인 합계에 보이고, OS 버전 변경이 기록되고, 인증 실패면 다시 로그인하지 않는다', async () => {
  const t = await startServer(); const s = await seed(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  let u = await fakeUnity();
  const p = await fakePowerStore();
  const bad = await fakeUnity();
  try {
    for (const name of ['kr-unity-01', 'kr-ps-01', 'kr-unity-02']) await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'storage', name });
    const token = (await t.call(s.tok.admin, 'POST', `/api/corps/${s.kr.id}/agents`, { name: 'e' })).body.token;
    const file = path.join(dir, 'st.json');
    const write = () => fs.writeFileSync(file, JSON.stringify([
      { device: 'kr-unity-01', kind: 'unity', url: u.url, username: 'mon', password: 'pw' },
      { device: 'kr-ps-01', kind: 'powerstore', url: p.url, username: 'mon', password: 'pw' },
      { device: 'kr-unity-02', kind: 'unity', url: bad.url, username: 'mon', password: 'wrong' },
      { device: 'not-registered', kind: 'unity', url: u.url, username: 'mon', password: 'pw' },
    ]));
    write();
    const env = { CENTRAL_URL: t.base, AGENT_TOKEN: token, STORAGE_FILE: file, PROBE_TIMEOUT_MS: '300', TLS_CHECK: '0' };
    await runOnce(env);
    const list = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices`)).body;
    const d1 = list.find((d) => d.name === 'kr-unity-01');
    assert.equal(d1.live.state, 'up'); assert.equal(d1.live.disk, 72);
    assert.equal(list.find((d) => d.name === 'kr-unity-02').live.state, 'unknown');
    const det = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/devices/${d1.id}`)).body;
    assert.equal(det.storage.usedPct, 72); assert.equal(det.storage.pools[0].usedPct, 90);
    assert.equal(det.hardware.model, 'Unity 480F'); assert.equal(det.hardware.components[0].kind, 'controller');
    const sum = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/storage`)).body;
    assert.equal(sum.items.length, 2);
    assert.equal(sum.total.counted, 2); assert.equal(sum.total.totalBytes, 150 * TiB);
    assert.equal(sum.items[0].name, 'kr-unity-01'); // 사용률 높은 순
    assert.equal((await t.call(s.tok.usadmin, 'GET', `/api/corps/${s.kr.id}/storage`)).status, 404); // 범위 밖 법인
    const authTries = bad.stats.auth;
    // 스토리지 OS 업그레이드 → 구성 변경으로 기록
    u.srv.close(); u = await fakeUnity({ version: '5.4.0.0.5.094' });
    write(); // 주소가 바뀌어 파일 수정 → 인증 실패 장비도 한 번 다시 시도한다
    await new Promise((r) => setTimeout(r, 20));
    await runOnce(env);
    assert.equal(bad.stats.auth, authTries + 1);
    await runOnce(env);
    assert.equal(bad.stats.auth, authTries + 1); // 파일이 그대로면 다시 로그인하지 않는다
    const ch = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/changes?days=1`)).body;
    const items = Array.isArray(ch) ? ch : ch.items;
    const v = items.find((c) => c.field === 'storageVersion');
    assert.equal(v.old, '5.3.0.0.5.120'); assert.equal(v.new, '5.4.0.0.5.094');
  } finally {
    u.srv.close(); p.srv.close(); bad.srv.close(); await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
