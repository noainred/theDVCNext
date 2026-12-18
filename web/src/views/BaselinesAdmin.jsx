import React, { useCallback, useEffect, useState } from 'react';
import { get, post, put, del, label } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const EMPTY = { name: '', field: 'esxiBuild', minimum: '', deviceType: '', vendor: '', model: '', tagFilter: '', note: '', enabled: true };
const scopeText = (b) => [b.deviceType && label(b.deviceType), b.vendor && `제조사 ‘${b.vendor}’`, b.model && `모델 ‘${b.model}’`, b.tagFilter && `태그 ${b.tagFilter}`].filter(Boolean).join(' · ') || '전체 장비';

/** 버전 기준선 — 중앙 관리자가 정하고, 법인별 기준 미달 수를 한눈에. 법인 화면(운영)에는 미달 장비 목록이 나온다. */
export default function BaselinesAdmin({ canEdit }) {
  const [d, setD] = useState(null);
  const [sum, setSum] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => Promise.all([get('/api/baselines'), get('/api/baselines/summary')]).then(([a, b]) => { setD(a); setSum(b); }, setError), []);
  useEffect(() => { load(); }, [load]);
  if (!d || !sum) return error ? <ErrorBox error={error} /> : <div className="muted">불러오는 중…</div>;
  const save = async () => {
    setError(null);
    const body = { ...form, deviceType: form.deviceType || null };
    delete body.id;
    try {
      if (form.id) await put(`/api/baselines/${form.id}`, body); else await post('/api/baselines', body);
      setForm(null); load();
    } catch (e) { setError(e); }
  };
  const remove = async (b) => {
    if (!window.confirm(`'${b.name}' 기준선을 지울까요?`)) return;
    try { await del(`/api/baselines/${b.id}`); load(); } catch (e) { setError(e); }
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const fieldLabel = (f) => d.fields.find((x) => x.field === f)?.label || f;
  return (
    <>
      <Card title={`버전 기준선 ${d.items.length}개`} actions={canEdit && !form && <button className="primary" onClick={() => setForm({ ...EMPTY })}>기준선 추가</button>}>
        <ErrorBox error={error} />
        <p className="muted" style={{ marginTop: 0 }}>
          보안 패치·벤더 권고에 맞춰 ‘이 값 이상’ 을 정하면, 엣지가 읽어 온 버전·펌웨어와 비교해 법인마다 기준 미달 장비를 보여 줍니다(법인 › 운영).
          숫자 묶음끼리 비교하고, 계열이 달라 비교할 수 없는 값이나 아직 읽지 못한 값은 미달로 세지 않고 따로 셉니다.
        </p>
        {form && (
          <div className="subform">
            <div className="form">
              <Field label="이름 *"><input value={form.name} onChange={set('name')} maxLength={100} placeholder="예: ESXi 8.0 U3 보안 패치" /></Field>
              <Field label="항목">
                <select value={form.field} onChange={set('field')}>{d.fields.map((f) => <option key={f.field} value={f.field}>{f.label}</option>)}</select>
              </Field>
              <Field label="기준 값(이 값 이상) *"><input value={form.minimum} onChange={set('minimum')} maxLength={64} placeholder="예: 24022510 · 8.0.3 · 2.19.1" /></Field>
              <Field label="장비 종류">
                <select value={form.deviceType || ''} onChange={set('deviceType')}><option value="">전체</option>{TYPES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
              </Field>
              <Field label="제조사(부분 일치)"><input value={form.vendor} onChange={set('vendor')} maxLength={64} placeholder="예: Dell" /></Field>
              <Field label="모델(부분 일치)"><input value={form.model} onChange={set('model')} maxLength={64} placeholder="예: R750" /></Field>
              <Field label="태그 범위"><input value={form.tagFilter} onChange={set('tagFilter')} maxLength={200} placeholder="예: env:prod -role:lab" /></Field>
              <Field label="메모(근거 — 권고문·CVE 등)"><input value={form.note} onChange={set('note')} maxLength={300} /></Field>
            </div>
            <label className="checks" style={{ marginTop: 8 }}><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> 사용</label>
            <div className="actions" style={{ marginTop: 10 }}>
              <button className="primary" onClick={save} disabled={!form.name || !form.minimum}>저장</button>
              <button onClick={() => { setForm(null); setError(null); }}>취소</button>
            </div>
          </div>
        )}
        <Table
          rows={d.items}
          empty="기준선이 없습니다."
          columns={[
            { key: 'name', title: '이름', render: (b) => <>{b.name}{!b.enabled && <span className="badge" style={{ marginLeft: 6 }}>꺼짐</span>}</> },
            { key: 'field', title: '항목', sort: (b) => fieldLabel(b.field), render: (b) => fieldLabel(b.field) },
            { key: 'minimum', title: '기준(이상)' },
            { key: 'scope', title: '범위', sort: scopeText, render: scopeText },
            { key: 'note', title: '메모', render: (b) => b.note || '—' },
            ...(canEdit ? [{ key: 'act', title: '', nosort: true, render: (b) => <div className="actions"><button onClick={() => setForm({ ...b, deviceType: b.deviceType || '' })}>수정</button><button className="danger" onClick={() => remove(b)}>삭제</button></div> }] : []),
          ]}
        />
      </Card>
      {sum.baselines.length > 0 && (
        <Card title="법인별 기준 미달">
          <p className="muted" style={{ marginTop: 0 }}>칸의 숫자는 기준 미달 장비 수 / 범위 안 장비 수입니다. ‘?’ 는 값이 없거나 비교할 수 없는 장비 수입니다.</p>
          <Table
            rows={sum.corps}
            rowKey={(c) => c.corpId}
            columns={[
              { key: 'corpCode', title: '법인', render: (c) => <a href={`#/corps/${c.corpId}/ops`}>{c.corpCode} · {c.corpName}</a> },
              ...sum.baselines.map((b, i) => ({
                key: `b${b.id}`, title: b.name, sort: (c) => c.items[i].below,
                render: (c) => {
                  const it = c.items[i];
                  if (!it.inScope) return <span className="muted">—</span>;
                  return <>{it.below ? <span className="badge warn">{it.below}</span> : <span className="badge good">0</span>} <span className="muted small">/ {it.inScope}{it.unknown ? ` · ? ${it.unknown}` : ''}</span></>;
                },
              })),
            ]}
          />
        </Card>
      )}
    </>
  );
}
