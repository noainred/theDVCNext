import React, { useCallback, useEffect, useState } from 'react';
import { get, post, fmtTime } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card, Field } from '../../components/ui.jsx';
import { ago } from '../../components/health.jsx';

/** 법인 엣지 — 목록은 법인을 볼 수 있으면 누구나, 토큰 발급·폐기는 중앙 관리자만. */
export default function Agents({ corp, me }) {
  const [rows, setRows] = useState([]);
  const [name, setName] = useState('');
  const [issued, setIssued] = useState(null);
  const [error, setError] = useState(null);
  const canIssue = me.globalRole === 'central_admin';
  const base = `/api/corps/${corp.id}/agents`;
  const load = useCallback(() => get(base).then(setRows, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const issue = async () => {
    setError(null);
    try { setIssued(await post(base, { name })); setName(''); load(); } catch (e) { setError(e); }
  };
  const revoke = async (a) => {
    if (!window.confirm(`${a.name} 토큰을 폐기할까요? 그 엣지는 바로 중앙과 통신할 수 없게 됩니다.`)) return;
    try { await post(`${base}/${a.id}/revoke`); load(); } catch (e) { setError(e); }
  };
  return (
    <Card title={`엣지 ${rows.filter((a) => !a.revoked).length}대`}>
      <ErrorBox error={error} />
      <p className="muted">법인 네트워크 안에서 장비 상태를 모아 중앙에 요약만 보내는 서버입니다. 실행 방법은 저장소의 edge/README.md 를 보세요.</p>
      {canIssue && (
        <div className="actions" style={{ marginBottom: 12, alignItems: 'end' }}>
          <Field label="새 엣지 이름"><input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${corp.code.toLowerCase()}-edge-01`} /></Field>
          <button className="primary" onClick={issue} disabled={!name}>토큰 발급</button>
        </div>
      )}
      {issued && (
        <div className="note">
          <b>{issued.name}</b> 토큰입니다. 이 화면을 벗어나면 다시 볼 수 없으니 지금 엣지 서버의 AGENT_TOKEN 에 넣으세요.
          <div className="token" style={{ marginTop: 6 }}>{issued.token}</div>
          <button style={{ marginTop: 6 }} onClick={() => setIssued(null)}>닫기</button>
        </div>
      )}
      <Table
        rows={rows}
        columns={[
          { key: 'name', title: '이름' },
          { key: 'online', title: '상태', sort: (a) => (a.revoked ? 2 : a.online ? 0 : 1), render: (a) => (a.revoked ? <span className="badge">폐기</span> : a.online ? <span className="badge good">온라인</span> : <span className="badge warn">끊김</span>) },
          { key: 'lastSeenAt', title: '마지막 접속', render: (a) => <span title={fmtTime(a.lastSeenAt)}>{ago(a.lastSeenAt)}</span> },
          { key: 'lastSummary', title: '마지막 보고', nosort: true, render: (a) => (a.lastSummary ? `반영 ${a.lastSummary.accepted} · 장애 ${a.lastSummary.down}${a.lastSummary.unknownNames ? ` · 모르는 이름 ${a.lastSummary.unknownNames}` : ''}` : '—') },
          { key: 'lastVersion', title: '버전' },
          { key: 'lastIp', title: '접속 IP' },
          ...(canIssue ? [{ key: 'act', title: '', nosort: true, render: (a) => (!a.revoked && <button className="danger" onClick={() => revoke(a)}>폐기</button>) }] : []),
        ]}
      />
    </Card>
  );
}
