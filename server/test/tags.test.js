import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { normalizeTags, parseTagFilter, matchTags } from '../src/tags.js';
import { openDb } from '../src/db.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let t; let s;
before(async () => { t = await startServer(); s = await seed(t); });
after(async () => { await t.close(); });

test('태그 정규화·필터', () => {
  assert.deepEqual(normalizeTags('Env:Prod, role:db  role:db').tags, ['env:prod', 'role:db']);
  assert.ok(normalizeTags(['=cmd']).error);
  assert.ok(normalizeTags('a:b:c').error);
  assert.ok(normalizeTags(Array.from({ length: 21 }, (_, i) => `t${i}`)).error);
  const f = parseTagFilter('env:prod,role:* -tier:gold').terms;
  assert.equal(matchTags(['env:prod', 'role:db'], f), true);
  assert.equal(matchTags(['env:prod'], f), false); // role 키 없음
  assert.equal(matchTags(['env:prod', 'role:db', 'tier:gold'], f), false); // 제외
  assert.ok(parseTagFilter('env:pr*d').error);
  assert.deepEqual(parseTagFilter('').terms, []);
});

test('장비 태그 저장·필터·태그 목록·CSV', async () => {
  const base = `/api/corps/${s.kr.id}`;
  const a = await t.call(s.tok.krop, 'POST', `${base}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'db-1', tags: 'env:prod role:db' });
  assert.equal(a.status, 201);
  assert.deepEqual(a.body.tags, ['env:prod', 'role:db']);
  await t.call(s.tok.krop, 'POST', `${base}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'web-1', tags: ['env:dev', 'role:web'] });
  assert.equal((await t.call(s.tok.krop, 'POST', `${base}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'x', tags: 'bad tag!' })).status, 400);
  // 수정에서 tags 를 빼면 유지, 주면 교체
  await t.call(s.tok.krop, 'PATCH', `${base}/devices/${a.body.id}`, { owner: '홍' });
  assert.deepEqual((await t.call(s.tok.krview, 'GET', `${base}/devices/${a.body.id}`)).body.tags, ['env:prod', 'role:db']);
  const names = async (q) => (await t.call(s.tok.krview, 'GET', `${base}/devices?tags=${encodeURIComponent(q)}`)).body.map((d) => d.name);
  assert.deepEqual(await names('env:prod'), ['db-1']);
  assert.deepEqual(await names('role:*'), ['db-1', 'web-1']);
  assert.deepEqual(await names('role:* -env:prod'), ['web-1']);
  assert.equal((await t.call(s.tok.krview, 'GET', `${base}/devices?tags=${encodeURIComponent('env:*x')}`)).status, 400);
  const tags = (await t.call(s.tok.krview, 'GET', `${base}/tags`)).body;
  assert.deepEqual(tags.map((x) => x.tag), ['env:dev', 'env:prod', 'role:db', 'role:web']);
  assert.equal((await t.call(s.tok.usadmin, 'GET', `${base}/tags`)).status, 404);
  // CSV: 태그 열이 있으면 교체, 빈 칸은 비움, 열이 없으면 유지
  let r = await t.call(s.tok.krop, 'POST', `${base}/devices/import`, { csv: 'datacenter,name,태그\nICN1,db-1,env:prod role:db tier:gold\nICN1,web-1,' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await names('tier:gold'), ['db-1']);
  assert.deepEqual(await names('-role:*'), ['web-1']);
  r = await t.call(s.tok.krop, 'POST', `${base}/devices/import`, { csv: 'datacenter,name,owner\nICN1,db-1,김' });
  assert.deepEqual(await names('tier:gold'), ['db-1']);
  const csv = await fetch(`${t.base}${base}/devices/export.csv`, { headers: { authorization: `Bearer ${s.tok.krview}` } }).then((x) => x.text());
  assert.match(csv, /env:prod role:db tier:gold/);
});

test('필수 태그 키 정책', async () => {
  const p = await t.call(s.tok.admin, 'POST', '/api/policies', { name: '태그 필수', type: 'required_fields', enforcement: 'enforce', rules: { tagKeys: 'env, team' }, targetAll: false, targetCorpIds: [s.us.id] });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  assert.deepEqual(p.body.rules.tagKeys, ['env', 'team']);
  const base = `/api/corps/${s.us.id}`;
  const bad = await t.call(s.tok.usadmin, 'POST', `${base}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'u1', tags: 'env:prod' });
  assert.equal(bad.status, 422);
  assert.match(bad.body.message, /필수 태그 없음: team/);
  assert.equal((await t.call(s.tok.usadmin, 'POST', `${base}/devices`, { datacenterId: s.usDc1.id, type: 'server', name: 'u1', tags: 'env:prod team:infra' })).status, 201);
  assert.equal((await t.call(s.tok.admin, 'POST', '/api/policies', { name: 'x', type: 'required_fields', rules: { tagKeys: ['Bad Key'] } })).status, 400);
});

test('추이 — 태그로 좁히기', async () => {
  const r = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?range=1h&tags=role:db`)).body;
  assert.equal(r.deviceCount, 1);
  assert.equal((await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/metrics?tags=${encodeURIComponent('a b c!')}`)).status, 400);
});

test('기존 DB 에 tags 열이 더해진다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-mig-'));
  const f = path.join(dir, 'old.db');
  const old = new DatabaseSync(f);
  old.exec("CREATE TABLE devices (id INTEGER PRIMARY KEY, corp_id INTEGER, datacenter_id INTEGER, type TEXT, name TEXT, created_at INTEGER, updated_at INTEGER); INSERT INTO devices VALUES (1, 1, 1, 'server', 'a', 0, 0);");
  old.close();
  const db = openDb(f);
  assert.equal(db.prepare('SELECT tags FROM devices WHERE id = 1').get().tags, '');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
