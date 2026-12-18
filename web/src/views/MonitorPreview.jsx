import React from 'react';
import Table from '../components/Table.jsx';

const M = { cpu: ['CPU', '%'], memory: ['메모리', '%'], disk: ['디스크', '%'], ready: ['CPU 준비율', '%'], latency: ['디스크 지연', 'ms'] };
const v1 = (v) => Math.round(v * 10) / 10;

/** 감시 정책 미리보기 결과 — 서버 policy/preview.js 의 응답. */
export default function MonitorPreview({ r }) {
  const metrics = Object.keys(r.thresholds);
  if (!metrics.length) return <p className="muted">CPU·메모리·디스크·준비율·지연 임계치를 하나 이상 넣어야 미리볼 수 있습니다(수집 주기·인증서·포트 오류는 미리보기 대상이 아닙니다).</p>;
  const perDay = r.history.episodes / r.days;
  return (
    <div className="preview">
      <p>
        대상 장비 <b>{r.devices}대</b>{r.tagFilter && ` (태그 ${r.tagFilter})`} ·
        지금 넘는 장비 <b className={r.now.breaching ? 'bad-text' : ''}>{r.now.breaching}대</b> ·
        지난 {r.days}일 울렸을 횟수 <b>{r.history.episodes}번</b>(장비 {r.history.devices}대, 하루 평균 {perDay < 10 ? v1(perDay) : Math.round(perDay)}번)
      </p>
      <p className="muted small">
        지표별 — {metrics.map((m) => `${M[m][0]} ≥ ${r.thresholds[m]}${M[m][1]}: 지금 ${r.now.byMetric[m]}대 · 7일 ${r.history.byMetric[m].episodes}번`).join(' / ')}.
        과거는 1시간 최댓값 기준 추정이라 실제보다 많게 셀 수 있습니다.{r.forMinutes ? ` 지속 시간 ${r.forMinutes}분은 ${Math.max(1, Math.ceil(r.forMinutes / 60))}시간 연속으로 봤습니다.` : ''}
      </p>
      {r.history.corps.length > 0 && <p className="small">법인별: {r.history.corps.map((c) => `${c.code} ${c.episodes}번(${c.devices}대)`).join(' · ')}</p>}
      <div className="grid2">
        <div>
          <h4>지금 넘는 장비</h4>
          <Table
            rows={r.now.top}
            empty="없음"
            rowKey={(x) => x.deviceId}
            columns={[
              { key: 'name', title: '장비', render: (x) => `${x.corpCode} ${x.name}` },
              { key: 'metric', title: '지표', render: (x) => M[x.metric][0] },
              { key: 'value', title: '값', render: (x) => `${v1(x.value)}${M[x.metric][1]}` },
            ]}
          />
        </div>
        <div>
          <h4>지난 {r.days}일 가장 자주 울렸을 장비</h4>
          <Table
            rows={r.history.top}
            empty="없음"
            rowKey={(x) => x.deviceId}
            columns={[
              { key: 'name', title: '장비', render: (x) => `${x.corpCode} ${x.name}` },
              { key: 'episodes', title: '횟수' },
              { key: 'hours', title: '넘은 시간', render: (x) => `${x.hours}시간` },
              { key: 'metrics', title: '지표', sort: (x) => x.metrics.join(), render: (x) => x.metrics.map((m) => M[m][0]).join(', ') },
            ]}
          />
        </div>
      </div>
    </div>
  );
}
