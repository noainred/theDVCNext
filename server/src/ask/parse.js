// 자연어 질문 해석 — 규칙 기반(LLM·외부 전송 없음). 한국어·영어 짧은 질문을 '무엇을 · 어떤 조건으로' 로 바꾼다.
//
//   "KR ICN1 에서 CPU 80% 넘는 ESXi 몇 대?"   → 장비 · 법인 KR · 데이터센터 ICN1 · ESXi · CPU ≥ 80 · 개수
//   "어제 장애 이벤트"                          → 이벤트 · 장애 · 어제
//   "디스크 가득 찰 장비"                       → 용량 예측 · 디스크
//   "env:prod 보고 끊긴 장비"                   → 장비 · 태그 env:prod · 보고 끊김
//
// 알아들은 부분은 interpretation 으로, 못 알아들은 낱말은 unknown 으로 돌려준다(추측해서 넓히지 않는다).
// 정규식은 모두 앵커·길이 제한 안에서 선형으로 돈다 — 입력은 MAX_LEN 으로 먼저 자른다.

import { FLAGS as VM_FLAG_TEXT } from '../vms/vms.js';

export const MAX_LEN = 300;
const DAY = 86400000;
const KST = 9 * 3600000;

const TYPES = [
  [/san\s*(?:스위치|switch)|(?<![a-z])san(?![a-z])/, 'san_switch', 'SAN 스위치'],
  [/vcenter|브이센터|v센터/, 'vcenter', 'vCenter'],
  [/esxi|호스트|(?<![a-z])hosts?(?![a-z])/, 'esxi_host', 'ESXi 호스트'],
  [/스토리지|(?<![a-z])storage(?![a-z])/, 'storage', '스토리지'],
  [/네트워크|스위치|라우터|(?<![a-z])(?:network|switch(?:es)?|router)(?![a-z])/, 'network', '네트워크'],
  [/서버(?!\s*실)|(?<![a-z])servers?(?![a-z])/, 'server', '서버'],
];
const STATES = [
  [/보고\s*(?:가\s*)?(?:끊[가-힣]{0,2}|없[가-힣]{0,2}|안\s*(?:들어|오)[가-힣]{0,2})|끊긴|(?<![a-z])stale(?![a-z])|연락\s*(?:끊|없)/, 'stale', '보고 끊김'],
  [/미보고|보고된\s*적\s*없|unreported/, 'unreported', '보고 없음'],
  [/하드웨어\s*(?:이상|경고|장애|문제)|(?<![a-z])hardware(?![a-z])|파워\s*서플라이|psu|팬\s*(?:이상|고장)/, 'hardware', '하드웨어 이상'],
  [/장애|다운|죽은|꺼진|안\s*되는|(?<![a-z])(?:down|outage|failed)(?![a-z])/, 'down', '장애'],
  [/임계\s*(?:치\s*)?(?:초과|넘)|(?<![a-z])breach(?:ing)?(?![a-z])/, 'breaching', '임계 초과'],
  [/정상(?!\s*범위)|(?<![a-z])(?:up|healthy)(?![a-z])/, 'up', '정상'],
];
const SLO_WORDS = /(?<![a-z])slos?(?![a-z])|가용성\s*목표|오류\s*예산|에러\s*버짓/;
const TOPICS = [
  [SLO_WORDS, 'slos', 'SLO'],
  [/인증서|(?<![a-z])(?:certs?|certificates?|tls|ssl)(?![a-z])/, 'certs', 'TLS 인증서'],
  [/보증|워런티|단종|지원\s*종료|수명\s*주기|(?<![a-z])(?:warranty|eol|end\s*of\s*life|lifecycle)(?![a-z])/, 'lifecycle', '보증·EOL'],
  [/버전\s*기준(?:\s*(?:미달|미만|이하))?|기준\s*(?:버전\s*)?(?:미달|미만|이하|안\s*맞)|패치\s*(?:안\s*된|미적용|누락|안\s*한|필요)|(?:펌웨어|bios|바이오스|빌드)\s*(?:가\s*)?(?:낮은|오래된|구버전)|구버전|(?<![a-z])baselines?(?![a-z])/, 'baselines', '버전 기준 미달'],
  [/구성\s*변경|변경\s*(?:이력|내역)|(?:펌웨어|bios|바이오스|버전|esxi)\s*(?:가\s*)?(?:변경|바뀐|업데이트|업그레이드)|업그레이드\s*(?:된|한)|(?<![a-z])changes?(?![a-z])/, 'changes', '구성 변경'],
  [/서비스\s*점검(?:\s*실패)?|헬스\s*체크(?:\s*실패)?|(?<![a-z])(?:health\s*checks?|http\s*checks?|synthetics?|uptime)(?![a-z])|url\s*점검/, 'checks', '서비스 점검'],
  [/err-?disabled|에러\s*디스에이블|포트\s*(?:오류|에러|장애|문제|상태|현황)?|(?<![a-z])ports?(?![a-z])/, 'ports', '스위치 포트'],
  [/스토리지\s*(?:용량|사용량|사용률|풀)|(?<![a-z])pools?(?![a-z])|(?<![가-힣])풀(?![가-힣])/, 'storage', '스토리지 용량'],
  [/사건|인시던트|(?<![a-z])incidents?(?![a-z])/, 'incidents', '사건'],
  [/이상\s*(?:징후|탐지|감지)|평소(?:와|랑|보다)?\s*(?:다른|다르|달라)|비정상|(?<![a-z])anomal(?:y|ies)(?![a-z])/, 'anomalies', '평소와 다른 장비'],
  [/가득\s*(?:찰|차는|참)|용량\s*(?:예측|부족|모자)|언제\s*(?:차|가득)|(?<![a-z])(?:forecast|capacity|full)(?![a-z])/, 'forecasts', '용량 예측'],
  [/정책\s*위반|위반|(?<![a-z])violations?(?![a-z])/, 'violations', '정책 위반'],
  [/이벤트|알림|경보|(?<![a-z])(?:events?|alerts?)(?![a-z])/, 'events', '이벤트'],
];
// 가상 머신 — 주제를 먼저 정하고 점검 항목·전원 낱말을 VM 뜻으로 읽는다('꺼진' 은 장애가 아니라 전원 꺼짐).
const VM_TOPIC = /가상\s*머신|(?<![a-z])vms?(?![a-z])|스냅(?:숏|샷)|(?<![a-z])snapshots?(?![a-z])|vmware\s*tools|좀비\s*vm/;
// VM 변경 기록(vms/changes.js) — VM 주제(또는 vMotion)에 바뀜 낱말이 있으면. 종류: 옮김 → 호스트 이동 · 새로 생김 → 새로 보임 · 지워짐 → 목록에서 빠짐.
const VM_MOTION = /(?<![a-z])(?:v\s*motion|migrat(?:e|ed|ion|ions)?)(?![a-z])/;
const VM_CHANGE = /변경(?:된|한)?|바뀐|바꾼|옮긴|옮겨진|이동(?:한|된)?|(?<![a-z])(?:v\s*motion|migrat(?:e|ed|ion|ions)?|changes?|changed)(?![a-z])|새로\s*(?:생긴|만든|만들어진|보인|추가된)|생성된|만들어진|추가된|지워진|삭제된|없어진|사라진|빠진/;
const VM_CHANGE_KIND = [
  [/네트워크|포트\s*그룹|(?<![a-z])port\s*groups?(?![a-z])/, 'network', '네트워크(포트그룹)'],
  [/옮긴|옮겨진|이동(?:한|된)?|(?<![a-z])(?:v\s*motion|migrat(?:e|ed|ion|ions)?)(?![a-z])/, 'host', '호스트 이동'],
  [/새로\s*(?:생긴|만든|만들어진|보인|추가된)|생성된|만들어진|추가된/, 'added', '새로 보임(만들었거나 옮겨 옴)'],
  [/지워진|삭제된|없어진|사라진|빠진/, 'removed', '목록에서 빠짐(지웠거나 옮김)'],
];
// VM 크기 맞추기(capacity/rightsize.js) — VM 낱말에 크기 낱말이 붙거나 rightsize 낱말만 있으면. 늘릴 것 = '모자란·부족한·늘려야', 그 밖은 줄일 것.
//   '안 쓰는 VM' 은 오래 꺼진 VM 뜻일 수 있어 넣지 않는다(그건 VM 주제 offLong).
const RS_WORD = /(?<![a-z])right\s*-?\s*siz(?:e|ed|ing)(?![a-z])|크기\s*(?:맞추기|조정|줄일|줄여도|늘릴|늘려야|큰|과한)|사이즈\s*(?:조정|줄일|큰)|과하게\s*(?:잡힌|할당된|큰)|너무\s*(?:크게\s*잡힌|많이\s*잡힌|큰)|오버\s*프로비저닝|(?<![a-z])over\s*-?\s*provision(?:ed|ing)?(?![a-z])|줄일\s*수\s*있는|줄여도\s*되는|놀고\s*있는|한가한/;
const RS_UNDER = /모자란|부족한|늘려야\s*(?:할|하는)?|늘릴|작게\s*잡힌|너무\s*작은|(?<![a-z])under\s*-?\s*(?:sized?|provision(?:ed|ing)?)(?![a-z])/;
const RS_ONLY = /(?<![a-z])right\s*-?\s*siz(?:e|ed|ing)(?![a-z])|크기\s*맞추기/;
// 데이터스토어·클러스터 — 주제를 먼저 정하고 '가득 찰'·'HA 꺼진' 을 그 뜻으로 읽는다('꺼진' 이 장애로, '가득 찰' 이 장비 용량 예측으로 가지 않게).
const DS_TOPIC = /데이터\s*스토어|(?<![a-z])datastores?(?![a-z])/;
const DS_FULL = /가득\s*(?:찰|차는|참)|언제\s*(?:차|가득)|(?:용량\s*)?예측|(?<![a-z])(?:forecast|full)(?![a-z])/;
const DS_WORDS = /용량\s*(?:부족|높은|많이\s*찬)|가득\s*찬|꽉\s*찬|접근\s*(?:불가|안\s*되는)|문제\s*(?:있는)?/g;
// VM 놓을 곳 — '4 vCPU 16GB VM 10대 놓을 곳'·'VM 올릴 수 있는 클러스터'·'남은 자리'. 크기는 숫자+단위(4vcpu·4코어·4c / 16gb·16g·16기가·메모리 16), 대수는 '10대'.
const HR_TOPIC = /(?:놓을|올릴|배치할|넣을|만들)\s*(?:수\s*있는\s*)?(?:곳|자리|클러스터)|남은\s*자리|자리\s*(?:있는|남은)|더\s*(?:들어갈|놓을|넣을)\s*수|(?<![a-z])headroom(?![a-z])/;
const HR_CPU = /(?<![\d.])(\d{1,3})\s*(?:vcpu|v\s+cpu|cpu|코어|core|c)(?![a-z])|(?<![a-z])v?cpu\s*(\d{1,3})(?![\d.])/g;
const HR_MEM = /(?<![\d.])(\d{1,4})\s*(?:gib|gb|g|기가)(?![a-z])|메모리\s*(\d{1,4})(?:\s*(?:gib|gb|g|기가))?(?![\d.])/g;
const HR_COUNT = /(?<![\d.])(\d{1,4})\s*대(?![가-힣])/g;
export const HR_DEFAULT = Object.freeze({ vcpu: 4, memGb: 16 });
// 줄일 수 있는 것 — 여유 호스트(capacity/reclaim.js). '클러스터' 보다 먼저 본다('여유 호스트 있는 클러스터').
const RC_TOPIC = /줄일\s*수\s*있는|뺄\s*수\s*있는\s*호스트|여유\s*(?:있는\s*)?호스트|남는\s*호스트|(?<![a-z])reclaim(?![a-z])/;
export const RUNWAY_ASK_DAYS = 90;
const CL_TOPIC = /클러스터|n\s*\+\s*1|(?<![a-z])clusters?(?![a-z])/;
// 과할당 — '클러스터' 가 없어도 이 낱말이면 클러스터 주제('VM' 이 붙으면 VM 주제가 먼저).
const CL_OVER = /과\s*할당|오버\s*커밋|(?<![a-z])over\s*-?\s*commit(?:ted|ment)?(?![a-z])|vcpu\s*(?:비율|비|과다|많은)/;
const CL_TILT = /쏠린|쏠림|쏠려\s*있는|불균형|(?<![a-z])imbalanced?(?![a-z])/;
// 여유가 바닥나는 날(N+1 100% 예측) — '여유가 바닥날 클러스터'·'곧 N+1 넘을 클러스터'·'클러스터 여유 언제까지'
const CL_RUNWAY = /바닥\s*(?:날|나는|난다|나기)|곧\s*(?:n\s*\+\s*1\s*(?:을|이)?\s*)?(?:넘을|넘는|부족해질|모자랄)|여유가?\s*언제|언제\s*(?:바닥|부족|넘)|언제까지|남은\s*날|(?<![a-z])runway(?![a-z])|time\s*remaining/;
const CL_HA_OFF = /(?<![a-z])ha\s*(?:가\s*)?(?:꺼진|꺼져\s*있는|끈|꺼짐|안\s*켜진|미사용|off|disabled)/;
const CL_WORDS = /여유\s*(?:없는|부족한?)|부족한?|모자란|빠듯한?|위험한?|버티지\s*못하는|장애\s*(?:시|나면)|호스트\s*1\s*대/g;
const INFRA_ALL = /전체|모든|모두|(?<![a-z])all(?![a-z])/;
// 유지보수 모드 호스트 — '오래된' 은 기준 일수를 넘긴 것만.
const MM_TOPIC = /유지\s*보수\s*(?:모드|중)(?:인|에\s*있는|에\s*들어간)?|메인터넌스\s*모드(?:인)?|(?<![a-z])maintenance\s*mode(?![a-z])/;
const MM_LONG = /오래(?:된|\s*있는|\s*걸린)?|잊힌|잊혀진|방치(?:된|한)?|(?<![a-z])long(?![a-z])/;
// vCenter 경보 — 'vCenter' 가 붙어야 이 주제(그냥 '경보' 는 이벤트). 빨강·노랑·확인 안 된 것으로 거른다.
// vCenter 어플라이언스·파일 백업(appliance/appliance.js) — 'vCenter 백업'·'어플라이언스'·'VCSA'. 'vCenter 상태' 는 장비 주제 그대로 둔다.
const AP_TOPIC = /어플라이언스|(?<![a-z])(?:appliance|vcsa|vami)(?![a-z])|(?:vcenter|브이센터|v센터)\s*(?:의\s*)?(?:파일\s*)?(?:백업|디스크|저장소)|파일\s*백업/;
const AP_ISSUE = /실패|문제|이상|주의|오래된|안\s*된|없는|빨간|주황|(?<![a-z])(?:failed|bad)(?![a-z])/;
// 서버 교체 계획(compute/refresh.js) — '교체할 서버'·'서버 교체 계획'·'노후 서버'. 보증·EOL 낱말이 함께 있어도 이 주제가 먼저(보증·EOL 장비 목록보다 깊은 답).
//   '교체한·교체된'(지난 일)은 잡지 않는다. 범위 = 'N개월'·'N년'·'반년' → 6·12·24개월 중 그 기간을 덮는 가장 짧은 것(기본 12).
const RF_TOPIC = /교체\s*(?:할|해야\s*(?:할|하는)|대상|계획|예정|시기|필요)|(?:서버|하드웨어|호스트|esxi)\s*(?:를\s*|을\s*)?교체(?!\s*(?:한|된|했))|노후\s*(?:화된\s*)?(?:서버|장비|하드웨어|호스트)|리프레시|(?<![a-z])(?:hw\s*|hardware\s*)?refresh(?![a-z])/;
const RF_MONTHS = /(\d{1,2})\s*(?:개월|달)\s*(?:안|내|이내|동안)?|(\d)\s*년\s*(?:안|내|이내|동안)?|반\s*년\s*(?:안|내|이내|동안)?/;
const RF_PAST = /이미\s*(?:지난|끝난|만료된)|(?:보증|워런티|eol|지원)\s*(?:이\s*|가\s*)?(?:지난|끝난|만료된)|(?<![a-z])overdue(?![a-z])/;
const RF_TYPE = [
  [/esxi|호스트|(?<![a-z])hosts?(?![a-z])/, 'esxi_host', 'ESXi 호스트'],
  [/베어\s*메탈|일반\s*서버|(?<![a-z])bare\s*-?\s*metal(?![a-z])/, 'server', '서버(ESXi 아님)'],
];
export const RF_MONTH_STEPS = [6, 12, 24];
// ESXi 물리 NIC 업링크(hostnet/nics.js) — '업링크 끊긴 호스트'·'NIC 속도 다른 호스트'·'이중화 끊긴'. '다운·끊긴' 을 장비 장애로, '호스트' 를 종류로 읽지 않게 먼저 뗀다.
// 클러스터 네트워크 일관성(hostnet/portgroups.js) — 포트그룹·VLAN·분산 스위치·네트워크 구성에 다름·빠짐 낱말이 붙으면. 업링크(NIC) 주제보다 먼저.
const DRIFT_TOPIC = /(?:포트\s*그룹|(?<![a-z])(?:port\s*groups?|vlan|dvs|vds)(?![a-z])|분산\s*스위치|네트워크\s*(?:구성|설정))\s*(?:이|가|의|에)?\s*(?:빠진|빠짐|없는|다른|다름|안\s*맞는|어긋난|불일치|섞인|일부\s*호스트)|(?:네트워크|포트\s*그룹|vlan)\s*(?:구성\s*)?(?:불일치|일관성)/;
const DRIFT_KIND = [
  [/(?<![a-z])vlan(?![a-z])/, 'vlan', 'VLAN 다름'],
  [/분산\s*스위치|(?<![a-z])(?:dvs|vds)(?![a-z])/, 'dvs', '분산 스위치 빠짐'],
  [/(?:포트\s*그룹|(?<![a-z])port\s*groups?(?![a-z]))\s*(?:이|가)?\s*(?:빠진|빠짐|없는|일부)/, 'missing', '포트그룹 일부 호스트에만'],
];
const DRIFT_WORDS = /포트\s*그룹|(?<![a-z])(?:port\s*groups?|vlan|dvs|vds)(?![a-z])|분산\s*스위치|네트워크|구성|설정|빠진|빠짐|없는|다른|다름|안\s*맞는|어긋난|불일치|섞인|일관성|일부|(?<![가-힣])(?:이|가|의|에)(?![가-힣])/g;
// VM 네트워크(포트그룹) — VM 주제에서 '포트그룹·네트워크·VLAN' 이면 남은 이름 조각을 VM 이름이 아니라 네트워크 이름으로 찾는다. '네트워크 없는 VM' 은 켜졌는데 붙은 네트워크가 없는 VM.
const VM_NET = /포트\s*그룹|(?<![a-z])(?:port\s*groups?|vlan)(?![a-z])|네트워크/;
// 'VLAN 120 에 붙은 VM'·'VLAN 120' — 그 VLAN 을 쓰는 분산·표준 포트그룹에 붙은 VM(vms/vlan.js). 0~4094 만.
const VM_VLAN = /(?<![a-z])vlan\s*(?:id\s*)?(\d{1,4})(?!\d)/;
const VM_NO_NET = /(?:네트워크|(?<![a-z])vnic(?![a-z]))\s*(?:이|가)?\s*(?:없는|안\s*붙은|빠진|연결\s*안\s*된|끊긴)/;
// vCenter 하드웨어 센서(hosthw/sensors.js) — '센서 경고 호스트'·'팬 센서 위험'·'온도 센서'. '온도·메모리·CPU·디스크' 를 지표 조건으로, '위험·경고' 를 상태로 읽지 않게 먼저 뗀다.
const SENSOR_TOPIC = /센서|(?<![a-z])sensors?(?![a-z])/;
const SENSOR_RED = /위험|빨강|빨간|심각|(?<![a-z])(?:red|critical)(?![a-z])/;
const SENSOR_YELLOW = /경고|노랑|노란|주의|(?<![a-z])(?:yellow|warning)(?![a-z])/;
const SENSOR_TYPE = [
  [/온도|(?<![a-z])(?:temp|temperature)(?![a-z])/, 'temperature', '온도'],
  [/(?<![가-힣])팬(?![가-힣])|(?<![a-z])fans?(?![a-z])/, 'fan', '팬'],
  [/전원\s*(?:공급\s*장치)?|파워|(?<![a-z])(?:psu|power\s*supply|power)(?![a-z])/, 'power', '전원'],
  [/전압|(?<![a-z])(?:voltage|volt)(?![a-z])/, 'voltage', '전압'],
  [/메모리|(?<![a-z])(?:dimm|ecc|memory)(?![a-z])/, 'memory', '메모리'],
  [/프로세서|(?<![a-z])(?:cpu|processor)(?![a-z])/, 'processor', 'CPU'],
  [/디스크|저장\s*장치|(?<![a-z])(?:disk|storage|raid)(?![a-z])/, 'storage', '저장 장치'],
  [/배터리|(?<![a-z])battery(?![a-z])/, 'battery', '배터리'],
];
const SENSOR_WORDS = /센서|(?<![a-z])sensors?(?![a-z])|위험|빨강|빨간|심각|경고|노랑|노란|주의|하드웨어|이상|문제|(?<![a-z])(?:red|critical|yellow|warning|vcenter)(?![a-z])/g;
// ESXi 스토리지 경로(멀티패스, hoststor/paths.js) — '스토리지 경로 끊긴 호스트'·'멀티패스 하나뿐'·'HBA 경로'·'APD'. '스토리지' 를 장비 종류로, '이중화 끊긴' 을 NIC 로 읽지 않게 NIC 주제보다 먼저 뗀다.
const PATH_TOPIC = /멀티\s*패스|(?<![a-z])(?:multi\s*-?\s*path(?:ing)?|vmhba\d{0,4}|hbas?|apd|pdl)(?![a-z])|(?:스토리지|저장소|lun|스토리지\s*lun)\s*(?:의\s*)?경로|경로\s*(?:가\s*)?(?:끊|이중화|하나뿐|하나만|죽은|다운|꺼\s*둔|꺼둔)|(?<![a-z])(?:dead|all)\s*paths?(?:\s*down)?(?![a-z])/;
const PATH_KEY = [
  [/모든\s*경로|모두\s*끊|전부\s*끊|(?<![a-z])(?:apd|pdl|all\s*paths?(?:\s*down)?)(?![a-z])/, 'all', '모든 경로 끊김'],
  [/하나뿐|단일\s*경로|이중화\s*(?:가\s*)?(?:없는|안\s*된|구성\s*안)/, 'single', '공유 LUN 경로 하나뿐'],
  [/꺼\s*둔|꺼둔|비활성|(?<![a-z])disabled(?![a-z])/, 'off', '꺼 둔 경로'],
  [/끊|다운|죽은|깨진|하나만\s*남|(?<![a-z])(?:dead|down)(?![a-z])/, 'down', '끊김(모두·이중화·일부)'],
];
const PATH_WORDS = /모든|모두|전부|끊긴|끊김|끊어진|끊겼|끊|다운|죽은|깨진|하나뿐인?|하나만\s*남은|하나만|단일|이중화(?:가)?|없는|안\s*된|구성\s*안\s*된|꺼\s*둔|꺼둔|비활성|문제|이상|스토리지|저장소|경로|(?<![a-z])(?:lun|luns|paths?|down|dead|all|disabled|storage)(?![a-z])/g;
const NIC_TOPIC = /업링크|(?<![a-z])(?:uplinks?|pnics?|vmnic\d{0,3}|nics?)(?![a-z])|네트워크\s*(?:카드|어댑터)|랜\s*카드|(?<![a-z])link\s*down(?![a-z])|링크\s*(?:다운|끊김|끊긴|끊어진)|이중화\s*(?:가\s*)?(?:끊[가-힣]{0,2}|깨[가-힣]{0,2}|없[가-힣]{0,2}|안\s*된)/;
const NIC_KEY = [
  [/하나뿐|단일\s*업링크|이중화\s*(?:가\s*)?(?:없는|안\s*된|구성\s*안)|(?<![a-z])single(?![a-z])/, 'single', '업링크 하나뿐'],
  [/속도|느린|협상|(?<![a-z])(?:speed|1g)(?![a-z])/, 'speed', '업링크 속도 다름'],
  [/끊|다운|죽은|깨진|하나만\s*남|(?<![a-z])down(?![a-z])/, 'down', '끊김(모두·이중화·일부)'],
];
const NIC_WORDS = /끊긴|끊김|끊어진|끊겼|끊|다운|죽은|깨진|하나뿐인?|문제|이상|하나만\s*남은|하나만|단일|속도\s*(?:가\s*)?(?:다른|다름|낮은|느린)?|느린|협상된?|이중화(?:가)?|없는|안\s*된|구성\s*안\s*된|(?<![a-z])(?:down|speed|single|1g)(?![a-z])/g;
const AL_TOPIC = /(?:vcenter|브이센터|v센터)\s*(?:의\s*)?(?:경보|알람|(?<![a-z])alarms?(?![a-z]))/;
const AL_RED = /빨간|빨강|위험|심각|(?<![a-z])(?:red|critical)(?![a-z])/;
const AL_YELLOW = /노란|노랑|(?<![a-z])(?:yellow|warning)(?![a-z])/;
const AL_UNACK = /확인\s*안\s*(?:된|한)|미확인|(?<![a-z])unack(?:nowledged)?(?![a-z])/;
// 서비스 — '서비스 점검'(HTTP 점검)과 'service:키' 태그는 제외. '문제'=문제·주의, '장애·위험'=문제만, '주의·경고'=주의만, '정상'=정상만.
const SV_TOPIC = /서비스(?!\s*(?:점검|체크))|(?<![a-z])services?(?![a-z:])/;
// ESXi 보안 구성(#157) — SSH·ESXi Shell·NTP·잠금 모드. '켜진' 을 VM 전원·'꺼진' 을 장애로, '호스트' 를 장비 종류로 읽지 않게 다른 주제보다 먼저 뗀다.
const SEC_TOPIC = /(?<![a-z])ssh(?![a-z])|(?:esxi\s*)?(?:(?<![a-z])shell(?![a-z])|(?<![가-힣])(?:셸|쉘)(?![가-힣]))|(?<![a-z])ntp(?![a-z])|시간\s*동기(?:화)?|보안\s*구성|잠금\s*모드|(?<![a-z])lockdown(?![a-z])|(?<![a-z])syslog(?![a-z])|원격\s*(?:로그|syslog)|(?<![a-z])mob(?![a-z])|관리\s*개체\s*브라우저|계정\s*잠금|(?<![a-z])lockout(?![a-z])/;
const SEC_KEYS = [
  [/(?<![a-z])ssh(?![a-z])/, 'ssh', 'SSH 켜짐'],
  [/(?<![a-z])shell(?![a-z])|셸|쉘/, 'shell', 'ESXi Shell 켜짐'],
  [/(?<![a-z])ntp(?![a-z])|시간\s*동기/, 'ntp', 'NTP 서버 없음·서비스 멈춤'],
  [/(?<![a-z])syslog(?![a-z])|원격\s*로그/, 'syslog', '원격 syslog 없음'],
  [/(?<![a-z])mob(?![a-z])|관리\s*개체\s*브라우저/, 'mob', 'MOB 켜짐'],
  [/계정\s*잠금|(?<![a-z])lockout(?![a-z])/, 'lock', '로그인 실패 계정 잠금 꺼짐'],
];
const SEC_WORDS = /켜져\s*있는|켜진|켜짐|열려\s*있는|열린|활성화된|활성화|활성|꺼진|멈춘|안\s*도는|없는|미설정|설정\s*안\s*된|안\s*맞는|(?<![a-z])(?:enabled|on|running)(?![a-z])/g;
const SV_STATUS = [
  [/장애|위험|빨간|빨강|심각|(?<![a-z])(?:down|critical)(?![a-z])/, ['bad'], '문제'],
  [/주의|경고|노란|노랑|(?<![a-z])warn(?:ing)?(?![a-z])/, ['warn'], '주의'],
  [/문제\s*(?:있는|가\s*있는|생긴)?|이상\s*(?:있는)?|살펴볼|안\s*좋은|나쁜/, ['bad', 'warn'], '문제·주의'],
  [/정상|괜찮은|(?<![a-z])(?:ok|healthy)(?![a-z])/, ['ok'], '정상'],
];
// 게스트 OS 지원 종료(vms/guestOs.js) — 'OS'·'운영체제'·'게스트' 와 지원 종료 낱말이 함께 오면 VM 주제로 본다. 임박이 먼저.
const OS_WORD = /(?<![a-z])os(?![a-z])|운영\s*체제|게스트/;
const EOL_WORD = /지원\s*(?:이\s*)?(?:곧\s*)?(?:종료|끝|만료)|(?<![a-z])eol(?![a-z])|수명\s*(?:종료|끝)|단종/;
const VM_FLAGS = [
  [/지원\s*(?:이\s*)?(?:종료|끝|만료)\S*\s*(?:임박|예정|앞둔|가까운|다가오는)|곧\s*지원\s*(?:이\s*)?(?:종료|끝|만료)\S*|지원\s*(?:이\s*)?곧\s*(?:종료|끝|만료)\S*|(?<![a-z])eol\s*(?:임박|예정)/, 'osEolSoon', 'OS 지원 곧 끝남'],
  [/지원\s*(?:이\s*)?(?:종료|끝|만료)\S*|(?<![a-z])eol(?![a-z])|수명\s*(?:종료|끝)\S*|단종\S*/, 'osEol', '지원 끝난 OS'],
  // 엣지 0.24.0 — 자원 제한(limit) — '메모리 제한 걸린 VM'·'limit 걸린 VM'(회수 낱말보다 먼저)
  [/(?:(?:자원|메모리|리소스|(?<![a-z])cpu)\s*)?(?:제한|리밋)|(?<![a-z])limits?(?![a-z])/, 'limit', '자원 제한(limit)'],
  // 엣지 0.19.0 — 메모리 회수(벌룬·스왑) · 디스크 통합 필요(스냅숏 낱말보다 먼저) · 관리 연결 이상(고아·접근 불가)
  [/벌룬|풍선|(?<![a-z])balloon\S*|스왑|(?<![a-z])swap\S*|(?:메모리\s*(?:를\s*)?)?회수\S*/, 'memReclaim', '메모리 회수 중'],
  [/(?:디스크\s*)?통합\s*(?:이\s*)?(?:필요|안\s*된|남은)\S*|(?<![a-z])consolidat\S*/, 'consolidate', '디스크 통합 필요'],
  [/고아|접근\s*(?:이\s*)?불가\S*|연결\s*(?:이\s*)?(?:이상|깨진)\S*|(?<![a-z])(?:orphan\S*|inaccessible)/, 'conn', '관리 연결 이상'],
  [/스냅(?:숏|샷)(?:\s*(?:오래된|남은|있는))?|(?<![a-z])snapshots?(?![a-z])/, 'snapshot', '스냅숏 오래 남음'],
  [/tools\s*(?:가\s*)?(?:업그레이드|업데이트|구버전|오래된|낮은)(?:\s*(?:필요|안\s*된))?/, 'toolsOld', 'Tools 업그레이드 필요'],
  [/tools\s*(?:가\s*)?(?:꺼진|꺼짐|꺼져\s*있는|안\s*도는|안\s*돌|없는|미설치|중지된?)|(?<![a-z])tools(?![a-z])/, 'tools', 'Tools 꺼짐·없음'],
  [/오래\s*꺼진|오래\s*꺼져\s*있는|장기\s*(?:미사용|꺼짐)|좀비|(?<![a-z])zombie(?![a-z])/, 'offLong', '오래 꺼짐'],
  [/vcenter\s*경보|경보|알람|(?<![a-z])alarms?(?![a-z])/, 'alarm', 'vCenter 경보'],
];
const VM_POWER = [
  [/꺼진|꺼져\s*있는|전원\s*꺼짐|(?<![a-z])(?:powered\s*off|off)(?![a-z])/, 'off', '꺼짐'],
  [/켜진|켜져\s*있는|실행\s*중인|(?<![a-z])(?:powered\s*on|running)(?![a-z])/, 'on', '켜짐'],
  [/일시\s*중지|(?<![a-z])suspended(?![a-z])/, 'suspended', '일시 중지'],
];
// '흡기 온도'·'inlet' 은 '온도' 보다 먼저(흡기 = 랙 앞 공기, 온도 = 가장 높은 센서).
const METRIC_WORD = '(흡기\\s*온도|흡기|inlet|cpu|씨피유|메모리|memory|mem|ram|램|디스크|disk|온도|temp(?:erature)?|전력|power)';
const METRIC_OF = (w) => (/흡기|inlet/.test(w) ? 'inlet' : /cpu|씨피유/.test(w) ? 'cpu' : /메모리|memory|mem|ram|램/.test(w) ? 'memory' : /디스크|disk/.test(w) ? 'disk' : /온도|temp/.test(w) ? 'temp' : 'power');
export const METRIC_LABEL = { cpu: 'CPU', memory: '메모리', disk: '디스크', temp: '온도', power: '전력', inlet: '흡기 온도' };
const UNIT = { cpu: '%', memory: '%', disk: '%', temp: '°C', power: 'W', inlet: '°C' };
const GE = /^(?:이상|넘[는은게어]?|초과|over|above|보다\s*(?:높|크|많))/;
const LE = /^(?:이하|미만|아래|under|below|보다\s*(?:낮|작|적))/;

// 뜻 없는 낱말(조사 떼고 비교) — 남겨도 해석에 영향이 없다.
const STOP = new Set(('보여줘 보여 알려줘 알려 줘 주세요 좀 목록 리스트 장비 장비들 기기 있는 있나 있어 있니 있습니까 어디 어느 어떤 뭐 무엇 무슨 중 모든 전체 지금 현재 '
  + '대 개 건 곳 몇 찾아줘 찾아 찾기 는 은 이 가 를 을 의 에 에서 것 거 들 그리고 및 또는 했던 된 난 생긴 발생 발생한 나는 걸린 사용률 사용량 높은 높 낮은 많은 순 상태 현황 어때 어떻게 돼 되나 '
  + '만료 임박 만료된 곧 남은 바뀐 변경된 영향 받는 받은 '
  + 'show list me all any which what where how many is are the a an of in on for with that devices device please').split(' '));
const PARTICLE = /(?:에서는|에서|으로|에는|이랑|하고|까지|부터|보다|은|는|이|가|을|를|의|에|도|만|와|과|로|랑)$/;

function kstMidnight(t) { return Math.floor((t + KST) / DAY) * DAY - KST; }

/**
 * q → { topic, count, corpIds, dcIds, types, states, conds:[{metric,op,value}], top:{n,metric}|null, tags, since, until, open, interpretation:[], unknown:[] }
 * ctx = { corps:[{id,code,name}], dcs:[{id,code,name,corpId}] } — 사용자가 볼 수 있는 것만 넘긴다.
 */
export function parseQuestion(qRaw, ctx = { corps: [], dcs: [] }, at = Date.now()) {
  let q = ` ${String(qRaw || '').slice(0, MAX_LEN).toLowerCase().replace(/[?？!.,，、]/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const out = { topic: null, driftType: null, vmNet: false, vmNoNet: false, nicKey: null, pathKey: null, sensorLevel: null, sensorType: null, rfMonths: null, rfPast: false, rfType: null, secKey: null, apKind: null, apIssues: false, vmFlag: null, vmPower: null, infraMode: null, haOff: false, maintLong: false, alarmStatus: null, alarmUnacked: false, svcStatus: null, sloService: false, vmChangeKind: null, count: false, corpIds: [], dcIds: [], types: [], states: [], conds: [], top: null, tags: [], since: null, until: null, open: false, interpretation: [], unknown: [] };
  const say = (k, v) => out.interpretation.push({ k, v });
  const cut = (re) => { q = q.replace(re, ' '); };

  // 태그(key:value) — 먼저 떼어 내야 다른 규칙과 섞이지 않는다.
  q = q.replace(/(?<=\s)(-?[a-z0-9][a-z0-9_.\-/]{0,40}:(?:\*|[a-z0-9_.\-/]{1,40}))(?=\s)/g, (m) => { out.tags.push(m); return ' '; });
  if (out.tags.length) say('태그', out.tags.join(' '));

  // VM 놓을 곳(용량 › VM 놓을 곳 찾기와 같은 계산) — 크기(4 vCPU · 16GB)·대수 낱말이 지표 조건('cpu 16')으로 읽히지 않게 가장 먼저 뗀다.
  if (HR_TOPIC.test(q)) {
    out.topic = 'headroom'; say('대상', 'VM 을 놓을 수 있는 클러스터(추정)');
    const num = (re, lo, hi) => {
      let v = null;
      q = q.replace(re, (m, a, b) => { const n = Number(a ?? b); if (v === null && Number.isInteger(n) && n >= lo && n <= hi) v = n; return ' '; });
      return v;
    };
    const vcpu = num(HR_CPU, 1, 128); const memGb = num(HR_MEM, 1, 4096); const count = num(HR_COUNT, 1, 1000);
    out.hrSize = { vcpu: vcpu ?? HR_DEFAULT.vcpu, memGb: memGb ?? HR_DEFAULT.memGb };
    out.hrCount = count ?? 1;
    say('크기', `${out.hrSize.vcpu} vCPU · ${out.hrSize.memGb}GB${vcpu === null || memGb === null ? ' (말하지 않은 것은 기본 4 vCPU · 16GB)' : ''}`);
    if (out.hrCount > 1) say('대수', `${out.hrCount}대가 다 들어가는 곳`);
    cut(new RegExp(HR_TOPIC.source, 'g')); cut(/가상\s*머신|(?<![a-z])vms?(?![a-z])|클러스터|(?<![가-힣])(?:곳|자리|어디|있는|짜리|크기|사이즈)(?![가-힣])/g);
  }

  if (!out.topic && SEC_TOPIC.test(q)) {
    out.topic = 'hostsec'; say('대상', 'ESXi 보안 구성');
    for (const [re, key, label] of SEC_KEYS) if (!out.secKey && re.test(q)) { out.secKey = key; say('항목', label); }
    if (!out.secKey) say('항목', 'SSH·ESXi Shell 켜짐 · NTP 서버 없음·서비스 멈춤 · 원격 syslog 없음 · MOB 켜짐 · 계정 잠금 꺼짐');
    cut(new RegExp(SEC_TOPIC.source, 'g')); cut(SEC_WORDS); cut(/esxi|호스트|(?<![a-z])hosts?(?![a-z])|서버(?!\s*실)|서비스/g);
  }

  if (!out.topic && (AP_TOPIC.test(q) || (/백업/.test(q) && /vcenter|브이센터|v센터/.test(q)))) {
    out.topic = 'appliance'; say('대상', 'vCenter 어플라이언스');
    out.apKind = /백업/.test(q) ? 'backup' : /디스크|저장소/.test(q) ? 'health' : null;
    say('항목', out.apKind === 'backup' ? '파일 백업' : out.apKind === 'health' ? '상태 색(저장소·메모리·DB 등)' : '상태 색·파일 백업');
    out.apIssues = AP_ISSUE.test(q);
    if (out.apIssues) say('보기', '문제·주의만');
    cut(new RegExp(AP_TOPIC.source, 'g')); cut(new RegExp(AP_ISSUE.source, 'g'));
    cut(/(?:vcenter|브이센터|v센터)|백업|상태|(?<![가-힣])(?:것|한|된|있는|난|어때|어떤가요?)(?![가-힣])/g);
  }

  if (!out.topic && SENSOR_TOPIC.test(q)) {
    out.topic = 'sensors'; say('대상', 'ESXi 하드웨어 센서(vCenter 경유)');
    const red = SENSOR_RED.test(q); const yellow = SENSOR_YELLOW.test(q);
    out.sensorLevel = red && !yellow ? 'red' : yellow && !red ? 'yellow' : null;
    say('항목', out.sensorLevel === 'red' ? '위험(빨강)' : out.sensorLevel === 'yellow' ? '경고(노랑)' : '위험·경고');
    for (const [re, type, label] of SENSOR_TYPE) if (!out.sensorType && re.test(q)) { out.sensorType = type; say('종류', label); }
    for (const [re] of SENSOR_TYPE) cut(new RegExp(re.source, 'g'));
    cut(SENSOR_WORDS); cut(/esxi|호스트|(?<![a-z])hosts?(?![a-z])|서버(?!\s*실)|(?<![가-힣])(?:된|난|있는|걸린|것|곳|뜬)(?![가-힣])/g);
  }

  if (!out.topic && PATH_TOPIC.test(q)) {
    out.topic = 'storpaths'; say('대상', 'ESXi 스토리지 경로(멀티패스)');
    for (const [re, key, label] of PATH_KEY) if (!out.pathKey && re.test(q)) { out.pathKey = key; say('항목', label); }
    if (!out.pathKey) say('항목', '끊김(문제·주의)');
    cut(new RegExp(PATH_TOPIC.source, 'g')); cut(PATH_WORDS);
    cut(/esxi|호스트|(?<![a-z])hosts?(?![a-z])|서버(?!\s*실)|(?<![가-힣])(?:된|난|있는|걸린|것|곳)(?![가-힣])/g);
  }

  if (!out.topic && DRIFT_TOPIC.test(q) && !VM_TOPIC.test(q)) {
    out.topic = 'netdrift'; say('대상', '같은 클러스터 호스트끼리 다른 네트워크 구성');
    for (const [re, kind, label] of DRIFT_KIND) if (!out.driftType && re.test(q)) { out.driftType = kind; say('항목', label); }
    if (!out.driftType) say('항목', '포트그룹·VLAN·분산 스위치(주의 먼저)');
    cut(new RegExp(DRIFT_TOPIC.source, 'g')); cut(DRIFT_WORDS);
    cut(/esxi|호스트|(?<![a-z])hosts?(?![a-z])|클러스터|(?<![a-z])clusters?(?![a-z])|(?<![가-힣])(?:곳|것|된|난|있는|걸린)(?![가-힣])/g);
  }
  if (!out.topic && NIC_TOPIC.test(q)) {
    out.topic = 'nics'; say('대상', 'ESXi 물리 NIC 업링크');
    for (const [re, key, label] of NIC_KEY) if (!out.nicKey && re.test(q)) { out.nicKey = key; say('항목', label); }
    if (!out.nicKey) say('항목', '끊김·속도 다름(문제·주의)');
    cut(new RegExp(NIC_TOPIC.source, 'g')); cut(NIC_WORDS);
    cut(/esxi|호스트|(?<![a-z])hosts?(?![a-z])|서버(?!\s*실)|네트워크|물리|링크|(?<![a-z])(?:link|vswitch|dvs)(?![a-z])|(?<![가-힣])(?:된|난|있는|걸린|것)(?![가-힣])/g);
  }

  if (!out.topic && RF_TOPIC.test(q)) {
    out.topic = 'refresh'; say('대상', '교체 대상 물리 서버(보증·EOL 중 이른 날)');
    const mm = q.match(RF_MONTHS);
    const asked = mm ? (mm[1] ? Number(mm[1]) : mm[2] ? Number(mm[2]) * 12 : 6) : null;
    out.rfMonths = asked && asked > 0 ? RF_MONTH_STEPS.find((x) => x >= asked) ?? 24 : 12;
    say('범위', `${out.rfMonths}개월 안(그날이 든 분기 끝까지)${!asked || asked === out.rfMonths ? '' : asked > out.rfMonths ? ` — 최대 ${out.rfMonths}개월까지만 셈` : ` — ${asked}개월을 덮는 단위로 셈`}${mm ? '' : ' · 말하지 않아 기본'}`);
    if (mm) cut(new RegExp(RF_MONTHS.source, 'g'));
    if (RF_PAST.test(q)) { out.rfPast = true; say('보기', '이미 지난 것만'); cut(new RegExp(RF_PAST.source, 'g')); }
    for (const [re, type, label] of RF_TYPE) if (!out.rfType && re.test(q)) { out.rfType = type; say('종류', label); }
    cut(new RegExp(RF_TOPIC.source, 'g')); for (const [re] of RF_TYPE) cut(new RegExp(re.source, 'g'));
    cut(/물리|서버(?!\s*실)|(?<![a-z])servers?(?![a-z])|장비|하드웨어(?!\s*(?:이상|경고|장애|문제))|노후|교체|보증|워런티|단종|(?<![a-z])eol(?![a-z])|만료|끝나는|다가오는|임박|(?<![가-힣])(?:할|하는|될|되는|것|거|들|대상|계획|예정|시기)(?![가-힣])/g);
  }

  // 과할당 낱말은 지표 낱말보다 먼저 뗀다 — 'vCPU 비율' 의 cpu 를 지표로 읽지 않게.
  const overHit = CL_OVER.test(q);
  if (overHit) cut(new RegExp(CL_OVER.source, 'g'));
  const tiltHit = !overHit && CL_TILT.test(q);
  if (tiltHit) cut(new RegExp(CL_TILT.source, 'g'));

  // 지표 조건: "cpu 80% 이상", "디스크 > 90", "메모리가 70 넘는", "cpu over 50"
  const condRe = new RegExp(`${METRIC_WORD}\\s*(?:사용률|사용량|usage)?\\s*(?:[이가은는]\\s*)?(>=|<=|>|<)?\\s*(\\d{1,4}(?:\\.\\d)?)\\s*(?:%|퍼센트|도|°c|w|와트)?\\s*(보다\\s*[가-힣]{1,2}|[가-힣a-z]{0,6})`, 'g');
  q = q.replace(condRe, (m, w, sym, num, tail) => {
    const metric = METRIC_OF(w);
    let op = sym === '<' || sym === '<=' ? 'le' : sym ? 'ge' : null;
    const t = (tail || '').trim();
    if (!op) op = LE.test(t) ? 'le' : 'ge';
    out.conds.push({ metric, op, value: Number(num) });
    say('조건', `${METRIC_LABEL[metric]} ${op === 'ge' ? '≥' : '≤'} ${Number(num)}${UNIT[metric]}`);
    return GE.test(t) || LE.test(t) ? ' ' : ` ${t} `;
  });

  // 상위 N
  const top = q.match(/(?:상위|top|가장\s*높은|제일\s*높은|높은\s*순(?:으로)?)\s*(\d{1,3})?\s*(?:개|대|건)?/);
  if (top) {
    out.top = { n: Math.min(Number(top[1]) || 10, 200), metric: null };
    cut(top[0]);
  }
  // 남은 지표 낱말(조건 없이) — 상위 정렬 기준이나 예측·이상 지표로 쓴다.
  const bare = [];
  q = q.replace(new RegExp(METRIC_WORD, 'g'), (w) => { bare.push(METRIC_OF(w)); return ' '; });

  if (/몇\s*(?:대|개|건|곳)|개수|갯수|숫자|how\s*many|count|총\s*몇|얼마나\s*(?:많|있)/.test(q)) { out.count = true; cut(/몇\s*(?:대|개|건|곳)|개수|갯수|숫자|how\s*many|count|총\s*몇|얼마나\s*(?:많|있)/g); }
  if (/열린|열려|진행\s*중|미해결|해결\s*안|(?<![a-z])open(?![a-z])|아직/.test(q)) { out.open = true; say('상태', '열린 것만'); cut(/열린|열려\s*있는|열려|진행\s*중인?|미해결|해결\s*안\s*된|(?<![a-z])open(?![a-z])|아직/g); }

  // '서비스 SLO'·'서비스 오류 예산' 은 SLO 주제(서비스 것만)로 — 서비스 주제보다 먼저.
  if (SV_TOPIC.test(q) && SLO_WORDS.test(q)) {
    out.topic = 'slos'; out.sloService = true; say('대상', '서비스 SLO');
    cut(new RegExp(SV_TOPIC.source, 'g')); cut(new RegExp(SLO_WORDS.source, 'g'));
  }
  if (!out.topic && SV_TOPIC.test(q) && !VM_TOPIC.test(q)) {
    out.topic = 'services'; say('대상', '서비스');
    cut(new RegExp(SV_TOPIC.source, 'g'));
    for (const [re, st, label] of SV_STATUS) if (!out.svcStatus && re.test(q)) { out.svcStatus = st; say('상태', label); cut(new RegExp(re.source, 'g')); }
  }
  if (!out.topic && ((VM_TOPIC.test(q) && (RS_WORD.test(q) || RS_UNDER.test(q))) || RS_ONLY.test(q))) {
    out.topic = 'rightsize'; say('대상', 'VM 크기 맞추기(추정)');
    out.rsMode = RS_UNDER.test(q) ? 'under' : 'over'; say('보기', out.rsMode === 'under' ? '모자란 VM(늘릴 것), 뜨거운 날 많은 순' : '과하게 잡힌 VM(줄일 것), 되찾는 양 큰 순');
    cut(new RegExp(RS_WORD.source, 'g')); cut(new RegExp(RS_UNDER.source, 'g')); cut(/가상\s*머신|(?<![a-z])vms?(?![a-z])|크기|사이즈|(?<![가-힣])(?:것|게|되는|있는)(?![가-힣])/g);
  }
  if (!out.topic && (VM_TOPIC.test(q) || VM_MOTION.test(q)) && VM_CHANGE.test(q)) {
    out.topic = 'vmchanges'; say('대상', 'VM 변경 기록');
    for (const [re, kind, label] of VM_CHANGE_KIND) if (!out.vmChangeKind && re.test(q)) { out.vmChangeKind = kind; say('종류', label); }
    cut(new RegExp(VM_CHANGE.source, 'g')); cut(/가상\s*머신|(?<![a-z])vms?(?![a-z])|기록|내역|이력|네트워크|포트\s*그룹|(?<![a-z])port\s*groups?(?![a-z])/g);
  }
  // '포트그룹 dvpg-db' 처럼 VM 낱말 없이 포트그룹만 말해도 그 포트그룹에 붙은 VM
  const pgOnly = /포트\s*그룹|(?<![a-z])port\s*groups?(?![a-z])/.test(q);
  const vlanHit = VM_VLAN.exec(q);
  const vlanNo = vlanHit ? Number(vlanHit[1]) : null;
  if (!out.topic && (VM_TOPIC.test(q) || pgOnly || vlanNo !== null || (OS_WORD.test(q) && EOL_WORD.test(q)))) {
    out.topic = 'vms'; say('대상', '가상 머신');
    cut(/vmware/g);
    if (VM_NO_NET.test(q)) { out.vmNoNet = true; say('네트워크', '켜졌는데 붙은 네트워크 없음'); cut(new RegExp(VM_NO_NET.source, 'g')); }
    else if (vlanNo !== null) {
      out.vmVlan = vlanNo; say('네트워크', vlanNo > 4094 ? `VLAN ${vlanNo} — VLAN 번호는 0~4094 라 맞는 포트그룹 없음` : `VLAN ${vlanNo} 을 쓰는 포트그룹(분산·표준)에 붙은 VM`);
      cut(new RegExp(VM_VLAN.source, 'g')); cut(/포트\s*그룹|네트워크|(?<![가-힣])(?:붙은|연결된|쓰는|에|의|있는)(?![가-힣])/g);
    }
    else if (VM_NET.test(q)) { out.vmNet = true; say('네트워크', '이름 조각으로 찾음(포트그룹)'); cut(new RegExp(VM_NET.source, 'g')); cut(/(?<![가-힣])(?:붙은|연결된|쓰는|에|의)(?![가-힣])/g); }
    for (const [re, flag, label] of VM_FLAGS) if (!out.vmFlag && re.test(q)) { out.vmFlag = flag; say('점검', VM_FLAG_TEXT[flag] || label); cut(new RegExp(re.source, 'g')); }
    for (const [re, power, label] of VM_POWER) if (!out.vmPower && re.test(q)) { out.vmPower = power; say('전원', label); cut(new RegExp(re.source, 'g')); }
    cut(/가상\s*머신|(?<![a-z])vms?(?![a-z])/g);
    if (out.vmFlag === 'limit') cut(/(?<![가-힣])(?:걸린|걸려\s*있는|있는|된|설정된)(?![가-힣])/g);
    if (out.vmFlag === 'memReclaim' || out.vmFlag === 'consolidate' || out.vmFlag === 'conn') cut(/스냅(?:숏|샷)|메모리|디스크|(?<![가-힣])(?:중인|쓰는|하는|있는|된|난|생긴|필요한|당하는|되는)(?![가-힣])/g);
    if (out.vmFlag === 'osEol' || out.vmFlag === 'osEolSoon') cut(new RegExp(`${OS_WORD.source}|(?<![가-힣])(?:된|쓰는|돌아가는|깔린|설치된)(?![가-힣])`, 'g'));
  }
  if (!out.topic && RC_TOPIC.test(q) && !VM_TOPIC.test(q)) {
    out.topic = 'reclaim'; say('대상', '여유 호스트가 있는 클러스터(추정)');
    cut(new RegExp(RC_TOPIC.source, 'g')); cut(new RegExp(CL_TOPIC.source, 'g')); cut(/(?<![가-힣])(?:것|곳|있는|가)(?![가-힣])/g);
  }
  if (!out.topic && (DS_TOPIC.test(q) || CL_TOPIC.test(q) || overHit || tiltHit)) {
    const ds = DS_TOPIC.test(q);
    out.topic = ds ? 'datastores' : 'clusters'; say('대상', ds ? '데이터스토어' : '클러스터');
    if (ds && DS_FULL.test(q)) { out.infraMode = 'forecast'; say('보기', '90일 안에 가득 찰 예상, 가까운 순'); cut(new RegExp(DS_FULL.source, 'g')); }
    if (!ds && overHit) { out.infraMode = 'overcommit'; say('보기', '과할당 많음(vCPU 4:1·메모리 100% 넘음), 큰 순'); cut(/(?<![가-힣])(?:된|많은|높은|심한|곳)(?![가-힣])/g); }
    if (!ds && !overHit && !tiltHit && CL_RUNWAY.test(q)) { out.infraMode = 'runway'; say('보기', `호스트 1대 장애 시 100% 에 닿을 예상(추정, ${RUNWAY_ASK_DAYS}일 안), 가까운 순`); cut(new RegExp(CL_RUNWAY.source, 'g')); cut(/(?<![가-힣])(?:여유가?|곳|것)(?![가-힣])/g); }
    if (!ds && tiltHit) { out.infraMode = 'imbalance'; say('보기', '호스트 간 사용률이 쏠림(차이 30%p·가장 높은 곳 70% 넘음), 차이 큰 순'); cut(/(?<![가-힣])(?:된|심한|곳|호스트\s*간|호스트끼리)(?![가-힣])/g); }
    if (!ds && CL_HA_OFF.test(q)) { out.haOff = true; say('조건', 'HA 꺼짐'); cut(new RegExp(CL_HA_OFF.source, 'g')); }
    if (!out.infraMode && (INFRA_ALL.test(q) || /정상/.test(q))) { out.infraMode = 'all'; say('보기', '전체'); cut(/정상/g); }
    if (!out.infraMode && !out.haOff) say('보기', ds ? '사용률 85% 이상·접근 불가' : 'N+1 부족·빠듯함·1대만 일함');
    cut(ds ? DS_WORDS : CL_WORDS); cut(new RegExp((ds ? DS_TOPIC : CL_TOPIC).source, 'g'));
  }
  if (!out.topic && MM_TOPIC.test(q)) {
    out.topic = 'maint'; say('대상', '유지보수 모드 호스트');
    cut(new RegExp(MM_TOPIC.source, 'g'));
    if (MM_LONG.test(q)) { out.maintLong = true; say('조건', '기준 일수 넘음'); cut(new RegExp(MM_LONG.source, 'g')); }
  }
  if (!out.topic && AL_TOPIC.test(q)) {
    out.topic = 'vcalarms'; say('대상', 'vCenter 경보');
    cut(new RegExp(AL_TOPIC.source, 'g'));
    if (AL_RED.test(q)) { out.alarmStatus = 'red'; say('상태', '빨강(위험)'); cut(new RegExp(AL_RED.source, 'g')); }
    else if (AL_YELLOW.test(q)) { out.alarmStatus = 'yellow'; say('상태', '노랑(경고)'); cut(new RegExp(AL_YELLOW.source, 'g')); }
    if (AL_UNACK.test(q)) { out.alarmUnacked = true; say('조건', 'vCenter 에서 확인 안 됨'); cut(new RegExp(AL_UNACK.source, 'g')); }
  }
  for (const [re, topic, label] of TOPICS) {
    if (re.test(q)) { if (!out.topic) out.topic = topic; cut(new RegExp(re.source, 'g')); if (out.topic === topic) say('대상', label); }
  }
  for (const [re, st, label] of STATES) {
    if (re.test(q)) { out.states.push(st); say('상태', label); cut(new RegExp(re.source, 'g')); }
  }
  for (const [re, type, label] of TYPES) {
    if (re.test(q)) { out.types.push(type); say('종류', label); cut(new RegExp(re.source, 'g')); }
  }

  // 기간
  let m;
  if ((m = q.match(/(?:지난|최근|last|past)\s*(\d{1,3})\s*(분|시간|일|주|개월|달|minutes?|mins?|hours?|hrs?|days?|weeks?)/))) {
    const n = Number(m[1]);
    const unit = /분|min/.test(m[2]) ? 60000 : /시간|hour|hr/.test(m[2]) ? 3600000 : /주|week/.test(m[2]) ? 7 * DAY : /개월|달/.test(m[2]) ? 30 * DAY : DAY;
    out.since = at - Math.min(n * unit, 90 * DAY);
    say('기간', `지난 ${n}${m[2]}`); cut(m[0]);
  } else if (/어제|yesterday/.test(q)) {
    out.until = kstMidnight(at); out.since = out.until - DAY; say('기간', '어제'); cut(/어제|yesterday/g);
  } else if (/오늘|today/.test(q)) {
    out.since = kstMidnight(at); say('기간', '오늘'); cut(/오늘|today/g);
  } else if (/이번\s*주|this\s*week|일주일/.test(q)) {
    out.since = at - 7 * DAY; say('기간', '지난 7일'); cut(/이번\s*주|this\s*week|일주일/g);
  }

  // 법인·데이터센터 — 코드는 낱말 경계(- _ 포함)로만, 이름은 그대로 들어 있을 때
  const bound = (code) => new RegExp(`(?<![a-z0-9_\\-])${code.toLowerCase().replace(/[^a-z0-9]/g, '')}(?![a-z0-9_\\-])`);
  for (const d of ctx.dcs || []) {
    const re = bound(d.code);
    const nm = (d.name || '').toLowerCase();
    if (re.test(q) || (nm.length >= 2 && q.includes(nm))) { out.dcIds.push(d.id); say('데이터센터', d.code); q = q.replace(re, ' '); if (nm.length >= 2) q = q.split(nm).join(' '); }
  }
  for (const c of ctx.corps || []) {
    const re = bound(c.code);
    const nm = (c.name || '').toLowerCase();
    const short = nm.replace(/\s*법인$/, '');
    if (re.test(q) || (nm.length >= 2 && q.includes(nm)) || (short.length >= 2 && q.includes(short))) {
      out.corpIds.push(c.id); say('법인', c.code);
      q = q.replace(re, ' '); for (const s of [nm, short]) if (s.length >= 2) q = q.split(s).join(' ');
    }
  }
  cut(/법인|데이터\s*센터|센터|(?<![a-z])(?:corp|dc)(?![a-z])/g);

  // 주제 기본값과 지표 낱말 정리
  if (!out.topic) out.topic = 'devices';
  if (out.top) {
    out.top.metric = bare[0] || out.conds[0]?.metric || 'cpu';
    say('정렬', `${METRIC_LABEL[out.top.metric]} 높은 순 ${out.top.n}개`);
  } else if (bare.length) {
    out.metrics = [...new Set(bare)];
    if (out.topic === 'devices' && !out.states.length && !out.conds.length) { out.top = { n: 10, metric: bare[0] }; say('정렬', `${METRIC_LABEL[bare[0]]} 높은 순 10개`); }
    else say('지표', out.metrics.map((x) => METRIC_LABEL[x]).join(', '));
  }
  if (out.count) say('답', '개수');

  // 이름처럼 보이는 낱말(하이픈·숫자가 든 3자 이상) — 장비 이름 일부로 찾는다.
  out.names = [];
  q = q.replace(/(?<=\s)([a-z0-9][a-z0-9_.\-]{2,63})(?=\s)/g, (w) => {
    if (/[\-_.]/.test(w) || (/\d/.test(w) && /[a-z]/.test(w))) { out.names.push(w); return ' '; }
    return w;
  });
  if (out.names.length) say('이름', out.names.join(', '));

  out.unknown = q.split(' ').map((w) => w.replace(PARTICLE, '')).filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w) && !/^[%~·\-()]+$/.test(w));
  // 서비스 이름은 'ERP'·'인사' 처럼 하이픈·숫자가 없는 낱말이 많다 — 남은 낱말을 이름 조각으로 쓴다(VM 변경·크기는 'shop VM 변경' 처럼 VM 이름·서비스 조각).
  if ((out.topic === 'services' || out.topic === 'vmchanges' || out.topic === 'rightsize' || (out.topic === 'vms' && out.vmNet)) && out.unknown.length) {
    out.names.push(...out.unknown.slice(0, 4)); out.unknown = [];
    say('이름', out.names.join(', '));
  }
  return out;
}
