// TOTP(RFC 6238) — HMAC-SHA1 · 30초 · 6자리. 외부 의존성 없이 node:crypto 로 계산한다.
// 인증 앱(Google Authenticator·Microsoft Authenticator·1Password 등)의 기본값과 같다.
import crypto from 'node:crypto';

export const STEP_SEC = 30;
export const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('base32 문자가 아닙니다.');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newSecret = () => crypto.randomBytes(20); // 160비트(RFC 4226 권장)

/** 주어진 시간 단계(step)의 코드. */
export function hotp(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}

export const stepAt = (ms) => Math.floor(ms / 1000 / STEP_SEC);
export const totp = (secret, ms = Date.now()) => hotp(secret, stepAt(ms));

/**
 * 코드를 확인한다 — 앞뒤 한 단계(±30초)까지 받아 시계 차이를 견딘다.
 * lastStep 이하 단계는 받지 않는다(같은 코드 재사용 차단). 맞으면 그 단계, 아니면 null.
 */
export function verifyTotp(secret, code, ms = Date.now(), lastStep = null) {
  const c = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(c)) return null;
  const cur = stepAt(ms);
  let hit = null;
  for (const s of [cur - 1, cur, cur + 1]) {
    if (lastStep != null && s <= lastStep) continue;
    // 일치해도 반복을 끝까지 돌아 비교 횟수가 결과에 따라 달라지지 않게 한다.
    if (crypto.timingSafeEqual(Buffer.from(hotp(secret, s)), Buffer.from(c)) && hit === null) hit = s;
  }
  return hit;
}

/** 인증 앱 등록용 otpauth URI(QR 이 없어도 이 값을 그대로 붙여 넣거나 비밀 키를 직접 입력할 수 있다). */
export function otpauthUri(secretB32, username, issuer = 'TheDVCNext') {
  const label = encodeURIComponent(`${issuer}:${username}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SEC}`;
}
