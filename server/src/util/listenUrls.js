// 서버가 뜬 뒤 콘솔에 보여 줄 접속 주소 — 다른 PC·휴대폰에서 칠 주소를 바로 알 수 있게.
//   host 를 주지 않았거나 0.0.0.0·:: 이면 모든 네트워크에서 받으므로 localhost + 이 PC 의 IPv4 주소들.
//   특정 주소만 받게 했으면(HOST=127.0.0.1 등) 그 주소 하나.
//   ifaces 는 os.networkInterfaces() 모양 — 순수 함수로 두어 테스트에서 넣어 볼 수 있게 한다.
const ANY = new Set(['', '0.0.0.0', '::', '[::]']);
const MAX = 8;

const fmtHost = (h) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);

export function listenUrls(port, host, ifaces = {}) {
  const h = String(host ?? '').trim();
  if (!ANY.has(h)) return [`http://${fmtHost(h)}:${port}`];
  const out = [`http://localhost:${port}`];
  for (const list of Object.values(ifaces || {})) {
    for (const a of Array.isArray(list) ? list : []) {
      const fam = a?.family === 4 ? 'IPv4' : a?.family;
      if (fam !== 'IPv4' || a.internal || typeof a.address !== 'string') continue;
      if (a.address.startsWith('169.254.')) continue; // 자동 할당(APIPA) — 다른 기기에서 닿지 않는다
      const u = `http://${a.address}:${port}`;
      if (!out.includes(u) && out.length < MAX) out.push(u);
    }
  }
  return out;
}

// HOST 환경 변수 — 비우면 모든 네트워크(Node 기본과 같음). 공백·스킴·포트를 붙여 넣은 실수는 걸러 시작을 막는다.
export function parseHost(v) {
  const h = String(v ?? '').trim();
  if (!h) return null;
  if (!/^(\[?[0-9a-fA-F:.]+\]?|[A-Za-z0-9.-]{1,253})$/.test(h)) throw new Error(`HOST 값이 주소 모양이 아닙니다: ${h.slice(0, 64)}`);
  return h.replace(/^\[|\]$/g, '');
}
