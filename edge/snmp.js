// SNMP v2c 수집기 — UPS·방화벽·일반 스위치·리눅스/윈도 서버처럼 전용 API 가 없는 장비용. Node 내장 모듈(dgram)만 쓴다.
//
//   읽는 것(표준 MIB 만 — 벤더 MIB 는 읽지 않는다)
//     SNMPv2-MIB      sysDescr.0 · sysUpTime.0 · sysName.0                    (응답 여부 = 상태, 업타임이 줄면 재부팅)
//     HOST-RESOURCES  hrProcessorLoad(1.3.6.1.2.1.25.3.3.1.2)                → CPU = 코어 평균
//                     hrStorageTable(type·allocationUnits·size·used)          → 메모리 = hrStorageRam, 디스크 = 고정 디스크 중 가장 찬 것
//     IF-MIB          ifAdminStatus·ifOperStatus                              → 관리자가 켠 포트 중 up/down 수
//   규칙: v2c 커뮤니티는 엣지 파일(SNMP_FILE)에만 둔다 · 요청마다 시한, 한 번만 다시 시도 · 응답 크기·행 수·요청 수 상한 ·
//         못 읽은 값은 null(0 이 아니다). v2c 는 커뮤니티가 틀려도 응답이 없으므로 '인증 실패' 와 '응답 없음' 을 구별할 수 없다.
//   실제 장비로는 시험하지 않았다(RFC 3416·1213·2790·2863 기준, 시험은 같은 BER 로 만든 가짜 에이전트).
import dgram from 'node:dgram';

const T = { INT: 0x02, OCTETS: 0x04, NULL: 0x05, OID: 0x06, SEQ: 0x30, IP: 0x40, COUNTER32: 0x41, GAUGE32: 0x42, TIMETICKS: 0x43, OPAQUE: 0x44, COUNTER64: 0x46,
  NO_SUCH_OBJECT: 0x80, NO_SUCH_INSTANCE: 0x81, END_OF_MIB: 0x82 };
export const PDU = { GET: 0xa0, GETNEXT: 0xa1, RESPONSE: 0xa2, GETBULK: 0xa5 };
export const OIDS = {
  sysDescr: '1.3.6.1.2.1.1.1.0', sysUpTime: '1.3.6.1.2.1.1.3.0', sysName: '1.3.6.1.2.1.1.5.0',
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2',
  hrStorageType: '1.3.6.1.2.1.25.2.3.1.2', hrStorageUnits: '1.3.6.1.2.1.25.2.3.1.4', hrStorageSize: '1.3.6.1.2.1.25.2.3.1.5', hrStorageUsed: '1.3.6.1.2.1.25.2.3.1.6',
  hrStorageRam: '1.3.6.1.2.1.25.2.1.2', hrStorageFixedDisk: '1.3.6.1.2.1.25.2.1.4',
  ifAdminStatus: '1.3.6.1.2.1.2.2.1.7', ifOperStatus: '1.3.6.1.2.1.2.2.1.8',
};
const MAX_MSG = 65507;
const MAX_ROWS = 2000;
const MAX_REQUESTS = 60;

// ── BER ──────────────────────────────────────────────────────────
function lenBytes(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
export const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), lenBytes(body.length), body]);
export function encInt(n, tag = T.INT) {
  const b = [];
  let x = BigInt(n);
  for (;;) {
    b.unshift(Number(x & 0xffn));
    const rest = x >> 8n;
    if ((rest === 0n && !(b[0] & 0x80)) || (rest === -1n && (b[0] & 0x80))) break;
    x = rest;
  }
  return tlv(tag, Buffer.from(b));
}
export function encOid(oid) {
  const p = oid.split('.').map(Number);
  if (p.length < 2 || p.some((x) => !Number.isSafeInteger(x) || x < 0)) throw new Error(`OID 형식 오류: ${oid}`);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const s = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) s.unshift((x & 0x7f) | 0x80);
    out.push(...s);
  }
  return tlv(T.OID, Buffer.from(out));
}
const seq = (...parts) => tlv(T.SEQ, Buffer.concat(parts));

/** 요청 메시지 — GETBULK 는 errorStatus 자리에 nonRepeaters, errorIndex 자리에 maxRepetitions. */
export function encodeRequest({ community, pduType, requestId, oids, nonRepeaters = 0, maxRepetitions = 0 }) {
  const vbs = seq(...oids.map((o) => seq(encOid(o), tlv(T.NULL, Buffer.alloc(0)))));
  const pdu = tlv(pduType, Buffer.concat([encInt(requestId), encInt(pduType === PDU.GETBULK ? nonRepeaters : 0), encInt(pduType === PDU.GETBULK ? maxRepetitions : 0), vbs]));
  return seq(encInt(1), tlv(T.OCTETS, Buffer.from(String(community), 'utf8')), pdu);
}

/** 가짜 에이전트·시험용: 응답 메시지 만들기. varbinds: [[oid, {type, value}]] */
export function encodeResponse({ community, requestId, errorStatus = 0, errorIndex = 0, varbinds }) {
  const val = (v) => {
    if (v.type === 'int') return encInt(v.value);
    if (v.type === 'str') return tlv(T.OCTETS, Buffer.from(v.value, 'utf8'));
    if (v.type === 'timeticks') return encInt(v.value, T.TIMETICKS);
    if (v.type === 'gauge') return encInt(v.value, T.GAUGE32);
    if (v.type === 'counter64') return encInt(v.value, T.COUNTER64);
    if (v.type === 'oid') return encOid(v.value);
    if (v.type === 'endOfMibView') return tlv(T.END_OF_MIB, Buffer.alloc(0));
    if (v.type === 'noSuchObject') return tlv(T.NO_SUCH_OBJECT, Buffer.alloc(0));
    return tlv(T.NULL, Buffer.alloc(0));
  };
  const vbs = seq(...varbinds.map(([o, v]) => seq(encOid(o), val(v))));
  return seq(encInt(1), tlv(T.OCTETS, Buffer.from(community, 'utf8')), tlv(PDU.RESPONSE, Buffer.concat([encInt(requestId), encInt(errorStatus), encInt(errorIndex), vbs])));
}

function readTlv(buf, pos) {
  if (pos + 2 > buf.length) throw new Error('BER: 잘린 메시지');
  const tag = buf[pos];
  let len = buf[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 3 || p + n > buf.length) throw new Error('BER: 길이 형식 오류');
    len = 0;
    for (let i = 0; i < n; i += 1) len = len * 256 + buf[p + i];
    p += n;
  }
  if (p + len > buf.length) throw new Error('BER: 길이가 메시지를 넘음');
  return { tag, start: p, end: p + len, next: p + len };
}
function decInt(buf, s, e, signed = true) {
  if (e - s > 9) throw new Error('BER: 정수가 너무 김');
  let x = 0n;
  for (let i = s; i < e; i += 1) x = (x << 8n) | BigInt(buf[i]);
  if (signed && e > s && buf[s] & 0x80) x -= 1n << BigInt(8 * (e - s));
  return x;
}
function decOid(buf, s, e) {
  if (e <= s || e - s > 128) throw new Error('BER: OID 형식 오류');
  const first = buf[s];
  const out = [Math.min(2, Math.floor(first / 40)), first - 40 * Math.min(2, Math.floor(first / 40))];
  let v = 0;
  for (let i = s + 1; i < e; i += 1) {
    v = v * 128 + (buf[i] & 0x7f);
    if (!(buf[i] & 0x80)) { out.push(v); v = 0; }
  }
  return out.join('.');
}
function decValue(buf, t) {
  switch (t.tag) {
    case T.INT: return Number(decInt(buf, t.start, t.end));
    case T.COUNTER32: case T.GAUGE32: case T.TIMETICKS: return Number(decInt(buf, t.start, t.end, false));
    case T.COUNTER64: return Number(decInt(buf, t.start, t.end, false));
    case T.OCTETS: return buf.subarray(t.start, t.end).toString('utf8');
    case T.OID: return decOid(buf, t.start, t.end);
    case T.IP: return [...buf.subarray(t.start, t.end)].join('.');
    case T.NULL: return null;
    case T.NO_SUCH_OBJECT: case T.NO_SUCH_INSTANCE: return { noSuch: true };
    case T.END_OF_MIB: return { endOfMib: true };
    default: return null;
  }
}

/** 메시지 해독 → { community, pduType, requestId, errorStatus, errorIndex, varbinds:[[oid, value]] } */
export function decodeMessage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > MAX_MSG) throw new Error('BER: 메시지 크기 오류');
  const top = readTlv(buf, 0);
  if (top.tag !== T.SEQ) throw new Error('BER: 최상위가 SEQUENCE 가 아님');
  const ver = readTlv(buf, top.start);
  const com = readTlv(buf, ver.next);
  const pdu = readTlv(buf, com.next);
  const rid = readTlv(buf, pdu.start);
  const es = readTlv(buf, rid.next);
  const ei = readTlv(buf, es.next);
  const vbl = readTlv(buf, ei.next);
  const varbinds = [];
  for (let p = vbl.start; p < vbl.end;) {
    const vb = readTlv(buf, p);
    const o = readTlv(buf, vb.start);
    const v = readTlv(buf, o.next);
    if (o.tag !== T.OID) throw new Error('BER: varbind 이름이 OID 가 아님');
    varbinds.push([decOid(buf, o.start, o.end), decValue(buf, v)]);
    p = vb.next;
    if (varbinds.length > MAX_ROWS) break;
  }
  return {
    version: Number(decInt(buf, ver.start, ver.end)), community: buf.subarray(com.start, com.end).toString('utf8'), pduType: pdu.tag,
    requestId: Number(decInt(buf, rid.start, rid.end)), errorStatus: Number(decInt(buf, es.start, es.end)), errorIndex: Number(decInt(buf, ei.start, ei.end)), varbinds,
  };
}

// ── 전송 ─────────────────────────────────────────────────────────
export class SnmpError extends Error {}

/** 세션 하나 — 소켓 하나로 요청을 차례로 보낸다. */
export function snmpSession({ host, port = 161, community, timeoutMs = 2000, retries = 1 }) {
  const sock = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
  let nextId = Math.floor(Math.random() * 0x3fffffff);
  let requests = 0;
  let pending = null;
  sock.on('message', (msg) => {
    if (!pending) return;
    let m;
    try { m = decodeMessage(msg); } catch { return; } // 깨진 응답은 버리고 시한을 기다린다
    if (m.requestId !== pending.id || m.pduType !== PDU.RESPONSE) return;
    const p = pending; pending = null; clearTimeout(p.timer); p.resolve(m);
  });
  sock.on('error', () => {});
  const once = (buf, id) => new Promise((resolve, reject) => {
    pending = { id, resolve, timer: setTimeout(() => { pending = null; reject(new SnmpError('응답 없음(시한 초과 — 주소·포트·커뮤니티·ACL 확인)')); }, timeoutMs) };
    sock.send(buf, port, host, (err) => { if (err && pending) { clearTimeout(pending.timer); pending = null; reject(new SnmpError(`보내기 실패: ${err.code || err.message}`)); } });
  });
  async function request(pduType, oids, extra = {}) {
    if ((requests += 1) > MAX_REQUESTS) throw new SnmpError('요청 수 상한');
    nextId = (nextId + 1) & 0x7fffffff;
    const buf = encodeRequest({ community, pduType, requestId: nextId, oids, ...extra });
    let last;
    for (let i = 0; i <= retries; i += 1) {
      try {
        const m = await once(buf, nextId);
        if (m.errorStatus) throw new SnmpError(`SNMP 오류 상태 ${m.errorStatus}`);
        return m.varbinds;
      } catch (e) { last = e; if (!(e instanceof SnmpError) || !/응답 없음/.test(e.message)) throw e; }
    }
    throw last;
  }
  return {
    get: (oids) => request(PDU.GET, oids),
    /** 하위 트리 전체 — GETBULK 로 prefix 를 벗어날 때까지. 반환 Map(index → value) */
    async walk(prefix, { maxRepetitions = 25 } = {}) {
      const out = new Map();
      let cur = prefix;
      for (;;) {
        const vbs = await request(PDU.GETBULK, [cur], { nonRepeaters: 0, maxRepetitions });
        if (!vbs.length) return out;
        for (const [oid, v] of vbs) {
          if (!oid.startsWith(`${prefix}.`) || (v && v.endOfMib)) return out;
          out.set(oid.slice(prefix.length + 1), v);
          if (out.size >= MAX_ROWS) return out;
          cur = oid;
        }
      }
    },
    close: () => { try { sock.close(); } catch { /* 이미 닫힘 */ } },
  };
}

// ── 수집 ─────────────────────────────────────────────────────────
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (x) => Math.round(x * 10) / 10;

/** 걸어 온 표들 → 지표. 순수 함수(시험이 직접 부른다). */
export function summarize({ cpuLoads, stType, stUnits, stSize, stUsed, ifAdmin, ifOper }) {
  const loads = [...(cpuLoads?.values() || [])].map(num).filter((x) => x !== null && x >= 0 && x <= 100);
  const cpu = loads.length ? round1(loads.reduce((a, b) => a + b, 0) / loads.length) : null;
  let memory = null; let disk = null;
  for (const [idx, type] of stType || []) {
    const units = num(stUnits?.get(idx)); const size = num(stSize?.get(idx)); const used = num(stUsed?.get(idx));
    if (!units || !size || used === null || used < 0) continue;
    const pct = round1((used / size) * 100);
    if (pct > 100) continue;
    if (type === OIDS.hrStorageRam) memory = memory === null ? pct : Math.max(memory, pct);
    if (type === OIDS.hrStorageFixedDisk) disk = disk === null ? pct : Math.max(disk, pct);
  }
  let ports = null;
  if (ifOper && ifOper.size) {
    ports = { up: 0, down: 0, adminDown: 0 };
    for (const [idx, oper] of ifOper) {
      if (ifAdmin?.get(idx) === 2) { ports.adminDown += 1; continue; }
      if (oper === 1) ports.up += 1; else if (oper === 2 || oper === 7) ports.down += 1; // 7 = lowerLayerDown
    }
  }
  return { cpu, memory, disk, ports };
}

/**
 * 장비 하나 수집. entry: { device, host, port?, community }. 반환 { sysName, sysDescr, uptimeSec, cpu, memory, disk, ports, partial:[] }.
 * 시스템 그룹을 못 읽으면 SnmpError(= 응답 없음). 나머지 표는 못 읽으면 partial.
 */
export async function collectSnmp(entry, { deadlineMs = 20000, timeoutMs = 2000, session = snmpSession } = {}) {
  if (!entry.host || typeof entry.host !== 'string') throw new SnmpError('host 가 없습니다');
  if (typeof entry.community !== 'string' || !entry.community) throw new SnmpError('community 가 없습니다');
  const s = session({ host: entry.host, port: Number(entry.port) || 161, community: entry.community, timeoutMs });
  const deadline = new Promise((_, rej) => { const t = setTimeout(() => rej(new SnmpError('장비 수집 시한 초과')), deadlineMs); t.unref?.(); });
  try {
    return await Promise.race([deadline, (async () => {
      const sys = new Map(await s.get([OIDS.sysDescr, OIDS.sysUpTime, OIDS.sysName]));
      const str = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120) : null);
      const partial = [];
      const tryWalk = async (name, oid) => { try { return await s.walk(oid); } catch { partial.push(name); return null; } };
      const cpuLoads = await tryWalk('cpu', OIDS.hrProcessorLoad);
      const stType = await tryWalk('storage', OIDS.hrStorageType);
      const stUnits = stType?.size ? await tryWalk('storage', OIDS.hrStorageUnits) : null;
      const stSize = stType?.size ? await tryWalk('storage', OIDS.hrStorageSize) : null;
      const stUsed = stType?.size ? await tryWalk('storage', OIDS.hrStorageUsed) : null;
      const ifAdmin = await tryWalk('interfaces', OIDS.ifAdminStatus);
      const ifOper = ifAdmin ? await tryWalk('interfaces', OIDS.ifOperStatus) : null;
      const up = num(sys.get(OIDS.sysUpTime));
      return {
        sysName: str(sys.get(OIDS.sysName)), sysDescr: str(sys.get(OIDS.sysDescr)), uptimeSec: up === null ? null : Math.floor(up / 100),
        ...summarize({ cpuLoads, stType, stUnits, stSize, stUsed, ifAdmin, ifOper }), partial: [...new Set(partial)],
      };
    })()]);
  } finally { s.close(); }
}
