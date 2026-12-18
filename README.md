# The DVC Next

전 세계 법인에 분산된 서버·스토리지·네트워크 장비를 **법인이 직접 등록**하고, **중앙이 전 법인 현황을 보며 정책을 내리는** 인프라 운영 포탈입니다.
참고 저장소 `noainred/The.DVC` 는 중앙에서 모든 장비를 등록·관리하는 구조였고, 한 법인에 데이터센터·vCenter 가 여러 개로 늘면서
중앙 등록이 한계에 닿아 구조를 나눴습니다. 설계는 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## 구성

- `server/` — Node 22 + Express + `node:sqlite`. 권한 판정은 `server/src/auth/access.js` 한 곳.
- `web/` — React + Vite. 글로벌 현황 · 법인 작업공간(장비·데이터센터·적용 정책·구성원·감사 로그) · 중앙 관리(법인·사용자·정책·감사 로그).

## 바로 체험하기 (데모 데이터)

필요한 것: **Node.js 22.5 이상**(`node:sqlite` 사용 — `node -v` 로 확인)과 git. 외부 DB 는 필요 없습니다.

```bash
git clone https://github.com/noainred/theDVCNext.git
cd theDVCNext
npm run install:all
npm run build     # 웹 화면 빌드
npm run demo      # 데모 DB 생성(법인 3곳·장비 72대·지난 24시간 지표, 합성 값). DB 가 이미 있으면 멈춥니다.
npm start         # http://localhost:8080
npm run demo:live # (다른 창에서) 1분마다 데모 보고를 보냅니다. 안 켜면 15분 뒤부터 장비가 '보고 끊김' 으로 보입니다.
```

데모 계정(체험용 — 실제 운영에 쓰지 마세요): 중앙 관리자 `admin` / `AdminPass123` ·
법인 관리자 `kr.admin`·`us.admin`·`pl.admin` / `UserPass1234` · 중앙 조회자 `central.viewer` / `UserPass1234`.
데모를 처음부터 다시 만들려면 서버를 끄고 `server/data/dvc.db*` 를 지운 뒤 `npm run demo` 를 다시 실행합니다.
엣지(`edge/`)는 실제 장비가 있을 때만 필요합니다 — 데모는 엣지 보고를 흉내 낸 값입니다.

## 실행

```bash
npm run install:all
npm run build                       # web/dist 생성 → 서버가 함께 서빙
INIT_ADMIN_PASSWORD='ChangeMe12345' npm start   # http://localhost:8080 , 첫 기동 때 중앙 관리자 admin 생성
```

`INIT_ADMIN_PASSWORD` 를 주지 않으면 무작위 비밀번호를 만들어 서버 콘솔에 한 번 출력합니다.
개발 중에는 `npm --prefix server run dev` 와 `npm --prefix web run dev`(Vite 가 `/api` 를 8080 으로 프록시)를 함께 띄웁니다.

환경 변수: `PORT`(8080) · `DB_FILE`(`server/data/dvc.db`) · `WEB_DIST` · `SECURE_COOKIE=1`(HTTPS 뒤에서) · `INIT_ADMIN_PASSWORD` · `DVC_SECRET_KEY`(base64 32바이트 — 없으면 DB 옆 `secret.key` 를 만들어 OTP 비밀·웹훅 주소 암호화에 씁니다. DB 와 따로 보관).

## 검증

```bash
npm run verify    # 서버 단위 테스트(node:test) + 웹 빌드
```
