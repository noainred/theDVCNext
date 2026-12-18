// 서버 키(secret.key·DVC_SECRET_KEY)를 잃어 OTP 비밀을 풀 수 없을 때, 서버 콘솔에서 한 사용자의 OTP 를 초기화한다.
//   사용: DB_FILE=./data/dvc.db node server/scripts/otp-reset.js <사용자명>
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, now } from '../src/db.js';
import { revokeUserSessions } from '../src/auth/session.js';
import { audit } from '../src/audit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const username = process.argv[2];
if (!username) { console.error('사용: node server/scripts/otp-reset.js <사용자명>'); process.exit(2); }
const db = openDb(process.env.DB_FILE || path.resolve(here, '../data/dvc.db'));
const u = db.prepare('SELECT id, username FROM users WHERE username = ? COLLATE NOCASE').get(username);
if (!u) { console.error(`사용자 ${username} 가 없습니다.`); process.exit(1); }
db.prepare('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, totp_pending_enc = NULL, totp_last_step = NULL, updated_at = ? WHERE id = ?').run(now(), u.id);
revokeUserSessions(db, u.id);
audit(db, null, 'user.otp_reset', { target: u.username, detail: { by: 'console' } });
console.log(`${u.username} 의 OTP 를 초기화했습니다.`);
