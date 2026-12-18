// PowerCLI 초안 도우미 — 포탈은 vCenter 에 아무것도 보내지 않고, 운영자가 복사해 확인하며 실행할 초안만 만든다.
//   이름에 따옴표·와일드카드(* ? [ ])·제어 문자가 있으면 그 줄은 만들지 않는다(Get-VM -Name 은 와일드카드를 해석해 엉뚱한 VM 을 집을 수 있다).
//   주석 줄에 넣는 이름은 제어 문자를 지운다(줄바꿈으로 주석을 벗어나 명령 줄이 되지 않게).
export const SAFE_NAME = /^[\p{L}\p{N} _.()-]{1,80}$/u;
export const safeName = (s) => typeof s === 'string' && SAFE_NAME.test(s);
export const psq = (s) => `'${s}'`;
export const psComment = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').slice(0, 120);
