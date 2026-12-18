# 컴퓨팅 메뉴 시안

Claude Design 캔버스(서비스 지도 · 가상화 · 물리 서버)의 원본입니다. 화면 구현(`web/src/views/ComputePage.jsx`)의 기준이며, 값은 모두 합성입니다.

- `Main.dc.html` — 서비스 지도(서비스 = VM·물리 서버 묶음, 구성원 칸) · 서비스 상세(구성원 → 실행 호스트 → 저장소, 쏠림 경고)
- `Virtual.dc.html` — 가상화(vCenter → 클러스터 → 호스트 → VM 칸)
- `Servers.dc.html` — 물리 서버(데이터센터별 타일 · 하드웨어 다섯 부분 · 보증·EOL)
