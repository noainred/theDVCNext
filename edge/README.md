# 법인 엣지 에이전트

법인 네트워크 안에서 돌며 장비 상태를 모아 **중앙에 요약만** 보냅니다. 장비에 직접 붙는 일은 법인 안에서만 일어나고,
중앙은 고지연(800ms+) 구간을 장비 수만큼 왕복하지 않습니다. 의존성 없이 Node 22 만 있으면 됩니다.

## 실행

1. 중앙 포탈에서 중앙 관리자가 **법인 › 운영 › 엣지 › 토큰 발급**으로 토큰(`dvce_…`)을 받습니다. 토큰은 그때 한 번만 보입니다.
2. 법인 쪽 서버에서:

```bash
CENTRAL_URL=https://dvc.example.com AGENT_TOKEN=dvce_xxx node edge/agent.js
```

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `CENTRAL_URL` | (필수) | 중앙 포탈 주소. https 를 쓰세요(사설 CA 는 `NODE_EXTRA_CA_CERTS`) |
| `AGENT_TOKEN` | (필수) | 중앙에서 발급한 토큰 |
| `PROBE_PORT` | 443 | 관리 주소에 포트가 없을 때 TCP 연결을 시도할 포트 |
| `PROBE_TIMEOUT_MS` | 3000 | 장비당 연결 시한 |
| `PROBE_CONCURRENCY` | 32 | 동시에 확인할 장비 수 |
| `METRICS_FILE` | — | `{ "장비이름": { "cpu": 41, "memory": 63, "disk": 70 } }` 형식 JSON. 다른 수집기 결과를 넘길 때 |
| `VCENTERS_FILE` | — | vCenter 접속 정보 JSON(아래). 있으면 vSphere API 로 호스트·VM·데이터스토어를 읽는다 |
| `VC_DEADLINE_MS` | 120000 | vCenter 1대 수집 전체 시한. 넘으면 연결을 끊고 장애로 보고 |
| `ONCE` | — | `1` 이면 한 번만 돌고 끝 |

## 하는 일

- 수집 주기마다 중앙 `GET /api/agent/v1/config` 로 이 법인의 장비 목록과 감시 설정(수집 주기·임계치)을 받습니다.
- 각 장비의 관리 주소로 TCP 연결을 시도해 `up`/`down` 을 정합니다. 주소가 없으면 `unknown`.
- `POST /api/agent/v1/report` 로 결과를 보냅니다. 다음 주기는 중앙 감시 정책의 수집 주기를 따릅니다(정책이 없으면 300초).
- 중앙 연결이 실패해도 멈추지 않고 60초 뒤 다시 시도합니다.

## vCenter 수집

`VCENTERS_FILE` 예:

```json
[
  { "device": "kr-vc-icn1", "url": "https://vc-icn1.corp.local", "username": "svc-monitor@vsphere.local",
    "passwordEnv": "VC_ICN1_PASSWORD", "caFile": "/etc/dvc/vmca-icn1.pem" }
]
```

- `device` 는 포탈에 등록한 vCenter 장비 이름입니다. 등록되지 않은 이름은 건너뜁니다.
- 비밀번호는 `passwordEnv`(환경 변수 이름)로 주는 것을 권장합니다. `password` 를 파일에 직접 쓸 수도 있지만 파일 권한을 600 으로 두세요.
  **자격증명은 이 파일에만 있고 중앙으로 가지 않습니다.**
- TLS 는 시스템 CA 또는 `caFile`(vCenter VMCA 루트 인증서 PEM — `https://<vcenter>/certs/download.zip`)로 검증합니다. 검증을 끄는 옵션은 없습니다.
- 계정은 읽기 전용 역할이면 충분합니다(호스트·VM·데이터스토어 속성 조회만 합니다).
- 결과: vCenter 장비에 전체 CPU·메모리 사용률(연결된 호스트 합)과 데이터스토어 사용률, 호스트·VM 수를 싣습니다.
  포탈에 **이름이 같은 ESXi 호스트 장비**가 있으면 호스트별 연결 상태·CPU·메모리 사용률도 싣습니다.
- 인증에 실패한 vCenter 는 계정 잠금을 피하려고 `VCENTERS_FILE` 을 고칠 때까지 다시 로그인하지 않습니다(상태는 '확인 불가').
- 끊긴 호스트의 사용률은 믿지 않고 빼며, 못 읽은 값은 0 이 아니라 빈 값으로 보냅니다.

vCenter 에 없는 장비는 관리 주소 TCP 도달 여부로 판단합니다. 그 밖의 지표는 `METRICS_FILE` 로 넘길 수 있습니다.
