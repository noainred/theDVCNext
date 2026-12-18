import React, { useCallback, useEffect, useState } from 'react';
import { get, post, put, del, fmtTime } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox, Field } from './ui.jsx';
import { ago } from './health.jsx';

const EMPTY = { name: '', url: '', expectStatus: '200-399', keyword: '', timeoutMs: '10000', tlsVerify: true, enabled: true };
const ms = (v) => (v == null ? '—' : `${v} ms`);
const avail = (d) => (d?.availability == null ? '—' : `${d.availability}%`);

/** 결과 배지 — 결과 없음·오래됨은 성공도 실패도 아니다. */
function ResultBadge({ c }) {
  if (!c.enabled) return <span className="badge">꺼짐</span>;
  if (!c.result) return <span className="badge" title="엣지가 아직 점검 결과를 보내지 않았습니다">결과 없음</span>;
  if (c.result.stale) return <span className="badge" title={`마지막 결과 ${fmtTime(c.result.observedAt)}`}>오래됨</span>;
  return c.result.ok ? <span className="badge good">성공</span> : <span className="badge bad">실패</span>;
}
const rank = (c) => (!c.enabled ? 4 : !c.result || c.result.stale ? 3 : c.result.ok ? 2 : 0);
const detail = (c) => (c.result ? (c.result.ok ? `${c.result.status} · ${ms(c.result.ms)}` : c.result.reason) : '—');

function CheckForm({ form, setForm, onSave, onCancel }) {
  const f = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const t = Number(form.timeoutMs);
  const tOk = form.timeoutMs !== '' && Number.isInteger(t) && t >= 1000 && t <= 30000;
  return (
    <div className="subform">
      <div className="form">
        <Field label="이름"><input value={form.name} onChange={f('name')} placeholder="예: 웹 헬스" /></Field>
        <Field label="주소(http·https)"><input value={form.url} onChange={f('url')} placeholder="https://app.example.local/health" /></Field>
        <Field label="기대 응답 코드"><input value={form.expectStatus} onChange={f('expectStatus')} placeholder="200-399 · 200,301" /></Field>
        <Field label="본문 키워드(선택)"><input value={form.keyword} onChange={f('keyword')} placeholder="예: status: OK" /></Field>
        <Field label="시간 제한(ms, 1000~30000)"><input inputMode="numeric" value={form.timeoutMs} onChange={f('timeoutMs')} /></Field>
        <Field group label="옵션">
          <div className="checks">
            <label><input type="checkbox" checked={form.tlsVerify} onChange={f('tlsVerify')} />인증서 검증</label>
            <label><input type="checkbox" checked={form.enabled} onChange={f('enabled')} />사용</label>
          </div>
        </Field>
      </div>
      <p className="muted">법인 엣지가 수집 주기마다 GET 으로 점검합니다. 리디렉션은 따라가지 않고, 키워드는 본문 앞 256KB 에서 찾습니다. 주소에 계정·비밀번호는 넣을 수 없습니다.</p>
      <div className="actions">
        <button className="primary" onClick={() => onSave({ ...form, timeoutMs: t })} disabled={!form.name.trim() || !form.url.trim() || !tOk}>저장</button>
        <button onClick={onCancel}>취소</button>
      </div>
    </div>
  );
}

/** 장비 상세 — 서비스 점검(HTTP). 점검이 없고 바꿀 권한도 없으면 그리지 않는다. */
export function DeviceChecks({ corpId, deviceId, onChange }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corpId}/devices/${deviceId}/checks`;
  const load = useCallback(() => get(base).then(setData, setError), [base]);
  useEffect(() => { load(); }, [load]);
  if (!data) return error ? <Card title="서비스 점검"><ErrorBox error={error} /></Card> : null;
  if (!data.items.length && !data.canManage) return null;
  const save = async (body) => {
    setError(null);
    const { id, ...rest } = body;
    const payload = { name: rest.name, url: rest.url, expectStatus: rest.expectStatus, keyword: rest.keyword, timeoutMs: rest.timeoutMs, tlsVerify: rest.tlsVerify, enabled: rest.enabled };
    try {
      if (id) await put(`/api/corps/${corpId}/checks/${id}`, payload); else await post(base, payload);
      setForm(null); load(); onChange?.();
    } catch (e) { setError(e); }
  };
  const remove = async (c) => {
    if (!window.confirm(`점검 ‘${c.name}’ 을(를) 지울까요? 결과 기록도 함께 지워집니다.`)) return;
    try { await del(`/api/corps/${corpId}/checks/${c.id}`); load(); onChange?.(); } catch (e) { setError(e); }
  };
  const failing = data.items.filter((c) => c.enabled && c.result && !c.result.stale && !c.result.ok).length;
  return (
    <Card
      title={`서비스 점검${failing ? ` — 실패 ${failing}개` : ''}`}
      actions={data.canManage && !form && data.items.length < data.limit && <button className="primary" onClick={() => setForm({ ...EMPTY })}>점검 추가</button>}
    >
      <ErrorBox error={error} />
      {form && <CheckForm form={form} setForm={setForm} onSave={save} onCancel={() => setForm(null)} />}
      <Table
        rows={data.items}
        empty="점검이 없습니다. 이 장비가 제공하는 웹 서비스·API 의 주소를 추가하면 법인 엣지가 응답을 확인합니다."
        columns={[
          { key: 'state', title: '결과', sort: rank, render: (c) => <ResultBadge c={c} /> },
          { key: 'name', title: '이름', render: (c) => <><b>{c.name}</b><div className="muted small ellipsis" title={c.url}>{c.url}</div></> },
          { key: 'detail', title: '응답', sort: (c) => c.result?.ms ?? null, render: (c) => <span className={c.result && !c.result.ok ? 'bad-text' : ''}>{detail(c)}</span> },
          { key: 'since', title: '이 상태로', sort: (c) => c.result?.since ?? null, render: (c) => (c.result ? <span title={fmtTime(c.result.since)}>{ago(c.result.since)}</span> : '—') },
          { key: 'avail', title: '24시간 가용성', sort: (c) => c.day?.availability ?? null, render: (c) => <span title={c.day ? `${c.day.runs}회 중 실패 ${c.day.failures}회 · 평균 ${ms(c.day.avgMs)} · 최대 ${ms(c.day.maxMs)}` : ''}>{avail(c.day)}</span> },
          { key: 'rule', title: '기준', nosort: true, render: (c) => <span className="muted small">{c.expectStatus}{c.keyword ? ` · ‘${c.keyword}’` : ''}{c.tlsVerify ? '' : ' · 인증서 검증 끔'}</span> },
          ...(data.canManage ? [{ key: 'x', title: '', nosort: true, render: (c) => (
            <div className="actions" style={{ flexWrap: 'wrap' }}>
              <button onClick={() => setForm({ id: c.id, name: c.name, url: c.url, expectStatus: c.expectStatus, keyword: c.keyword, timeoutMs: String(c.timeoutMs), tlsVerify: c.tlsVerify, enabled: c.enabled })}>수정</button>
              <button className="danger" onClick={() => remove(c)}>삭제</button>
            </div>
          ) }] : []),
        ]}
      />
    </Card>
  );
}

/** 법인 개요 — 서비스 점검 현황(실패 먼저). 점검이 하나도 없으면 그리지 않는다. */
export function CorpChecks({ corp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/checks`).then(setData, setError); }, [corp.id]);
  if (error) return <Card title="서비스 점검"><ErrorBox error={error} /></Card>;
  if (!data || !data.total) return null;
  return (
    <Card title={`서비스 점검 — ${data.total}개`}>
      <p className="sub">
        실패 <b className={data.failing ? 'bad-text' : ''}>{data.failing}</b> · 성공 {data.ok} · 결과 없음·오래됨 {data.unknown}
        <span className="muted"> (꺼진 점검은 세지 않습니다)</span>
      </p>
      <Table
        rows={data.items}
        limit={10}
        columns={[
          { key: 'state', title: '결과', sort: rank, render: (c) => <ResultBadge c={c} /> },
          { key: 'device', title: '장비', sort: (c) => c.deviceName, render: (c) => <a href={`#/corps/${corp.id}/devices/${c.deviceId}`}>{c.deviceName}</a> },
          { key: 'name', title: '점검' },
          { key: 'detail', title: '응답', sort: (c) => c.result?.ms ?? null, render: (c) => <span className={c.result && !c.result.ok ? 'bad-text' : ''}>{detail(c)}</span> },
          { key: 'avail', title: '24시간 가용성', sort: (c) => c.day?.availability ?? null, render: (c) => avail(c.day) },
        ]}
      />
    </Card>
  );
}

/** 질문 결과 — 서비스 점검(법인 포함). */
export function CheckRows({ rows }) {
  return (
    <Table
      rows={rows}
      limit={50}
      empty="조건에 맞는 점검이 없습니다."
      columns={[
        { key: 'state', title: '결과', sort: rank, render: (c) => <ResultBadge c={c} /> },
        { key: 'corp', title: '법인', sort: (c) => c.corpCode, render: (c) => <a href={`#/corps/${c.corpId}`}>{c.corpCode}</a> },
        { key: 'device', title: '장비', sort: (c) => c.deviceName, render: (c) => <a href={`#/corps/${c.corpId}/devices/${c.deviceId}`}>{c.deviceName}</a> },
        { key: 'name', title: '점검' },
        { key: 'detail', title: '응답', sort: (c) => c.result?.ms ?? null, render: (c) => <span className={c.result && !c.result.ok ? 'bad-text' : ''}>{detail(c)}</span> },
        { key: 'avail', title: '24시간 가용성', sort: (c) => c.day?.availability ?? null, render: (c) => avail(c.day) },
      ]}
    />
  );
}
