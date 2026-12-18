// 저장 비밀 암호화 — AES-256-GCM. DB 파일만 새어 나가도 OTP 비밀이 바로 쓰이지 않게 한다.
// 키: 환경 변수 DVC_SECRET_KEY(base64 32바이트) 우선, 없으면 DB 옆 secret.key(권한 600)를 만들어 쓴다.
// 키를 잃으면 암호문을 풀 수 없다 — OTP 는 server/scripts/otp-reset.js 로 초기화한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'v1:';

export function loadSecretKey(dbFile, env = process.env) {
  if (env.DVC_SECRET_KEY) {
    const k = Buffer.from(env.DVC_SECRET_KEY, 'base64');
    if (k.length !== 32) throw new Error('DVC_SECRET_KEY 는 base64 로 쓴 32바이트여야 합니다.');
    return k;
  }
  const file = path.join(path.dirname(path.resolve(dbFile)), 'secret.key');
  try {
    const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    if (k.length !== 32) throw new Error(`${file} 의 키 길이가 32바이트가 아닙니다.`);
    return k;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, k.toString('base64') + '\n', { mode: 0o600, flag: 'wx' }); // 동시에 만들면 한쪽은 실패한다
  return k;
}

/** aad: 암호문을 다른 행·용도로 옮겨 쓰지 못하게 묶는 문맥(예: 'totp:12'). */
export function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

/** 풀 수 없으면(키가 다름·변조·문맥이 다름) null. */
export function open(key, sealed, aad) {
  if (typeof sealed !== 'string' || !sealed.startsWith(PREFIX)) return null;
  try {
    const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
  } catch {
    return null;
  }
}

// 키는 그 DB 의 암호문을 푸는 짝이다 — DB 객체에 묶어 두고(앱 조립 때 한 번) 주기 작업·라우트가 같은 키를 쓴다.
const KEYS = new WeakMap();
export function bindKey(db, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('키는 32바이트여야 합니다.');
  KEYS.set(db, key);
}
export function keyFor(db) {
  const k = KEYS.get(db);
  if (!k) throw new Error('이 DB 에 묶인 암호화 키가 없습니다(createApp 이 bindKey 를 부른다).');
  return k;
}
