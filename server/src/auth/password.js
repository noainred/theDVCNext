// 비밀번호 해시 — scrypt(salt 16B, N=16384). 비교는 timingSafeEqual.
import crypto from 'node:crypto';

const KEYLEN = 64;

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const dk = crypto.scryptSync(String(plain), salt, KEYLEN);
  return `scrypt$${salt.toString('base64')}$${dk.toString('base64')}`;
}

export function verifyPassword(plain, stored) {
  if (typeof stored !== 'string') return false;
  const [kind, saltB64, dkB64] = stored.split('$');
  if (kind !== 'scrypt' || !saltB64 || !dkB64) return false;
  const expected = Buffer.from(dkB64, 'base64');
  const actual = crypto.scryptSync(String(plain), Buffer.from(saltB64, 'base64'), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/** 중앙 정책: 최소 10자, 영문·숫자 포함. */
export function passwordProblem(plain) {
  if (typeof plain !== 'string' || plain.length < 10) return '비밀번호는 10자 이상이어야 합니다.';
  if (plain.length > 256) return '비밀번호가 너무 깁니다.';
  if (!/[A-Za-z]/.test(plain) || !/[0-9]/.test(plain)) return '비밀번호에는 영문과 숫자가 모두 있어야 합니다.';
  return null;
}
