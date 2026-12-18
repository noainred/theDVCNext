// DB 백업 — 스냅샷이 실제 데이터를 담고 무결성 검사를 통과 · 보관 개수 · 주기 판단 · 권한(중앙 관리자만) ·
// 백업 위치가 없으면 503 · 복원 스크립트(서버 멈춤 확인 · 깨진 파일 거부 · 지금 DB 남김).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startServer, seed } from './_helpers.js';
import { bindBackupDir, backupNow, backupIfDue, listBackups, checkFile } from '../src/backup/backup.js';
import { openDb } from '../src/db.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('DB 백업', async () => {
  const t = await startServer(); const s = await seed(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-bk-'));
  try {
    assert.equal((await t.call(s.tok.admin, 'POST', '/api/backups')).status, 503); // 위치 없음
    bindBackupDir(t.db, dir);
    await t.call(s.tok.kradmin, 'POST', `/api/corps/${s.kr.id}/devices`, { datacenterId: s.krDc1.id, type: 'server', name: 'kr-backup-me' });

    for (const tok of [s.tok.cview, s.tok.kradmin]) {
      assert.equal((await t.call(tok, 'GET', '/api/backups')).status, 403);
      assert.equal((await t.call(tok, 'POST', '/api/backups')).status, 403);
      assert.equal((await t.call(tok, 'PUT', '/api/settings/backup', { enabled: true, intervalHours: 24, keep: 3 })).status, 403);
    }
    const made = await t.call(s.tok.admin, 'POST', '/api/backups');
    assert.equal(made.status, 201);
    assert.match(made.body.name, /^dvc-\d{8}-\d{6}\.db$/);
    const file = path.join(dir, made.body.name);
    assert.equal(checkFile(file), null);
    const b = new DatabaseSync(file, { readOnly: true });
    assert.equal(b.prepare("SELECT COUNT(*) AS n FROM devices WHERE name = 'kr-backup-me'").get().n, 1);
    b.close();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // 설정 검증과 보관 개수
    assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/backup', { enabled: true, intervalHours: 0, keep: 3 })).status, 400);
    assert.equal((await t.call(s.tok.admin, 'PUT', '/api/settings/backup', { enabled: true, intervalHours: 24, keep: 2 })).status, 200);
    const base = Date.parse('2026-12-01T00:00:00Z');
    for (let i = 0; i < 3; i += 1) backupNow(t.db, { at: base + i * 3600000 });
    const files = listBackups(dir);
    assert.equal(files.length, 2);
    assert.ok(files[0].name > files[1].name);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me'); // 다른 파일은 건드리지 않는다
    backupNow(t.db, { at: base + 9 * 3600000 });
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));

    // 주기 — 방금 만들었으면 건너뛴다, 꺼져 있으면 아무것도 하지 않는다
    assert.equal(backupIfDue(t.db), null);
    assert.ok(backupIfDue(t.db, Date.now() + 25 * 3600000)?.ok);
    await t.call(s.tok.admin, 'PUT', '/api/settings/backup', { enabled: false, intervalHours: 24, keep: 2 });
    assert.equal(backupIfDue(t.db, Date.now() + 100 * 3600000), null);

    const g = (await t.call(s.tok.admin, 'GET', '/api/backups')).body;
    assert.equal(g.settings.enabled, false);
    assert.equal(g.files.length, 2);
    assert.equal(g.last.ok, true);
    assert.ok((await t.call(s.tok.admin, 'GET', '/api/audit?action=backup.create')).body.rows.length >= 1);
  } finally { await t.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('복원 스크립트', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dvc-rs-'));
  try {
    const live = path.join(dir, 'dvc.db');
    const a = openDb(live);
    a.prepare("INSERT INTO corporations (code, name, created_at, updated_at) VALUES ('OLD', 'old', 1, 1)").run();
    const bdir = path.join(dir, 'bk'); bindBackupDir(a, bdir);
    const snap = path.join(bdir, backupNow(a, { at: Date.parse('2026-12-02T00:00:00Z') }).name);
    a.prepare("INSERT INTO corporations (code, name, created_at, updated_at) VALUES ('NEW', 'new', 1, 1)").run();
    a.close();

    const run = (args, env = {}) => {
      try { return { code: 0, out: execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(here, '../scripts/restore.js'), ...args], { env: { ...process.env, DB_FILE: live, PORT: '1', ...env }, encoding: 'utf8', stdio: 'pipe' }) }; } catch (e) { return { code: e.status, out: String(e.stderr) }; }
    };
    const bad = path.join(dir, 'bad.db'); fs.writeFileSync(bad, 'not a database');
    assert.notEqual(run([bad]).code, 0);
    const r = run([snap]);
    assert.equal(r.code, 0, r.out);
    const after = new DatabaseSync(live, { readOnly: true });
    assert.deepEqual(after.prepare('SELECT code FROM corporations ORDER BY code').all().map((x) => x.code), ['OLD']);
    after.close();
    const kept = fs.readdirSync(dir).find((n) => n.startsWith('dvc.db.before-restore-') && !n.endsWith('-wal') && !n.endsWith('-shm'));
    const k = new DatabaseSync(path.join(dir, kept), { readOnly: true });
    assert.deepEqual(k.prepare('SELECT code FROM corporations ORDER BY code').all().map((x) => x.code), ['NEW', 'OLD']);
    k.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
