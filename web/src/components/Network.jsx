import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox } from './ui.jsx';
import { ago } from './health.jsx';

const n = (v) => (v == null ? '—' : v);
const pct = (v) => (v == null ? '—' : `${v}%`);
const HL = { ok: ['정상', 'good'], warning: ['경고', 'warn'], critical: ['심각', 'bad'] };
const Hb = ({ h }) => (HL[h] ? <span className={`badge ${HL[h][1]}`}>{HL[h][0]}</span> : '—');
const portsText = (p) => (p ? `up ${n(p.up)} · down ${n(p.down)} · 관리자 끔 ${n(p.adminDown)}` : '—');

/** 장비 상세 — 스위치 포트·오류. 수집 결과가 없으면 그리지 않는다. */
export function SwitchCard({ network }) {
  if (!network) return null;
  const p = network.ports;
  return (
    <Card title="스위치 포트">
      {network.stale && <div className="warn-box">마지막 수집이 {ago(network.observedAt)}입니다. 아래 값은 오래됐을 수 있습니다.</div>}
      <dl className="kv">
        <dt>물리 포트</dt><dd>{portsText(p)}</dd>
        <dt>err-disabled</dt><dd>{p?.errDisabled ? <b className="bad-text">{p.errDisabled}개 — {network.errDisabled.join(', ')}</b> : n(p?.errDisabled)}</dd>
        <dt>오류 증가</dt><dd>{network.errorsDelta == null ? <span className="muted">— (첫 수집이거나 카운터가 초기화됨)</span> : `직전 수집 이후 +${network.errorsDelta}`}</dd>
        <dt>수집</dt><dd title={fmtTime(network.observedAt)}>{ago(network.observedAt)}</dd>
      </dl>
      {network.topErrors.length > 0 && (
        <Table
          rows={network.topErrors}
          rowKey={(r) => r.name}
          columns={[{ key: 'name', title: '포트' }, { key: 'delta', title: '오류 증가' }]}
        />
      )}
    </Card>
  );
}

/** 법인 개요 — 스위치별 포트 현황. 수집 중인 스위치가 없으면 그리지 않는다. */
export function CorpNetwork({ corp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/network`).then(setData, setError); }, [corp.id]);
  if (error) return <ErrorBox error={error} />;
  if (!data || data.items.length === 0) return null;
  const t = data.total;
  return (
    <Card title="네트워크 스위치">
      <p>
        스위치 {t.switches}대 · 포트 up {t.up} · down {t.down} · 관리자 끔 {t.adminDown} · err-disabled <b className={t.errDisabled ? 'bad-text' : ''}>{t.errDisabled}</b>
        {t.stale > 0 && <span className="muted"> · 오래됐거나 못 읽은 {t.stale}대는 합계에서 뺌</span>}
      </p>
      <Table
        rows={data.items}
        rowKey={(r) => r.deviceId}
        limit={10}
        columns={[
          { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${corp.id}/devices/${r.deviceId}`}>{r.name}</a> },
          { key: 'dc', title: '데이터센터' },
          { key: 'health', title: '환경', sort: (r) => ({ critical: 0, warning: 1, ok: 2 })[r.health], render: (r) => <Hb h={r.health} /> },
          { key: 'up', title: 'up', sort: (r) => r.ports?.up ?? null, render: (r) => n(r.ports?.up) },
          { key: 'down', title: 'down', sort: (r) => r.ports?.down ?? null, render: (r) => n(r.ports?.down) },
          { key: 'errDisabled', title: 'err-disabled', sort: (r) => r.ports?.errDisabled ?? null, render: (r) => (r.ports?.errDisabled ? <b className="bad-text">{r.ports.errDisabled}</b> : n(r.ports?.errDisabled)) },
          { key: 'errorsDelta', title: '오류 증가', render: (r) => (r.errorsDelta == null ? '—' : `+${r.errorsDelta}`) },
          { key: 'cpu', title: 'CPU', render: (r) => pct(r.cpu) },
          { key: 'observedAt', title: '수집', render: (r) => <span className={r.stale ? 'warn-fact' : ''} title={fmtTime(r.observedAt)}>{ago(r.observedAt)}</span> },
        ]}
      />
    </Card>
  );
}

/** 질문 결과 — 여러 법인의 스위치. */
export function PortRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => `${r.corpId}-${r.deviceId}`} limit={50} empty="조건에 맞는 스위치가 없습니다." columns={[
      { key: 'corpCode', title: '법인' },
      { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
      { key: 'health', title: '환경', sort: (r) => ({ critical: 0, warning: 1, ok: 2 })[r.health], render: (r) => <Hb h={r.health} /> },
      { key: 'errDisabled', title: 'err-disabled', sort: (r) => r.ports?.errDisabled ?? null, render: (r) => (r.ports?.errDisabled ? <b className="bad-text">{r.ports.errDisabled} — {r.errDisabled.slice(0, 3).join(', ')}</b> : n(r.ports?.errDisabled)) },
      { key: 'errorsDelta', title: '오류 증가', render: (r) => (r.errorsDelta == null ? '—' : `+${r.errorsDelta}`) },
      { key: 'ports', title: '포트', nosort: true, render: (r) => portsText(r.ports) },
      { key: 'observedAt', title: '수집', render: (r) => <span className={r.stale ? 'warn-fact' : ''} title={fmtTime(r.observedAt)}>{ago(r.observedAt)}</span> },
    ]} />
  );
}
