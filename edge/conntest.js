// 수집 연결 시험 — 법인 관리자가 장비 화면에서 요청하면 엣지가 가져가 단계별로 시험하고 결과만 중앙에 보낸다.
//   단계: 주소 → DNS → TCP → TLS → 수집기 로그인(자격증명 파일에 그 장비가 있을 때만, 한 번).
//   원인 분류: config · dns · refused · timeout · network · tls · auth · permission · other.
//   자격증명·응답 본문은 보내지 않는다(단계별 한 줄 요약만). 인증 실패 시 자동 재시도하지 않는다(사람이 누른 한 번만).
import dns from 'node:dns/promises';
import net from 'node:net';
import fs from 'node:fs';
import { parseAddress, probeTcp, probeTls } from './agent.js';
import { collectVcenter } from './vcenter.js';
import { collectRedfish } from './redfish.js';
import { collectStorage } from './storage.js';
import { collectSwitch } from './network.js';

export const CAUSE_KO = {
  config: '설정 없음', dns: '이름 풀이 실패', refused: '연결 거부', timeout: '응답 없음', network: '경로 없음',
  tls: 'TLS·인증서', auth: '인증 실패', permission: '권한 부족', other: '기타',
};

/** 오류 → 원인 분류. 메시지 문자열만 본다(장비 응답 본문은 보지 않는다). */
export function classify(e) {
  const s = `${e?.code || ''} ${e?.name || ''} ${e?.message || e || ''}`.slice(0, 400);
  if (e?.status === 403 || /HTTP 403|NoPermission|권한/i.test(s)) return 'permission';
  if (e?.authFailed || /인증 실패|HTTP 401|InvalidLogin|unauthori[sz]ed/i.test(s)) return 'auth';
  if (/ENOTFOUND|EAI_AGAIN|EAI_NONAME/.test(s)) return 'dns';
  if (/ECONNREFUSED/.test(s)) return 'refused';
  if (/EHOSTUNREACH|ENETUNREACH/.test(s)) return 'network';
  if (/CERT|certificate|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO|ERR_TLS|ERR_SSL|EPROTO|altname/i.test(s)) return 'tls';
  if (/ETIMEDOUT|TimeoutError|timeout|응답 없음|시한/i.test(s)) return 'timeout';
  return 'other';
}

const SOURCES = [
  ['VCENTERS_FILE', 'vCenter', (c, o) => collectVcenter(c, o), (r) => `로그인·조회 성공 — 호스트 ${r.hostCount}대, VM ${r.vms}대`],
  ['REDFISH_FILE', 'BMC(Redfish)', (c, o) => collectRedfish(c, { ...o, readFile: (f) => fs.readFileSync(f) }), (r) => `로그인·조회 성공 — 하드웨어 ${r.health || '?'}`],
  ['STORAGE_FILE', '스토리지', (c, o) => collectStorage(c, { ...o, readFile: (f) => fs.readFileSync(f) }), () => '로그인·조회 성공'],
  ['NETWORK_FILE', '스위치', (c, o) => collectSwitch(c, { ...o, readFile: (f) => fs.readFileSync(f) }), (r) => `로그인·조회 성공${r?.ports ? ` — 포트 ${r.ports.length}개` : ''}`],
];

function findCred(env, name) {
  for (const [key, label, run, ok] of SOURCES) {
    if (!env[key]) continue;
    try {
      const list = JSON.parse(fs.readFileSync(env[key], 'utf8'));
      const c = Array.isArray(list) ? list.find((x) => x && x.device === name) : null;
      if (c) return { label, conf: c, run, ok };
    } catch { /* 파일을 못 읽으면 그 출처는 건너뛴다(내용은 찍지 않는다) */ }
  }
  return null;
}

const step = (name, status, detail, ms = null, cause = '') => ({ step: name, status, detail: String(detail).slice(0, 200), ms, cause });

/** 장비 하나를 시험한다 → { steps, cause } (cause = 첫 실패 단계의 원인, 없으면 ''). */
export async function runConnTest(device, { env = process.env, timeoutMs = 5000, deadlineMs = 30000, deps = {} } = {}) {
  const lookup = deps.lookup || ((h) => dns.lookup(h));
  const tcp = deps.probeTcp || probeTcp;
  const tlsProbe = deps.probeTls || probeTls;
  const cred = (deps.findCred || findCred)(env, device.name);
  const steps = [];
  const fail = (s) => { steps.push(s); return { steps, cause: s.cause }; };

  const urlAddr = cred?.conf?.url;
  const addr = parseAddress(urlAddr || device.mgmtAddress, Number(env.PROBE_PORT) || 443);
  if (!addr) return fail(step('address', 'fail', '관리 주소가 없거나 형식이 맞지 않습니다', null, 'config'));
  steps.push(step('address', 'ok', `${addr.host}:${addr.port}${urlAddr ? ' (자격증명 파일의 주소)' : ''}`));

  if (net.isIP(addr.host) === 0) {
    const t0 = Date.now();
    try { const r = await lookup(addr.host); steps.push(step('dns', 'ok', `${addr.host} → ${r.address}`, Date.now() - t0)); } catch (e) {
      return fail(step('dns', 'fail', `${addr.host} 이름 풀이 실패(${e.code || '오류'})`, Date.now() - t0, 'dns'));
    }
  } else steps.push(step('dns', 'skip', 'IP 주소 — 이름 풀이 없음'));

  const t1 = Date.now();
  const tr = await tcp(addr, timeoutMs);
  if (tr.state !== 'up') return fail(step('tcp', 'fail', tr.detail, Date.now() - t1, classify({ message: tr.detail })));
  steps.push(step('tcp', 'ok', tr.detail)); // 연결 시간은 detail 에 이미 있다

  const t2 = Date.now();
  const tl = await tlsProbe(addr, timeoutMs);
  if (tl.error) steps.push(step('tls', 'warn', `${tl.error} — TLS 서비스가 아닐 수 있습니다`, Date.now() - t2, ''));
  else {
    const days = tl.notAfter ? Math.floor((tl.notAfter - Date.now()) / 86400000) : null;
    const notes = [`${tl.protocol || 'TLS'}`, tl.trusted ? '신뢰됨' : `신뢰 안 됨(${tl.authError || '알 수 없음'})`, days === null ? '만료일 모름' : days < 0 ? `인증서 만료 ${-days}일 지남` : `만료까지 ${days}일`];
    const bad = days !== null && days < 0;
    steps.push(step('tls', bad || !tl.trusted ? 'warn' : 'ok', notes.join(' · '), tl.handshakeMs ?? Date.now() - t2, bad ? 'tls' : ''));
  }

  if (!cred) {
    steps.push(step('login', 'skip', '자격증명 파일(VCENTERS·REDFISH·STORAGE·NETWORK)에 이 장비가 없어 TCP·TLS 까지만 시험했습니다'));
    return { steps, cause: '' };
  }
  const t3 = Date.now();
  try {
    const r = await cred.run(cred.conf, { deadlineMs });
    steps.push(step('login', 'ok', `${cred.label} ${cred.ok(r)}`, Date.now() - t3));
    return { steps, cause: '' };
  } catch (e) {
    const cause = classify(e);
    return fail(step('login', 'fail', `${cred.label}: ${String(e.message || e).slice(0, 160)}`, Date.now() - t3, cause));
  }
}
