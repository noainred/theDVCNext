import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const EMPTY = { code: '', name: '', country: '', region: '' };

export default function CorpsAdmin({ onChange }) {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState(null);
  const load = useCallback(() => get('/api/corps').then(setRows, setError), []);
  useEffect(() => { load(); }, [load]);
  const done = () => { load(); onChange?.(); };
  const add = async () => {
    setError(null);
    try { await post('/api/corps', form); setForm(EMPTY); done(); } catch (e) { setError(e); }
  };
  const toggle = async (c) => {
    try { await patch(`/api/corps/${c.id}`, { status: c.status === 'active' ? 'inactive' : 'active' }); done(); } catch (e) { setError(e); }
  };
  const remove = async (c) => {
    if (!window.confirm(`${c.code} 법인을 삭제할까요? 데이터센터가 남아 있으면 삭제되지 않습니다.`)) return;
    try { await del(`/api/corps/${c.id}`); done(); } catch (e) { setError(e); }
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <>
      <h2>법인 등록</h2>
      <p className="sub">법인은 중앙에서만 만듭니다. 데이터센터·장비 등록은 각 법인 소속 사용자가 합니다.</p>
      <ErrorBox error={error} />
      <Card title="새 법인">
        <div className="form">
          <Field label="코드 *"><input value={form.code} onChange={set('code')} placeholder="KR" /></Field>
          <Field label="이름 *"><input value={form.name} onChange={set('name')} /></Field>
          <Field label="국가"><input value={form.country} onChange={set('country')} /></Field>
          <Field label="지역"><input value={form.region} onChange={set('region')} placeholder="APAC · EMEA · AMER" /></Field>
          <button className="primary" onClick={add} disabled={!form.code || !form.name}>등록</button>
        </div>
      </Card>
      <Card title={`법인 ${rows.length}곳`}>
        <Table
          rows={rows}
          columns={[
            { key: 'code', title: '코드', render: (c) => <a href={`#/corp/${c.id}`}>{c.code}</a> },
            { key: 'name', title: '이름' },
            { key: 'country', title: '국가' },
            { key: 'region', title: '지역' },
            { key: 'status', title: '상태', render: (c) => <span className={`badge ${c.status === 'active' ? 'good' : ''}`}>{c.status === 'active' ? '운영' : '비활성'}</span> },
            {
              key: 'act', title: '', nosort: true,
              render: (c) => (
                <div className="actions">
                  <button onClick={() => toggle(c)}>{c.status === 'active' ? '비활성화' : '운영 전환'}</button>
                  <button className="danger" onClick={() => remove(c)}>삭제</button>
                </div>
              ),
            },
          ]}
        />
      </Card>
    </>
  );
}
