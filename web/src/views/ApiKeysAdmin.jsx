import React, { useCallback, useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import Table from '../components/Table.jsx';

const day = (t) => (t ? new Date(t).toLocaleDateString('ko-KR') : '—');

/** 읽기 전용 API 키 — 외부 도구가 현황을 GET 으로 가져간다. 키는 발급할 때 한 번만 보인다. */
export default function ApiKeysAdmin({ corps }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ name: '', days: 90, all: true, corpIds: [] });
  const [issued, setIssued] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get('/api/api-keys').then(setRows, setError), []);
  useEffect(() => { load(); }, [load]);
  const toggle = (id) => setForm({ ...form, corpIds: form.corpIds.includes(id) ? form.corpIds.filter((x) => x !== id) : [...form.corpIds, id] });
  const create = async (e) => {
    e.preventDefault(); setError(null); setIssued(null); setBusy(true);
    try {
      const r = await post('/api/api-keys', { name: form.name.trim(), days: Number(form.days), corpIds: form.all ? null : form.corpIds });
      setIssued(r); setForm({ name: '', days: 90, all: true, corpIds: [] }); await load();
    } catch (x) { setError(x); } finally { setBusy(false); }
  };
  const revoke = async (k) => {
    setError(null);
    try { await post(`/api/api-keys/${k.id}/revoke`, {}); await load(); } catch (x) { setError(x); }
  };
  return (
    <>
      <h2>API 키</h2>
      <ErrorBox error={error} />
      <Card title="새 키 발급">
        <p className="muted small">외부 CMDB·보고 도구가 사람 계정 없이 현황을 <b>조회만</b> 하게 합니다. 요청 머리글 Authorization: Bearer (키). 허용 경로는 현황·법인·데이터센터·장비(목록·상세·추이·CSV)·이벤트·사건·SLO·엣지·찾기이고,
          사용자·감사 로그·설정·알림·백업·구성원은 열리지 않습니다. 키당 분당 120회까지입니다.</p>
        <form className="form" onSubmit={create} style={{ maxWidth: 620 }}>
          <Field label="이름(용도)"><input value={form.name} maxLength={64} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="예: cmdb-sync" /></Field>
          <Field label="만료(일)"><input type="number" min="1" max="365" value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })} /></Field>
        </form>
        <div style={{ margin: '10px 0' }}>
          <label className="inline-check"><input type="checkbox" checked={form.all} onChange={(e) => setForm({ ...form, all: e.target.checked })} /> 전 법인</label>
          {!form.all && <div className="checks" style={{ marginTop: 6 }}>{corps.map((c) => <label key={c.id} className="inline-check" style={{ marginRight: 12 }}><input type="checkbox" checked={form.corpIds.includes(c.id)} onChange={() => toggle(c.id)} /> {c.code}</label>)}</div>}
        </div>
        <div className="actions"><button className="primary" onClick={create} disabled={busy || !form.name.trim() || (!form.all && !form.corpIds.length)}>발급</button></div>
        {issued && (
          <div className="note" style={{ marginTop: 10 }}>
            <b>{issued.name}</b> 키입니다. 지금만 보입니다 — 안전한 곳에 보관하세요.
            <div className="mono" style={{ overflowWrap: 'anywhere', margin: '6px 0' }}>{issued.token}</div>
            <button onClick={() => navigator.clipboard?.writeText(issued.token)}>복사</button>
          </div>
        )}
      </Card>
      <Card title={`키 ${rows ? rows.length : ''}개`}>
        {rows && (
          <Table rows={rows} empty="발급한 키가 없습니다."
            columns={[
              { key: 'name', title: '이름' },
              { key: 'corps', title: '범위', sort: (k) => (k.corps ? k.corps.join(',') : ''), render: (k) => (k.corps ? k.corps.join(', ') : '전 법인') },
              { key: 'state', title: '상태', sort: (k) => (k.revoked ? 2 : k.expired ? 1 : 0), render: (k) => (k.revoked ? <span className="badge">폐기</span> : k.expired ? <span className="badge warn">만료</span> : <span className="badge good">사용 가능</span>) },
              { key: 'expiresAt', title: '만료일', render: (k) => day(k.expiresAt) },
              { key: 'lastUsedAt', title: '마지막 사용', render: (k) => (k.lastUsedAt ? `${new Date(k.lastUsedAt).toLocaleString('ko-KR')} · ${k.lastIp}` : '—') },
              { key: 'createdBy', title: '발급', render: (k) => `${k.createdBy || '—'} · ${day(k.createdAt)}` },
              { key: 'act', title: '', nosort: true, render: (k) => (!k.revoked ? <button onClick={() => revoke(k)}>폐기</button> : null) },
            ]} />
        )}
      </Card>
    </>
  );
}
