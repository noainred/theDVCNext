// syslog 수신(엣지 로컬) — 스위치·서버가 보내는 syslog(UDP)를 받아 장비별로 심각도 수와 '패턴'(숫자·주소를 가린 문장)만 모은다.
//   원문은 엣지 밖으로 보내지 않는다 — 보고에는 { counts[0..7], patterns:[{ p, sev, n }] } 만 싣는다(패턴은 숫자·IP·MAC·16진수를 * 로 가림).
//   장비 찾기: 보낸 주소 = 장비 관리 주소, 또는 메시지의 호스트 이름 = 장비 이름. 못 찾은 것은 버리고 수만 센다(콘솔).
//   형식: RFC 3164(<PRI>Mmm dd hh:mm:ss host tag: msg) · RFC 5424(<PRI>1 TS host app procid msgid SD msg). 길이는 2048 바이트에서 자른다.
//   켜기: SYSLOG_PORT(예 5514 — 514 는 root 권한 필요). SYSLOG_BIND(기본 0.0.0.0).
import dgram from 'node:dgram';
import { parseAddress } from './agent.js';

const MAX_LEN = 2048;
const MAX_PATTERNS_PER_DEVICE = 200; // 한 보고 주기 안 장비당 패턴 종류 상한(넘치면 '기타' 로 센다)
export const SEV_KO = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];

/** 한 줄 → { sev, host, msg } | null. 선형 정규식만 쓴다(길이를 먼저 자른다). */
export function parseSyslog(raw) {
  const s = String(raw).slice(0, MAX_LEN).replace(/[\r\n]+$/, '');
  const m = /^<(\d{1,3})>/.exec(s);
  if (!m) return null;
  const pri = Number(m[1]);
  if (pri > 191) return null;
  const sev = pri % 8;
  let rest = s.slice(m[0].length);
  let host = ''; let msg = rest;
  const v5 = /^1 (\S+) (\S+) (\S+) (\S+) (\S+) /.exec(rest);
  if (v5) {
    host = v5[2] === '-' ? '' : v5[2];
    rest = rest.slice(v5[0].length);
    // 구조화 데이터: '-' 또는 [..] 묶음들
    if (rest.startsWith('-')) rest = rest.slice(1);
    else { let depth = 0; let i = 0; for (; i < rest.length; i += 1) { const c = rest[i]; if (c === '[') depth += 1; else if (c === ']') { depth -= 1; if (depth === 0 && rest[i + 1] !== '[') { i += 1; break; } } } rest = rest.slice(i); }
    msg = rest.replace(/^ /, '').replace(/^\uFEFF/, '');
  } else {
    const v3 = /^([A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d) (\S+) /.exec(rest);
    if (v3) { host = v3[2]; msg = rest.slice(v3[0].length); }
  }
  return { sev, host: host.slice(0, 255), msg: msg.slice(0, 500) };
}

/** 문장 → 패턴(가변 값 가림). */
export function maskPattern(msg) {
  return String(msg).slice(0, 500)
    .replace(/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '<mac>')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b[0-9a-f]*:[0-9a-f:]{6,}\b/gi, '<ip>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<hex>')
    .replace(/\d+/g, '*')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 160);
}

/** 수신기 — 소켓 없이도(테스트) ingest 로 넣을 수 있다. */
export function createSyslogCollector() {
  const byDevice = new Map(); // name → { counts[8], patterns Map(p → {sev, n}) }
  let byAddr = new Map(); let byName = new Map();
  let unmatched = 0; let received = 0;
  const api = {
    setDevices(devices) {
      byAddr = new Map(); byName = new Map();
      for (const d of devices || []) {
        byName.set(String(d.name).toLowerCase(), d.name);
        const a = parseAddress(d.mgmtAddress, 514);
        if (a) byAddr.set(a.host.toLowerCase(), d.name);
      }
    },
    ingest(raw, fromAddr = '') {
      received += 1;
      const r = parseSyslog(raw);
      if (!r) { unmatched += 1; return false; }
      const from = String(fromAddr).replace(/^::ffff:/, '').toLowerCase();
      const name = byAddr.get(from) || byName.get(r.host.toLowerCase()) || byName.get(r.host.split('.')[0].toLowerCase());
      if (!name) { unmatched += 1; return false; }
      let d = byDevice.get(name);
      if (!d) { d = { counts: [0, 0, 0, 0, 0, 0, 0, 0], patterns: new Map() }; byDevice.set(name, d); }
      d.counts[r.sev] += 1;
      const p = maskPattern(r.msg) || '(빈 메시지)';
      const key = `${r.sev}|${p}`;
      const cur = d.patterns.get(key);
      if (cur) cur.n += 1;
      else if (d.patterns.size < MAX_PATTERNS_PER_DEVICE) d.patterns.set(key, { p, sev: r.sev, n: 1 });
      else { const o = d.patterns.get('other') || { p: '(그 밖의 패턴)', sev: 7, n: 0 }; o.n += 1; d.patterns.set('other', o); }
      return true;
    },
    /** 보고 주기마다 비운다 → { 장비이름: { counts, patterns(심각한 것·많은 것 순 상위 20) } } */
    drain() {
      const out = {};
      for (const [name, d] of byDevice) {
        out[name] = { counts: d.counts, patterns: [...d.patterns.values()].sort((a, b) => a.sev - b.sev || b.n - a.n).slice(0, 20) };
      }
      const stat = { received, unmatched };
      byDevice.clear(); received = 0; unmatched = 0;
      return { logs: out, stat };
    },
  };
  return api;
}

let running = null;
/** 소켓을 한 번만 연다(runOnce 가 매 주기 부른다). 포트가 없으면 null. */
export function ensureSyslogListener(env = process.env) {
  if (running || !env.SYSLOG_PORT) return running;
  const port = Number(env.SYSLOG_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) { console.warn('[edge] SYSLOG_PORT 가 올바르지 않습니다.'); return null; }
  const c = createSyslogCollector();
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, rinfo) => c.ingest(buf.subarray(0, MAX_LEN).toString('utf8'), rinfo.address));
  sock.on('error', (e) => console.error(`[edge] syslog 수신 오류: ${e.code || e.message}`));
  sock.bind(port, env.SYSLOG_BIND || '0.0.0.0', () => console.log(`[edge] syslog 수신 udp/${port}`));
  running = c;
  return c;
}
