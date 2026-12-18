import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import { Card } from './ui.jsx';
import Table from './Table.jsx';

// 데이터스토어별 용량 — vCenter 장비 상세 카드와 현황의 '문제 있는 데이터스토어' 카드.
// vCenter 장비의 디스크 사용률은 합계라, 작은 데이터스토어 한 곳이 가득 차도 가려진다 — 그래서 한 곳씩 본다.
const tb = (gb) => (gb === null || gb === undefined ? '—' : gb >= 1024 ? `${Math.round((gb / 1024) * 10) / 10}TB` : `${Math.round(gb)}GB`);

// 가득 참 예상 날수 — 직선 추정이라 소수점은 의미가 없다. 1년 넘게 남은 것은 날수를 적지 않는다.
const daysText = (n) => (n < 1 ? '하루 안' : n > 365 ? '1년 넘게' : `약 ${Math.round(n)}일`);

function UsedBar({ pct, warn }) {
  if (pct === null || pct === undefined) return <span className="muted">—</span>;
  const cls = pct >= warn ? 'bad' : pct >= warn - 10 ? 'warn' : 'good';
  return (
    <span className="ds-used" title={`${pct}%`}>
      <span className="ds-bar"><span className={`ds-fill ${cls}`} style={{ width: `${Math.min(100, pct)}%` }} /></span>
      <b>{pct}%</b>
    </span>
  );
}

function stateOf(d) {
  if (d.accessible === false) return d.maintenance === 'inMaintenance' ? <span className="badge">유지보수</span> : <span className="badge bad">접근 불가</span>;
  if (d.maintenance && d.maintenance !== 'normal') return <span className="badge warn">{d.maintenance}</span>;
  return <span className="muted">정상</span>;
}

export function DatastoreTable({ rows, warn = 85, showVcenter = false }) {
  return (
    <Table rows={rows} rowKey={(d) => `${d.vcenterId}-${d.key}`} empty="데이터스토어 정보가 없습니다." columns={[
      // 이름 → 컴퓨팅 › 가상화 그 vCenter 에서 이 데이터스토어 패널(추이·쓰는 VM)을 연 채로
      { key: 'name', title: '데이터스토어', render: (d) => <><a href={`#/compute/virtual?vc=${d.vcenterId}&ds=${encodeURIComponent(d.key)}`} title="컴퓨팅 › 가상화에서 추이·쓰는 VM 보기"><b>{d.name}</b></a>{d.type && <span className="muted small"> · {d.type}</span>}</> },
      ...(showVcenter ? [{ key: 'vcenterName', title: 'vCenter', render: (d) => <><a href={`#/corps/${d.corpId}/devices/${d.vcenterId}`}>{d.vcenterName}</a> <span className="muted small">{d.corpCode}{d.datacenterCode ? ` › ${d.datacenterCode}` : ''}</span></> }] : []),
      { key: 'usedPct', title: '사용률', render: (d) => <UsedBar pct={d.usedPct} warn={warn} /> },
      { key: 'freeGb', title: '남은 양', render: (d) => tb(d.freeGb) },
      { key: 'capacityGb', title: '용량', render: (d) => tb(d.capacityGb) },
      { key: 'provisionedPct', title: '프로비저닝', render: (d) => (d.provisionedPct === null ? <span className="muted">—</span> : <span className={d.provisionedPct > 100 ? 'warn-text' : ''} title="(사용 + 씬 미할당) / 용량 — 100% 를 넘으면 과할당">{d.provisionedPct}%</span>) },
      {
        key: 'forecast', title: '가득 참 예상', sort: (d) => d.forecast?.daysToFull ?? null,
        render: (d) => (d.forecast ? <span className={d.forecast.daysToFull <= 14 ? 'warn-text' : ''} title={`하루 +${d.forecast.slopePerDay}%p · R² ${d.forecast.r2} — 최근 30일 직선 추정`}>{daysText(d.forecast.daysToFull)}</span> : <span className="muted">—</span>),
      },
      { key: 'state', title: '상태', sort: (d) => (d.accessible === false ? 0 : 1), render: stateOf },
    ]} />
  );
}

/** vCenter 장비 상세 — 이 vCenter 의 데이터스토어. warn 은 이 장비에 적용되는 기준(감시 정책). */
export function VcenterDatastores({ rows, warn }) {
  if (!rows?.length) return null;
  const over = rows.filter((d) => d.accessible !== false && d.usedPct !== null && warn && d.usedPct >= warn).length;
  const bad = rows.filter((d) => d.accessible === false && d.maintenance !== 'inMaintenance').length;
  return (
    <Card title={`데이터스토어 ${rows.length}개`} actions={<span className="muted small">{warn ? `경고 ${warn}%` : '경고 끔'}{over ? ` · 넘음 ${over}` : ''}{bad ? ` · 접근 불가 ${bad}` : ''} · {fmtTime(rows[0].updatedAt)}</span>}>
      <DatastoreTable rows={rows} warn={warn || 101} />
      <p className="muted small" style={{ marginBottom: 0 }}>장비의 디스크 사용률은 접근 가능한 데이터스토어 합계입니다. 한 곳만 가득 찬 것은 여기와 '데이터스토어 용량' 이벤트로 봅니다.
        가득 참 예상은 최근 30일 하루 최고 사용률을 직선으로 이은 추정(7일 이상·꾸준히 늘 때만)이며, 감시 정책의 '가득 참 예고' 날수 안이면 예고 이벤트가 열립니다.</p>
    </Card>
  );
}

/** 현황 — 기본 기준(85%) 이상이거나 접근 불가인 데이터스토어. 없으면 숨긴다. */
export function HotDatastores({ corpId = '' }) {
  const [d, setD] = useState(null);
  useEffect(() => { get(`/api/datastores/hot${corpId ? `?corpId=${corpId}` : ''}`).then(setD, () => setD(null)); }, [corpId]);
  if (!d?.total) return null;
  return (
    <Card title={`문제 있는 데이터스토어 ${d.total}곳`} actions={<span className="muted small">전체 {d.all}곳 중 · 사용률 {d.pct}% 이상 또는 접근 불가</span>}>
      <DatastoreTable rows={d.rows} warn={d.pct} showVcenter />
      {d.total > d.rows.length && <p className="muted small">높은 순 {d.rows.length}곳만 보입니다.</p>}
      <p className="muted small" style={{ marginBottom: 0 }}>기준은 기본값(85%)입니다. 법인·태그별 감시 정책으로 기준을 바꿨으면 이벤트는 그 기준으로 열립니다.</p>
    </Card>
  );
}
