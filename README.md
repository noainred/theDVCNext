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
npm start         # http://localhost:8080 — 같은 네트워크의 다른 PC·휴대폰은 콘솔에 나오는 http://<이 PC IP>:8080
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

환경 변수: `PORT`(8080) · `HOST`(비우면 모든 네트워크에서 받음 · 이 PC 에서만 열려면 `127.0.0.1`) · `DB_FILE`(`server/data/dvc.db`) · `WEB_DIST` · `SECURE_COOKIE=1`(HTTPS 뒤에서) · `INIT_ADMIN_PASSWORD` · `DVC_SECRET_KEY`(base64 32바이트 — 없으면 DB 옆 `secret.key` 를 만들어 OTP 비밀·웹훅 주소 암호화에 씁니다. DB 와 따로 보관).

## 다른 PC·휴대폰에서 접속(같은 네트워크)

서버는 기본으로 모든 네트워크에서 받습니다. `npm start` 를 하면 콘솔에 접속 주소가 나옵니다.

```
[server] 접속 주소: http://localhost:8080  ·  http://192.168.0.10:8080  (db: …)
```

1. 같은 공유기·사내망에 있는 기기의 브라우저에서 `http://192.168.0.10:8080` 처럼 **localhost 가 아닌 주소**로 엽니다.
   주소는 콘솔 말고도 Windows `ipconfig`(IPv4 주소) · macOS `ipconfig getifaddr en0` · Linux `hostname -I` 로 볼 수 있습니다.
2. 안 열리면 대개 **서버 PC 의 방화벽**입니다.
   - Windows: 처음 실행할 때 뜨는 'Windows 보안 경고' 에서 **개인 네트워크** 허용. 놓쳤으면 관리자 PowerShell 에서
     `New-NetFirewallRule -DisplayName "theDVCNext 8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private`
   - macOS: '들어오는 연결 허용' 묻는 창에서 허용(시스템 설정 › 네트워크 › 방화벽).
   - Rocky·RHEL: `sudo firewall-cmd --add-port=8080/tcp --permanent && sudo firewall-cmd --reload`
3. **WSL2** 안에서 띄웠다면 기본(NAT)으로는 다른 기기에서 닿지 않습니다. Windows 11 22H2 이상이면 `%UserProfile%\.wslconfig` 의
   `[wsl2]` 에 `networkingMode=mirrored` 를 넣고 `wsl --shutdown` 뒤 다시 실행합니다(Hyper-V 방화벽도 열어야 할 수 있습니다 —
   [Microsoft 문서](https://learn.microsoft.com/windows/wsl/networking)). 그 밖에는 문서의 `netsh interface portproxy` 방법을 씁니다.
4. 공유기의 '게스트 Wi-Fi'·'AP 격리' 는 기기끼리 통신을 막습니다 — 같은 일반 네트워크에 붙입니다.

주의
- **`SECURE_COOKIE=1` 은 https 로 접속할 때만** 켭니다. http 주소로 열면 브라우저가 로그인 쿠키를 저장하지 않아 로그인이 유지되지 않습니다.
- http 는 비밀번호가 망 안에서 평문으로 오갑니다. 믿을 수 있는 망에서만 쓰고, 운영은 https(리버스 프록시) 뒤에 둡니다.
- 이 PC 에서만 열려면 `HOST=127.0.0.1 npm start`.
- 개발 서버(`npm --prefix web run dev`)는 Vite 기본값대로 이 PC 에서만 열립니다. 다른 기기에서 봐야 하면 `npm --prefix web run dev -- --host`.

## 인터넷(사내망 밖)에서 접속하려면

포트 개방·호스팅은 보안과 비용이 걸린 선택이라 기본으로 켜 두지 않았습니다. 하기 전에 반드시:

- **README 의 데모 계정 비밀번호는 공개돼 있습니다.** 인터넷에 열 서버는 데모 DB 를 쓰지 말고 새 DB 에서 `INIT_ADMIN_PASSWORD` 로 시작하거나,
  모든 계정 비밀번호를 바꾸고 관리 › 보안에서 관리자 역할의 OTP 를 의무로 합니다.
- **https 로만** 열고 `SECURE_COOKIE=1` 을 켭니다(Caddy·nginx 같은 리버스 프록시나 터널이 인증서를 맡게 하고, 포탈은 `HOST=127.0.0.1`).
- 로그인 잠금은 사용자 이름 기준(5번 실패 → 5분)이라, 공개 주소에서는 남이 관리자 계정을 일부러 잠글 수 있습니다.

방법(가벼운 순)
- **VPN(예: Tailscale)** — 포트를 열지 않고, 초대한 기기만 사설 주소로 접속합니다. 가장 안전합니다.
- **터널(예: Cloudflare Tunnel)** — 포트를 열지 않고 https 공개 주소를 받습니다. 앞에 접근 제어(Cloudflare Access 등)를 붙이지 않으면 누구나 로그인 화면까지 옵니다.
- **공유기 포트 포워딩** — 직접 https 와 인증서를 갖춰야 하고 인터넷 전체에서 스캔·로그인 시도를 받습니다. 권하지 않습니다.
- **클라우드 VM** — 월 비용이 들고, 위 https·계정 조치를 같은 방식으로 합니다.

## 검증

```bash
npm run verify    # 서버 단위 테스트(node:test) + 웹 빌드
```
