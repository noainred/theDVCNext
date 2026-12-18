import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox } from './ui.jsx';
import { ago } from './health.jsx';

const TIB = 1024 ** 4;
export const tib = (b) => (b == null ? '—' : `${(b / TIB).toFixed(b >= 100 * TIB ? 0 : 1)} TiB`);
const HL = { ok: ['정상', 'good'], warning: ['경고', 'warn'], critical: ['심각', 'bad'] };
const Hb = ({ h }) => (HL[h] ? <span className={`badge ${HL[h][1]}`}>{HL[h][0]}</span> : '—');
const KIND = { unity: 'Dell Unity', powerstore: 'Dell PowerStore' };

/** 사용률 막대 — 임계치(감시 정책의 disk)를 넘으면 경고 색. 임계치가 없으면 색만 기본. 값이 없으면 '—'. */
export function UsageBar({ pct, threshold }) {
  if (pct == null) return <span className="muted">—</span>;
  const tone = threshold != null && pct >= threshold ? 'over' : threshold != null && pct >= threshold - 10 ? 'warn' : '';
  return (
    <span className="budget" title={threshold != null ? `임계치 ${threshold}%` : '임계치 없음'}>
      <span className={`budget-bar ${tone}`}><i style={{ width: `${Math.min(100, pct)}%` }} /></span>{pct}%
    </span>
  );
}

const alertText = (a) => (a ? `심각 ${a.critical ?? '—'} · 주요 ${a.major ?? '—'} · 경미 ${a.minor ?? '—'}` : '—');

/** 장비 상세 — 스토리지 REST 로 읽은 용량·풀·미해결 경보. 수집 결과가 없으면 그리지 않는다. */
export function StorageCard({ storage, threshold }) {
  if (!storage) return null;
  return (
    <Card title="스토리지 용량">
      {storage.stale && <div className="warn-box">마지막 수집이 {ago(storage.observedAt)}입니다. 아래 값은 오래됐을 수 있습니다.</div>}
      <dl className="kv">
        <dt>종류</dt><dd>{KIND[storage.kind] || '—'}</dd>
        <dt>사용</dt><dd><UsageBar pct={storage.usedPct} threshold={threshold} /> · {tib(storage.usedBytes)} / {tib(storage.totalBytes)}</dd>
        {storage.alerts && <><dt>미해결 경보</dt><dd>{alertText(storage.alerts)}</dd></>}
        <dt>수집</dt><dd title={fmtTime(storage.observedAt)}>{ago(storage.observedAt)}</dd>
      </dl>
      {storage.pools.length > 0 && (
        <Table
          rows={storage.pools}
          rowKey={(r) => r.name}
          limit={20}
          columns={[
            { key: 'name', title: '풀' },
            { key: 'health', title: '상태', sort: (r) => ({ critical: 0, warning: 1, ok: 2 })[r.health], render: (r) => <Hb h={r.health} /> },
            { key: 'usedPct', title: '사용률', render: (r) => <UsageBar pct={r.usedPct} threshold={threshold} /> },
            { key: 'usedBytes', title: '사용', render: (r) => tib(r.usedBytes) },
            { key: 'totalBytes', title: '전체', render: (r) => tib(r.totalBytes) },
          ]}
        />
      )}
    </Card>
  );
}

/** 법인 개요 — 스토리지별 용량과 합계. 수집 중인 스토리지가 없으면 그리지 않는다. */
export function CorpStorage({ corp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/storage`).then(setData, setError); }, [corp.id]);
  if (error) return <ErrorBox error={error} />;
  if (!data || data.items.length === 0) return null;
  const t = data.total;
  return (
    <Card title="스토리지 용량">
      <p>
        합계 <b>{tib(t.usedBytes)}</b> / {tib(t.totalBytes)}{t.usedPct != null ? ` (${t.usedPct}%)` : ''} · 스토리지 {t.counted}대
        {t.excluded > 0 && <span className="muted"> · 오래됐거나 못 읽은 {t.excluded}대는 합계에서 뺌</span>}
      </p>
      <Table
        rows={data.items}
        rowKey={(r) => r.deviceId}
        limit={10}
        columns={[
          { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${corp.id}/devices/${r.deviceId}`}>{r.name}</a> },
          { key: 'dc', title: '데이터센터' },
          { key: 'health', title: '상태', sort: (r) => ({ critical: 0, warning: 1, ok: 2 })[r.health], render: (r) => <Hb h={r.health} /> },
          { key: 'usedPct', title: '사용률', render: (r) => (r.error ? r.error : <UsageBar pct={r.usedPct} threshold={r.diskThreshold} />) },
          { key: 'totalBytes', title: '전체', render: (r) => tib(r.totalBytes) },
          { key: 'pools', title: '풀', sort: (r) => r.pools?.length || null, render: (r) => r.pools?.length || '—' },
          { key: 'observedAt', title: '수집', render: (r) => <span className={r.stale ? 'warn-fact' : ''} title={fmtTime(r.observedAt)}>{ago(r.observedAt)}</span> },
        ]}
      />
    </Card>
  );
}
