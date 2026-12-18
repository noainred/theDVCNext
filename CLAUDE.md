# CLAUDE.md

법인 분산 등록 · 중앙 관리형 글로벌 인프라 운영 포탈. 구조는 `docs/ARCHITECTURE.md`.

- 검증: `npm run verify` (서버 `node:test` + 웹 빌드). 핵심 로직을 바꾸면 `server/test/` 에 테스트를 더한다.
- 권한 판정은 `server/src/auth/access.js` 하나에서만 한다. 라우트에서 역할 문자열을 직접 비교하지 않는다.
- 법인 장비 쓰기는 그 법인 소속(corp_admin·corp_operator)만 — 중앙 역할로 쓰기를 열지 않는다. 사용자 관리는 central_admin 만.
- 조회 범위 밖 법인은 404, 조회는 되나 쓰기 불가는 403.
- 다건 DB 쓰기는 `tx()` 로 묶는다. 입력은 `validate.js` 도우미로 검증하고 알 수 없는 필드는 버린다.
- 사용자 응답·문서는 한국어. 참고 저장소 `noainred/The.DVC` 는 읽기 전용이다.
