// 서비스 점검(HTTP) — 중앙에서 받은 점검 목록의 URL 에 GET 을 보내 응답 코드·응답 시간·키워드 포함 여부를 잰다.
//
//   · 리디렉션은 따라가지 않는다(3xx 도 그대로 응답 코드로 보고 — 기대 코드 판정은 중앙이 한다).
//   · TLS 인증서는 기본 검증한다. 점검에 tlsVerify:false 가 있으면 그 점검만 검증을 끈다(사내 자체 서명 서비스).
//   · 본문은 키워드가 있을 때만 앞 256KB 까지 읽고, 결과에는 '있음/없음' 만 싣는다(본문은 중앙으로 보내지 않는다).
//   · 시한(timeoutMs)이 지나면 연결을 끊고 오류로 보고한다.
// 판정(성공·실패)은 중앙이 기대 코드·키워드로 한다 — 엣지는 관측값만 보낸다.
import http from 'node:http';
import https from 'node:https';

export const MAX_BODY = 256 * 1024;
const ERR_KO = {
  ECONNREFUSED: '연결 거부', ECONNRESET: '연결 끊김', ENOTFOUND: '이름을 찾지 못함', EAI_AGAIN: '이름 조회 실패', EHOSTUNREACH: '호스트 도달 불가',
  ENETUNREACH: '네트워크 도달 불가', ETIMEDOUT: '시간 초과', CERT_HAS_EXPIRED: '인증서 만료', DEPTH_ZERO_SELF_SIGNED_CERT: '자체 서명 인증서',
  SELF_SIGNED_CERT_IN_CHAIN: '자체 서명 인증서(체인)', UNABLE_TO_VERIFY_LEAF_SIGNATURE: '인증서 검증 실패', ERR_TLS_CERT_ALTNAME_INVALID: '인증서 이름 불일치',
};

/** 점검 1건 → { id, status, ms, error, keywordFound }. 던지지 않는다. */
export function runCheck(c, { request } = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let req;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ id: c.id, ms: Date.now() - started, ...r }); };
    let u;
    try { u = new URL(c.url); } catch { return finish({ status: null, error: '주소 형식 오류', keywordFound: null }); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return finish({ status: null, error: 'http·https 만 점검합니다', keywordFound: null });
    const mod = request || (u.protocol === 'https:' ? https.request : http.request);
    timer = setTimeout(() => { finish({ status: null, error: `시간 초과(${c.timeoutMs}ms)`, keywordFound: null }); req?.destroy(); }, c.timeoutMs);
    try {
      req = mod(u, { method: 'GET', headers: { 'user-agent': 'dvc-edge-check/1', accept: '*/*' }, rejectUnauthorized: c.tlsVerify !== false }, (res) => {
        const status = res.statusCode;
        if (!c.keyword) { res.resume(); finish({ status, error: '', keywordFound: null }); req.destroy(); return; }
        const chunks = []; let size = 0;
        const end = () => {
          const body = Buffer.concat(chunks).toString('utf8');
          finish({ status, error: '', keywordFound: body.includes(c.keyword) });
          req.destroy();
        };
        res.on('data', (b) => { if (size >= MAX_BODY) return; chunks.push(b.subarray(0, MAX_BODY - size)); size += b.length; if (size >= MAX_BODY) end(); });
        res.on('end', end);
        res.on('error', (e) => finish({ status, error: errText(e), keywordFound: null }));
      });
      req.on('error', (e) => finish({ status: null, error: errText(e), keywordFound: null }));
      req.end();
    } catch (e) { finish({ status: null, error: errText(e), keywordFound: null }); }
  });
}

const errText = (e) => (ERR_KO[e?.code] ? `${ERR_KO[e.code]} (${e.code})` : String(e?.message || e)).slice(0, 200);

/** 점검 목록 전부 — 동시 n 개. 결과 배열. */
export async function runChecks(checks, { concurrency = 16, request } = {}) {
  const list = Array.isArray(checks) ? checks : [];
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await runCheck(list[k], { request }); }
  }));
  return out;
}
