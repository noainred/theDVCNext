import React, { useEffect, useState } from 'react';
import { get, fmtTime, label } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox } from './ui.jsx';
import { ago } from './health.jsx';

const STATE = { expired: ['만료됨', 'bad'], expiring: ['만료 임박', 'warn'], error: ['못 읽음', ''], ok: ['정상', 'good'] };
const ymd = (ms) => (ms ? new Date(ms).toLocaleDateString('ko-KR') : '—');
export const daysText = (d) => (d == null ? '—' : d < 0 ? `${Math.round(-d)}일 지남` : `${Math.floor(d)}일 남음`);
const StateBadge = ({ s }) => <span className={`badge ${STATE[s][1]}`}>{STATE[s][0]}</span>;

/** 장비 상세 — 관리 주소의 TLS 서버 인증서. 점검 결과가 없으면 그리지 않는다. */
export function CertCard({ tls, warnDays = 30 }) {
  if (!tls) return null;
  return (
    <Card title="TLS 인증서(관리 주소)">
      {tls.error ? (
        <p className="muted">읽지 못함 — {tls.error}. 관리 포트가 TLS 가 아니면 이 항목은 비워 둬도 됩니다. 점검 {ago(tls.checkedAt)}</p>
      ) : (
        <dl className="kv">
          <dt>만료</dt><dd><b className={tls.daysLeft < 0 ? 'bad-text' : warnDays > 0 && tls.daysLeft <= warnDays ? 'warn-fact' : ''}>{ymd(tls.notAfter)} · {daysText(tls.daysLeft)}</b></dd>
          <dt>주체(CN)</dt><dd>{tls.subject || '—'}</dd>
          <dt>발급자</dt><dd>{tls.selfSigned ? '자체 서명' : tls.issuer || '—'}</dd>
          <dt>신뢰</dt><dd>{tls.trusted ? '엣지의 신뢰 저장소로 검증됨' : `검증 안 됨${tls.authError ? `(${tls.authError})` : ''}`}</dd>
          {tls.san && <><dt>대체 이름</dt><dd className="wrap">{tls.san}</dd></>}
          <dt>프로토콜</dt><dd>{tls.protocol || '—'}{tls.handshakeMs != null ? ` · 핸드셰이크 ${tls.handshakeMs}ms` : ''}</dd>
          <dt>점검</dt><dd title={fmtTime(tls.checkedAt)}>{ago(tls.checkedAt)}</dd>
        </dl>
      )}
    </Card>
  );
}

/** 법인 인증서 현황 — 만료·임박·못 읽음 먼저. 정상은 펼쳐 볼 수 있다. */
export function CorpCerts({ corp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => { get(`/api/corps/${corp.id}/certs`).then(setData, setError); }, [corp.id]);
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;
  const c = data.counts;
  const rows = all ? data.items : data.items.filter((x) => x.state !== 'ok');
  return (
    <Card title="TLS 인증서" actions={data.items.length > 0 && <button onClick={() => setAll(!all)}>{all ? '주의 항목만' : `전체 ${data.items.length}대 보기`}</button>}>
      {data.items.length === 0 ? (
        <p className="muted">아직 점검 결과가 없습니다. 엣지가 장비 관리 주소로 TLS 인증서를 읽어 옵니다(기본 6시간마다).</p>
      ) : (
        <>
          <p>만료됨 <b className={c.expired ? 'bad-text' : ''}>{c.expired}</b> · 만료 임박 <b className={c.expiring ? 'warn-fact' : ''}>{c.expiring}</b> · 못 읽음 {c.error} · 정상 {c.ok}</p>
          <Table
            rows={rows}
            rowKey={(r) => r.deviceId}
            empty="주의할 인증서가 없습니다."
            limit={20}
            columns={[
              { key: 'state', title: '상태', sort: (r) => ({ expired: 0, expiring: 1, error: 2, ok: 3 })[r.state], render: (r) => <StateBadge s={r.state} /> },
              { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${corp.id}/devices/${r.deviceId}`}>{r.name}</a> },
              { key: 'dc', title: '데이터센터' },
              { key: 'type', title: '종류', render: (r) => label(r.type) },
              { key: 'daysLeft', title: '남은 기간', render: (r) => (r.error ? '—' : <span title={`경고 ${r.warnDays}일 전`}>{daysText(r.daysLeft)}</span>) },
              { key: 'notAfter', title: '만료일', render: (r) => ymd(r.notAfter) },
              { key: 'issuer', title: '발급자', sort: (r) => (r.selfSigned ? '자체 서명' : r.issuer), render: (r) => (r.error ? <span className="muted">{r.error}</span> : r.selfSigned ? '자체 서명' : r.issuer || '—') },
              { key: 'checkedAt', title: '점검', render: (r) => <span title={fmtTime(r.checkedAt)}>{ago(r.checkedAt)}</span> },
            ]}
          />
        </>
      )}
    </Card>
  );
}

/** 현황 — 법인별 인증서 요약. 만료·임박·못 읽음이 하나도 없으면 그리지 않는다. */
export function CertSummary() {
  const [rows, setRows] = useState([]);
  useEffect(() => { get('/api/certs/summary').then(setRows, () => setRows([])); }, []);
  const warn = rows.filter((r) => r.expired + r.expiring > 0);
  if (!warn.length) return null;
  const total = warn.reduce((a, r) => ({ expired: a.expired + r.expired, expiring: a.expiring + r.expiring }), { expired: 0, expiring: 0 });
  return (
    <Card title={`TLS 인증서 — 만료됨 ${total.expired} · 만료 임박 ${total.expiring}`}>
      <Table
        rows={warn}
        rowKey={(r) => r.corpId}
        columns={[
          { key: 'code', title: '법인', render: (r) => <a href={`#/corps/${r.corpId}/ops`}>{r.code} · {r.name}</a> },
          { key: 'expired', title: '만료됨', render: (r) => (r.expired ? <b className="bad-text">{r.expired}</b> : '0') },
          { key: 'expiring', title: '만료 임박', render: (r) => (r.expiring ? <b className="warn-fact">{r.expiring}</b> : '0') },
          { key: 'error', title: '못 읽음' },
          { key: 'ok', title: '정상' },
        ]}
      />
    </Card>
  );
}
