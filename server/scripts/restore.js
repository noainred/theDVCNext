// DB 복원 — 서버를 멈춘 뒤 실행한다. 백업 파일의 무결성을 먼저 검사하고, 지금 DB 는 옆에 *.before-restore-<시각> 으로 남긴다.
//   사용: DB_FILE=./data/dvc.db node server/scripts/restore.js <백업 파일 경로>
//   암호화된 비밀(OTP·웹훅 주소·벤더 자격증명)을 풀려면 백업을 만든 서버와 같은 키(DVC_SECRET_KEY 또는 secret.key)가 필요하다.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { checkFile } from '../src/backup/backup.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = process.argv[2];
if (!src) { console.error('사용: DB_FILE=… node server/scripts/restore.js <백업 파일>'); process.exit(2); }
const dbFile = path.resolve(process.env.DB_FILE || path.resolve(here, '../data/dvc.db'));
if (!fs.existsSync(src)) { console.error(`백업 파일이 없습니다: ${src}`); process.exit(1); }

// 서버가 떠 있으면 복원하지 않는다(PORT 로 확인 — 다른 포트로 띄웠으면 PORT 를 같이 주세요).
const port = Number(process.env.PORT) || 8080;
const busy = await new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' }, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
  s.setTimeout(1000, () => { s.destroy(); resolve(false); });
});
if (busy && process.env.FORCE !== '1') { console.error(`127.0.0.1:${port} 에서 서버가 응답합니다. 서버를 멈춘 뒤 다시 실행하세요(다른 프로그램이면 FORCE=1).`); process.exit(1); }

const problem = checkFile(src);
if (problem) { console.error(`백업 파일 검사 실패: ${problem}`); process.exit(1); }

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
if (fs.existsSync(dbFile)) {
  const keep = `${dbFile}.before-restore-${stamp}`;
  try {
    // WAL 에만 있는 내용까지 담기도록 SQLite 로 열어 스냅샷을 뜬다.
    const cur = new DatabaseSync(dbFile);
    cur.prepare('VACUUM INTO ?').run(keep);
    cur.close();
  } catch (e) {
    // 지금 DB 가 깨져 열리지 않으면 파일 그대로(-wal·-shm 포함) 복사해 둔다.
    console.error(`지금 DB 를 열지 못해 파일째 남깁니다(${e.message}).`);
    for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(dbFile + ext)) fs.copyFileSync(dbFile + ext, keep + ext);
  }
  console.log(`지금 DB 를 남겼습니다: ${keep}`);
}
for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true }); // 옛 WAL 이 복원본 위에 다시 적용되지 않게
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
fs.copyFileSync(src, dbFile);
fs.chmodSync(dbFile, 0o600);
console.log(`복원했습니다: ${src} → ${dbFile}. 서버를 다시 시작하세요.`);
