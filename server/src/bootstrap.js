// 첫 기동 — 사용자가 한 명도 없으면 중앙 관리자(admin)를 만든다.
// 비밀번호는 INIT_ADMIN_PASSWORD 가 있으면 그것을, 없으면 무작위로 만들어 콘솔에 한 번만 보여 준다.
import crypto from 'node:crypto';
import { hashPassword, passwordProblem } from './auth/password.js';
import { now } from './db.js';

export function ensureInitialAdmin(db, env = process.env, log = console.log) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (n > 0) return null;
  let password = env.INIT_ADMIN_PASSWORD;
  if (password && passwordProblem(password)) throw new Error(`INIT_ADMIN_PASSWORD: ${passwordProblem(password)}`);
  const generated = !password;
  if (generated) password = `${crypto.randomBytes(12).toString('base64url')}9a`;
  const t = now();
  db.prepare("INSERT INTO users (username, display_name, password_hash, global_role, created_at, updated_at) VALUES ('admin', '중앙 관리자', ?, 'central_admin', ?, ?)")
    .run(hashPassword(password), t, t);
  log(generated
    ? `[bootstrap] 중앙 관리자 'admin' 을 만들었습니다. 초기 비밀번호: ${password}  (로그인 후 바로 바꾸세요)`
    : "[bootstrap] 중앙 관리자 'admin' 을 INIT_ADMIN_PASSWORD 로 만들었습니다.");
  return { username: 'admin', generated };
}
