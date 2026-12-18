// DB 백업 — SQLite VACUUM INTO 로 일관된 스냅샷을 만들고(쓰기 중에도 안전), 무결성 검사(quick_check)를 통과한 것만 남긴다.
//   위치: BACKUP_DIR(기본 DB 옆 backups/). 이름 dvc-YYYYMMDD-HHMMSS.db. 보관 개수를 넘으면 오래된 것부터 지운다(이 이름 꼴만).
//   백업 파일에는 비밀번호 해시와 암호화된 비밀이 들어 있다 — 웹으로 내려받게 하지 않는다(서버에서 복사).
//   암호문을 풀려면 같은 키(DVC_SECRET_KEY 또는 secret.key)가 필요하다 — 키는 백업에 들어 있지 않으므로 따로 보관한다.
//   복원은 서버를 멈추고 scripts/restore.js 로 한다.
//   VACUUM INTO 는 동기 작업이다 — 수백 MB 면 몇 초 이벤트 루프를 막을 수 있어 기본 하루 한 번만 돈다.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { requireCentralAdmin } from '../auth/access.js';
import { audit } from '../audit.js';
import { now } from '../db.js';
import { wrap, bad, HttpError } from '../validate.js';

export const NAME_RE = /^dvc-\d{8}-\d{6}\.db$/;
export const DEFAULT_BACKUP = Object.freeze({ enabled: true, intervalHours: 24, keep: 7 });
const DIRS = new WeakMap();
export const bindBackupDir = (db, dir) => { if (dir) DIRS.set(db, path.resolve(dir)); };
export const backupDirOf = (db) => DIRS.get(db) || null;

export function getBackupSettings(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'backup'").get();
  if (!row) return { ...DEFAULT_BACKUP };
  try {
    const v = JSON.parse(row.value);
    return {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULT_BACKUP.enabled,
      intervalHours: Number.isInteger(v.intervalHours) && v.intervalHours >= 1 && v.intervalHours <= 168 ? v.intervalHours : DEFAULT_BACKUP.intervalHours,
      keep: Number.isInteger(v.keep) && v.keep >= 1 && v.keep <= 90 ? v.keep : DEFAULT_BACKUP.keep,
    };
  } catch {
    console.error('[backup] 설정을 읽지 못해 기본값을 씁니다.');
    return { ...DEFAULT_BACKUP };
  }
}

export function listBackups(dir) {
  if (!dir) return [];
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return names.filter((n) => NAME_RE.test(n)).map((n) => {
    const st = fs.statSync(path.join(dir, n));
    return { name: n, size: st.size, at: st.mtimeMs };
  }).sort((a, b) => b.name.localeCompare(a.name));
}

const stamp = (at) => new Date(at).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/** 파일 하나를 읽기 전용으로 열어 quick_check — 'ok' 가 아니면 이유 문자열. */
export function checkFile(file) {
  let b;
  try {
    b = new DatabaseSync(file, { readOnly: true });
    const r = b.prepare('PRAGMA quick_check').get();
    const v = r && Object.values(r)[0];
    if (v !== 'ok') return String(v || '검사 실패');
    if (!b.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'devices'").get()) return '포탈 DB 가 아닙니다(devices 표 없음)';
    return null;
  } catch (e) { return String(e.message || e).slice(0, 200); } finally { try { b?.close(); } catch { /* 무시 */ } }
}

let running = false;
/** 지금 백업한다. 반환 { name, size, ms, removed }. */
export function backupNow(db, { at = now(), keep = getBackupSettings(db).keep } = {}) {
  const dir = backupDirOf(db);
  if (!dir) throw new Error('백업 위치가 정해지지 않았습니다.');
  if (running) throw new Error('이미 백업 중입니다.');
  running = true;
  const started = Date.now();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let name = `dvc-${stamp(at)}.db`;
    for (let i = 1; fs.existsSync(path.join(dir, name)); i += 1) name = `dvc-${stamp(at + i * 1000)}.db`; // 같은 초에 두 번
    const final = path.join(dir, name);
    const tmp = `${final}.partial`;
    try { fs.rmSync(tmp, { force: true }); } catch { /* 없음 */ }
    db.prepare('VACUUM INTO ?').run(tmp);
    const problem = checkFile(tmp);
    if (problem) { fs.rmSync(tmp, { force: true }); throw new Error(`무결성 검사 실패: ${problem}`); }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, final);
    const removed = [];
    for (const old of listBackups(dir).slice(keep)) { fs.rmSync(path.join(dir, old.name), { force: true }); removed.push(old.name); }
    return { name, size: fs.statSync(final).size, ms: Date.now() - started, removed };
  } finally { running = false; }
}

/** 주기 작업 — 켜져 있고 가장 최근 백업이 주기보다 오래됐으면 백업한다. 결과를 settings 'backup_status' 에 남긴다. */
export function backupIfDue(db, at = now()) {
  const dir = backupDirOf(db);
  const s = getBackupSettings(db);
  if (!dir || !s.enabled) return null;
  const last = listBackups(dir)[0];
  if (last && at - last.at < s.intervalHours * 3600000) return null;
  return runAndRecord(db, at, 'schedule');
}

function runAndRecord(db, at, by) {
  let status;
  try { const r = backupNow(db, { at }); status = { at, ok: true, by, name: r.name, size: r.size, ms: r.ms }; } catch (e) {
    status = { at, ok: false, by, error: String(e.message || e).slice(0, 200) };
    console.error('[backup] 실패:', status.error);
  }
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('backup_status', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify(status), now());
  return status;
}

function lastStatus(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'backup_status'").get();
  try { return row ? JSON.parse(row.value) : null; } catch { return null; }
}

export function backupRouter(db) {
  const r = express.Router();
  // 백업 목록·설정은 중앙 관리자만(파일 위치·크기도 운영 정보).
  r.get('/backups', requireCentralAdmin, wrap((_req, res) => {
    const dir = backupDirOf(db);
    res.json({ settings: getBackupSettings(db), defaults: DEFAULT_BACKUP, dir, files: listBackups(dir), last: lastStatus(db) });
  }));
  r.put('/settings/backup', requireCentralAdmin, wrap((req, res) => {
    const b = req.body || {};
    if (typeof b.enabled !== 'boolean') throw bad('enabled 는 true/false 입니다.');
    if (!Number.isInteger(b.intervalHours) || b.intervalHours < 1 || b.intervalHours > 168) throw bad('백업 주기는 1~168시간입니다.');
    if (!Number.isInteger(b.keep) || b.keep < 1 || b.keep > 90) throw bad('보관 개수는 1~90개입니다.');
    const value = { enabled: b.enabled, intervalHours: b.intervalHours, keep: b.keep };
    db.prepare(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('backup', ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(JSON.stringify(value), now(), req.user.id);
    audit(db, req.user, 'settings.backup', { detail: value });
    res.json(value);
  }));
  r.post('/backups', requireCentralAdmin, wrap((req, res) => {
    if (!backupDirOf(db)) throw new HttpError(503, 'unavailable', '백업 위치가 정해지지 않았습니다(BACKUP_DIR).');
    const st = runAndRecord(db, now(), 'manual');
    audit(db, req.user, 'backup.create', { target: st.name || '', detail: st.ok ? { size: st.size } : { error: st.error } });
    if (!st.ok) throw new HttpError(500, 'backup_failed', st.error);
    res.status(201).json(st);
  }));
  return r;
}
