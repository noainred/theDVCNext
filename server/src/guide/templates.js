// 기본 대응 가이드 — 이벤트 종류 × 장비 종류(× 하드웨어 부품)별 일반 점검 순서.
// 사내 절차가 아니라 일반적인 첫 확인 순서다. 법인·중앙이 등록한 운영 가이드(runbooks)가 있으면 함께 보인다.
// 명령은 '확인용(읽기)' 위주로 적고, 재시작처럼 영향이 있는 단계는 영향을 같이 적는다.

const T = {
  stale: {
    _: {
      title: '보고 끊김 — 장비가 아니라 수집 경로부터',
      steps: [
        '관리 › 엣지(또는 법인 › 운영)에서 이 법인 엣지의 마지막 접속 시각을 본다. 엣지 자체가 끊겼으면 같은 법인 장비가 모두 끊긴다.',
        '같은 엣지의 다른 장비는 보고되는지 본다 — 이 장비만 끊겼으면 엣지 → 장비 관리망(방화벽·라우팅) 문제일 가능성이 크다.',
        '엣지 서버에서 장비 관리 주소로 접속을 시험한다(예: curl -k https://<관리 주소>/ 또는 nc -vz <관리 주소> 443).',
        '최근 수집 자격증명 파일·비밀번호가 바뀌었는지 확인한다 — 인증 실패는 계정 잠금을 막으려고 파일을 고칠 때까지 재시도하지 않는다.',
        '엣지 로그(콘솔)에 이 장비의 시한 초과·오류가 있는지 본다.',
      ],
    },
  },
  down: {
    vcenter: {
      title: 'vCenter 응답 없음',
      steps: [
        '엣지에서 https://<vCenter>/sdk 와 :5480(VAMI) 접속을 시험한다 — 둘 다 안 되면 VM·네트워크, VAMI 만 되면 서비스 문제.',
        'VAMI 또는 SSH 에서 서비스 상태를 본다: service-control --status --all (vpxd·vsphere-ui 가 멈췄는지).',
        '디스크가 가득 찼는지 본다: df -h — /storage/log · /storage/db · /storage/seat 가 가득 차면 vpxd 가 멈추는 경우가 흔하다.',
        '인증서 만료(머신 SSL·STS)와 NTP·DNS 를 확인한다.',
        '서비스 재시작(service-control --start vpxd)은 vCenter 작업만 잠시 끊긴다 — ESXi·VM 은 계속 돈다.',
      ],
    },
    esxi_host: {
      title: 'ESXi 호스트 장애(연결 끊김)',
      steps: [
        'vCenter 에서 상태를 본다: 응답 없음(not responding)인지 연결 끊김(disconnected)인지 — 앞은 관리망·hostd, 뒤는 사람이 끊었거나 인증 문제.',
        '관리 VMkernel 주소로 ping, 그리고 BMC(iDRAC·iLO) 콘솔로 화면을 본다 — 보라색 화면(PSOD)이면 덤프를 받아 벤더에 문의.',
        'VM 이 살아 있는지(게스트 ping) 본다 — 관리망만 끊긴 경우 VM 은 정상일 수 있다. HA 가 VM 을 옮겼는지 vCenter 이벤트를 본다.',
        '관리 에이전트만 문제면 DCUI 또는 SSH 에서 /etc/init.d/hostd restart · /etc/init.d/vpxa restart (VM 은 영향 없음).',
        '같은 랙·같은 스위치 장비가 같이 끊겼다면 사건 화면의 원인 후보(상위 장비·같은 대역)를 먼저 본다.',
      ],
    },
    server: {
      title: '서버 응답 없음',
      steps: [
        'BMC(iDRAC·iLO·XCC)로 전원 상태와 콘솔 화면을 본다 — 꺼져 있으면 전원·PSU 이벤트를 먼저.',
        'BMC 시스템 이벤트 로그(SEL)에서 장애 직전 기록(메모리·CPU·온도·전원)을 본다.',
        'OS 가 살아 있으면 관리망(NIC·스위치 포트)과 방화벽을 본다.',
        '같은 랙·같은 대역 장비가 같이 끊겼다면 사건 화면의 원인 후보를 먼저 본다.',
      ],
    },
    storage: {
      title: '스토리지 관리 주소 응답 없음',
      steps: [
        '관리 경로와 데이터 경로를 구분한다 — 관리 IP 만 끊겼으면 호스트 I/O 는 정상일 수 있다.',
        '호스트 쪽 경로 상태를 본다: esxcli storage core path list | grep -i dead (ESXi) — dead 경로가 있으면 데이터 경로 장애.',
        '스토리지 관리 화면·CLI 로 컨트롤러(SP) 상태와 최근 경고를 본다.',
        '같은 데이터센터의 ESXi 데이터스토어 경고·이벤트가 함께 났는지 사건 화면에서 본다.',
      ],
    },
    network: {
      title: '네트워크 장비 응답 없음',
      steps: [
        '같은 랙·같은 대역 장비가 같이 끊겼는지 사건 화면에서 본다 — 이 장비가 상위 장비일 수 있다.',
        '콘솔 서버·OOB 로 접속해 전원·부팅 상태를 본다.',
        '상위(업링크) 스위치에서 이 장비로 가는 포트 상태와 오류 카운터를 본다.',
        '관리 인터페이스(mgmt VRF·ACL) 변경 이력을 확인한다.',
      ],
    },
    san_switch: {
      title: 'SAN 스위치 응답 없음',
      steps: [
        '관리 이더넷만 끊겼는지 본다 — FC 패브릭은 계속 동작할 수 있다. 호스트 경로 상태(dead path)를 먼저 확인.',
        '이중화된 다른 패브릭 스위치 상태를 본다 — 한쪽 패브릭만 남았으면 이중화가 깨진 상태다.',
        '콘솔로 접속해 전원·PSU·팬과 최근 오류 로그를 본다.',
      ],
    },
    _: {
      title: '장비 응답 없음',
      steps: [
        '관리 주소로 ping·포트 접속을 시험한다(엣지 서버에서).',
        '전원·콘솔(OOB) 상태를 본다.',
        '같은 데이터센터 장비가 같이 끊겼는지 사건 화면의 원인 후보를 본다.',
      ],
    },
  },
  'breach:cpu': {
    esxi_host: {
      title: 'ESXi CPU 사용률 임계 초과',
      steps: [
        'vCenter 성능 탭 또는 esxtop(c 화면)에서 CPU 를 많이 쓰는 VM 을 찾는다.',
        'CPU 준비 시간(%RDY)이 높은 VM 이 있는지 본다 — 사용률보다 경합이 실제 체감 지연의 원인인 경우가 많다.',
        'DRS 가 켜져 있으면 클러스터 균형 상태를, 꺼져 있으면 다른 호스트로 vMotion 을 검토한다.',
        '평소 패턴(장비 상세의 회색 띠)과 비교해 일시적 작업(백업·배치)인지 본다.',
      ],
    },
    vcenter: {
      title: 'vCenter(클러스터 합계) CPU 임계 초과',
      steps: [
        '이 값은 연결된 호스트 합계다 — 장비 상세 추이에서 어느 호스트가 높은지 본다.',
        '클러스터 여유(N+1)를 확인한다 — 호스트 하나가 빠져도 남은 호스트가 감당할 수 있어야 한다.',
        '증설·VM 재배치 계획이 필요하면 용량 예측과 함께 본다.',
      ],
    },
    _: {
      title: 'CPU 사용률 임계 초과',
      steps: ['많이 쓰는 프로세스·작업을 찾는다(top · 작업 관리자 · 장비 CLI).', '평소 패턴(회색 띠)과 비교해 일시적인지 본다.', '반복되면 감시 정책의 지속 시간(forMinutes)이나 임계치를 검토한다.'],
    },
  },
  'breach:memory': {
    esxi_host: {
      title: 'ESXi 메모리 임계 초과',
      steps: [
        'esxtop(m 화면)에서 벌룬(MCTLSZ)·스왑(SWCUR)·압축이 생겼는지 본다 — 높은 사용률 자체보다 이것들이 성능 문제다.',
        '메모리를 많이 잡은 VM 과 예약(reservation) 설정을 본다.',
        'DRS·vMotion 으로 분산하거나 증설을 검토한다(용량 예측 참고).',
      ],
    },
    _: {
      title: '메모리 사용률 임계 초과',
      steps: ['메모리를 많이 쓰는 프로세스를 찾는다.', '스왑·페이지 아웃이 생기는지 본다.', '꾸준히 오르면 누수 가능성 — 용량 예측과 평소 범위를 함께 본다.'],
    },
  },
  'breach:disk': {
    vcenter: {
      title: '데이터스토어 사용률 임계 초과',
      steps: [
        '어느 데이터스토어가 찼는지 vCenter 스토리지 화면에서 본다.',
        '오래된 스냅숏을 찾는다 — 스냅숏 델타 디스크가 커지면 데이터스토어가 빠르게 찬다.',
        '씬 프로비저닝 과할당(provisioned > capacity)과 큰 VM 을 본다. Storage vMotion 으로 옮기거나 증설한다.',
        '데이터스토어가 100% 가 되면 그 위의 VM 이 멈춘다 — 용량 예측의 남은 날을 함께 본다.',
      ],
    },
    _: {
      title: '디스크 사용률 임계 초과',
      steps: ['큰 파일·디렉터리를 찾는다(du -xh --max-depth=2 / | sort -h | tail).', '로그 회전·임시 파일·오래된 백업을 정리한다.', '꾸준히 증가하면 용량 예측의 남은 날을 보고 증설한다.'],
    },
  },
  'breach:ready': {
    _: {
      title: 'CPU 준비율 임계 초과 — vCPU 가 물리 CPU 를 기다린다',
      steps: [
        '이 값은 호스트 준비 시간 합을 코어 수로 나눈 근사다(추정). esxtop(c 화면)에서 VM 별 %RDY 를 본다 — vCPU 당 5% 넘으면 체감 지연이 생기기 쉽다.',
        'vCPU 를 과하게 준 VM(사용률은 낮은데 vCPU 가 많은 VM)을 찾는다 — vCPU 를 줄이면 준비 시간이 줄어드는 경우가 많다.',
        '%MLMTD 가 높으면 CPU 제한(limit) 설정 때문이다 — 리소스 풀·VM 의 limit 를 확인한다.',
        '호스트 vCPU:pCPU 비율을 보고 DRS 균형·vMotion 으로 분산한다.',
      ],
    },
  },
  'breach:latency': {
    _: {
      title: '디스크 지연 임계 초과',
      steps: [
        '이 값은 호스트의 모든 디스크·데이터스토어 중 최대 지연이다. esxtop(u 화면 — 장치, v 화면 — VM 디스크)에서 어느 장치·VM 인지 찾는다.',
        'DAVG(장치·스토리지 쪽)와 KAVG(호스트 커널 큐) 중 어디가 큰지 본다 — DAVG 가 크면 스토리지·패브릭, KAVG 가 크면 큐 깊이·호스트 쪽.',
        '같은 데이터스토어를 쓰는 다른 호스트도 지연이 오르는지 본다(법인 추이 › 디스크 최대 지연). 여럿이면 스토리지 쪽 문제일 가능성이 크다.',
        '경로 상태(esxcli storage core path list)와 SAN 스위치 포트 오류를 확인한다. 백업·스냅숏 정리 같은 큰 작업이 겹쳤는지 본다.',
      ],
    },
  },
  cert: {
    _: {
      title: '인증서 만료 임박',
      steps: [
        '장비 상세 › 인증서 카드에서 만료일·CN·발급자·자체 서명 여부를 본다. 발급자가 사내 CA 면 그 CA 절차로, 공인 CA 면 구매·갱신 일정을 확인한다.',
        'vCenter 는 VMCA(인증서 관리 — vSphere Client › 관리 › 인증서)에서 머신 SSL 인증서를 갱신한다. 갱신 뒤 연결된 솔루션(백업·모니터링)의 신뢰 저장소도 확인한다.',
        'iDRAC·iLO 등 BMC 는 웹 UI 의 SSL 설정 또는 Redfish(CertificateService)로 CSR 을 만들고 서명된 인증서를 올린다. 자체 서명이면 새로 생성만 해도 된다.',
        '스토리지·네트워크 장비는 벤더 관리 UI 의 인증서 메뉴에서 갱신한다. 이중화 장비는 양쪽 컨트롤러를 모두 바꾼다.',
        '갱신 뒤 엣지의 다음 TLS 점검(기본 6시간 주기)에서 남은 날수가 경고 날수를 넘으면 이벤트가 자동으로 닫힌다.',
      ],
    },
  },
  port: {
    _: {
      title: '스위치 포트 err-disabled',
      steps: [
        '장비 상세 › 스위치 포트 카드에서 어느 포트인지 본다. 스위치에서 원인을 확인한다 — Arista: show interfaces status errdisabled, Cisco: show interface status err-disabled.',
        '원인별로 다르다: BPDU guard(포트에 스위치가 연결됨) · port-security(허용 MAC 초과) · link-flap(케이블·광모듈 불량) · UDLD(단방향 링크) · storm-control.',
        '원인을 없앤 뒤 포트를 다시 연다(shutdown → no shutdown). errdisable recovery 를 켜 두었다면 설정된 시간 뒤 자동으로 열린다.',
        '서버 이중화 링크라면 반대쪽 링크가 살아 있는지 먼저 확인한다 — 둘 다 막히면 장애로 번진다.',
      ],
    },
  },
  port_errors: {
    _: {
      title: '스위치 포트 오류 증가',
      steps: [
        '이벤트 내용에 오류가 많이 늘어난 포트가 나온다. 입력(수신) 오류인지 출력 오류인지, FCS·CRC 오류인지 스위치에서 본다(show interfaces counters errors).',
        'FCS·CRC 오류가 늘면 물리 계층 문제가 많다 — 케이블·광모듈(SFP)·패치 패널을 바꿔 보고, 광 레벨(show interfaces transceiver)을 확인한다.',
        '속도·듀플렉스가 맞는지(자동 협상 실패) 확인한다. 반대쪽 장비(서버 NIC·다른 스위치)의 오류 카운터도 함께 본다.',
        '오류가 멈추면 다음 수집에서 증가분이 임계치 아래로 내려가 이벤트가 자동으로 닫힌다.',
      ],
    },
  },
  hardware: {
    psu: { title: '전원공급장치(PSU) 이상', steps: ['BMC 에서 어느 PSU 인지, 입력 전원이 없는 것인지(케이블·PDU) PSU 고장인지 본다.', '이중화가 깨진 상태다 — 다른 PSU 하나로만 돌고 있으면 우선 교체한다.', '같은 랙 다른 장비도 같은 쪽 PDU 경고가 있는지 본다.'] },
    fan: { title: '팬 이상', steps: ['BMC 에서 어느 팬인지와 회전 수를 본다.', '온도 센서가 함께 오르는지 본다 — 오르면 우선 조치.', '벤더 지원으로 교체 부품을 요청한다(서비스 태그·시리얼 필요).'] },
    temp: { title: '온도 이상', steps: ['흡기(inlet) 온도인지 부품 온도인지 본다 — 흡기가 높으면 랙·항온항습 문제다.', '같은 랙·같은 열 장비 온도도 함께 오르는지 본다(장비 상세 온도 추이).', '팬 이상이 함께 있으면 팬부터.'] },
    drive: { title: '디스크(드라이브) 이상', steps: ['RAID 상태가 성능 저하(degraded)인지, 재구성 중인지 본다.', '핫스페어가 있는지 확인하고 교체 디스크를 준비한다.', '같은 시기 구입한 디스크가 연달아 고장날 수 있다 — 재구성 중 부하를 줄인다.'] },
    memory: { title: '메모리(DIMM) 이상', steps: ['BMC SEL 에서 정정 가능한 오류(correctable)인지 정정 불가(uncorrectable)인지 본다.', '정정 가능한 오류가 늘면 교체를 계획한다. 정정 불가는 OS 장애로 이어질 수 있다.', '슬롯 위치와 DIMM 시리얼을 기록해 벤더에 요청한다.'] },
    controller: { title: '스토리지 컨트롤러 이상', steps: ['컨트롤러 배터리·캐시 상태를 본다 — 쓰기 캐시가 꺼지면 성능이 크게 떨어진다.', '펌웨어 버전과 벤더 권고를 확인한다.'] },
    cpu: { title: '프로세서 이상', steps: ['BMC SEL 에서 IERR·MCE 기록을 본다.', '반복되면 벤더 진단(SupportAssist·AHS 등) 로그를 받아 문의한다.'] },
    _: { title: '하드웨어 이상', steps: ['장비 상세 › 하드웨어 카드에서 경고·심각 부품을 본다.', 'BMC 시스템 이벤트 로그(SEL)를 확인한다.', '벤더 진단 로그(Dell SupportAssist·HPE AHS 등)를 받아 지원 요청을 준비한다.'] },
  },
};

const HW_KIND_OF = { 온도: 'temp', 팬: 'fan', 전원공급장치: 'psu', 디스크: 'drive', 컨트롤러: 'controller', 프로세서: 'cpu', 메모리: 'memory' };

/** 이벤트(kind, detail) + 장비 종류 → 기본 가이드 목록(하드웨어는 부품별로 여러 개일 수 있다) */
export function builtinGuides(kind, deviceType, detail = '') {
  const byKind = T[kind];
  if (!byKind) return [];
  if (kind === 'hardware') {
    const parts = [...new Set(Object.entries(HW_KIND_OF).filter(([ko]) => detail.includes(ko)).map(([, k]) => k))];
    const list = parts.map((p) => byKind[p]).filter(Boolean);
    return list.length ? list : [byKind._];
  }
  return [byKind[deviceType] || byKind._];
}

export const GUIDE_KINDS = Object.keys(T);
