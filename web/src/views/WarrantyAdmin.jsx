import React, { useCallback, useEffect, useState } from 'react';
import { get, put, post } from '../api.js';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const FIELD_LABEL = { clientId: { dell: 'Client ID', lenovo: 'ClientID(API 키)', cisco: 'Client ID' }, clientSecret: { dell: 'Client Secret', cisco: 'Client Secret' } };
const when = (t) => (t ? new Date(t).toLocaleString('ko-KR') : '');

/** 벤더 보증 자동 조회 — 켜면 장비 시리얼이 벤더 API 로 나간다. 끄고 켜는 것은 중앙 관리자가 정한다. */
export default function WarrantyAdmin() {
  const [v, setV] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get('/api/settings/warranty').then((x) => {
    setV(x);
    setForm({
      enabled: x.enabled, intervalDays: x.intervalDays,
      vendors: Object.fromEntries(Object.entries(x.vendors).map(([k, o]) => [k, { enabled: o.enabled, apiUrl: o.apiUrl, tokenUrl: o.tokenUrl || '', clientId: '', clientSecret: '', clear: false }])),
    });
  }, setError), []);
  useEffect(() => { load(); }, [load]);
  if (!v || !form) return <ErrorBox error={error} />;

  const setVendor = (k, patch) => setForm({ ...form, vendors: { ...form.vendors, [k]: { ...form.vendors[k], ...patch } } });
  const save = async () => {
    setError(null); setMsg(null); setBusy(true);
    try {
      const vendors = {};
      for (const [k, o] of Object.entries(form.vendors)) {
        vendors[k] = { enabled: o.enabled, apiUrl: o.apiUrl, clear: o.clear };
        if (v.vendors[k].tokenUrl !== null) vendors[k].tokenUrl = o.tokenUrl;
        for (const f of v.vendors[k].fields) if (o[f]) vendors[k][f] = o[f];
      }
      await put('/api/settings/warranty', { enabled: form.enabled, intervalDays: Number(form.intervalDays), vendors });
      setMsg(form.enabled ? '저장했습니다. 1시간마다 주기가 지난 장비를 조회합니다.' : '저장했습니다. 꺼져 있어 아무것도 보내지 않습니다.');
      await load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const run = async () => {
    setError(null); setMsg(null); setBusy(true);
    try {
      const r = await post('/api/settings/warranty/run', {});
      setMsg(`조회 ${r.checked}대 — 찾음 ${r.found} · 못 찾음 ${r.notFound} · 오류 ${r.errors}`);
      await load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  return (
    <>
      <h2>벤더 보증 자동 조회</h2>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      <Card title="외부 전송">
        <p className="muted">켜면 중앙 서버가 장비 <b>시리얼(서비스 태그)</b>과 아래 자격증명을 각 벤더 API 로 보냅니다. 장비 이름·주소·법인 정보는 보내지 않습니다.
          장비 벤더 칸으로 벤더를 고르고(Dell·Lenovo·Cisco), 시리얼이 없거나 퇴역한 장비는 건너뜁니다. 결과는 따로 저장하며, 법인이 직접 적은 보증 만료일이 있으면 그 날짜가 우선입니다.</p>
        <label className="inline-check"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> 벤더 보증 자동 조회 켜기</label>
        <div className="form" style={{ marginTop: 10, maxWidth: 240 }}>
          <Field label="다시 조회하는 주기(일)"><input type="number" min="1" max="90" value={form.intervalDays} onChange={(e) => setForm({ ...form, intervalDays: e.target.value })} /></Field>
        </div>
      </Card>
      {Object.entries(v.vendors).map(([k, o]) => {
        const f = form.vendors[k];
        const ready = o.fields.every((x) => o.has[x]);
        return (
          <Card key={k} title={o.label}>
            <label className="inline-check"><input type="checkbox" checked={f.enabled} onChange={(e) => setVendor(k, { enabled: e.target.checked })} /> {o.label} 조회 사용</label>
            <div className="form" style={{ marginTop: 10 }}>
              {o.fields.map((x) => (
                <Field key={x} label={FIELD_LABEL[x][k]}>
                  <input type="password" autoComplete="off" value={f[x]} placeholder={o.has[x] ? '저장됨 — 바꿀 때만 입력' : '입력'} onChange={(e) => setVendor(k, { [x]: e.target.value })} />
                </Field>
              ))}
            </div>
            <details className="small" style={{ margin: '4px 0 8px' }}>
              <summary>API 주소(기본값은 벤더 공개 문서 기준)</summary>
              <div className="form" style={{ marginTop: 8 }}>
                {o.tokenUrl !== null && <Field label="토큰 주소"><input value={f.tokenUrl} onChange={(e) => setVendor(k, { tokenUrl: e.target.value })} placeholder={o.defaults.tokenUrl} /></Field>}
                <Field label="조회 주소"><input value={f.apiUrl} onChange={(e) => setVendor(k, { apiUrl: e.target.value })} placeholder={o.defaults.apiUrl} /></Field>
              </div>
            </details>
            <p className="small">
              {ready ? '자격증명 저장됨' : <span className="warn-fact">자격증명이 없습니다</span>}
              {o.authFailed && <span className="warn-fact"> · 인증 실패로 멈춤({o.authFailed.error}, {when(o.authFailed.at)}) — 자격증명을 확인하고 저장하면 다시 시도합니다</span>}
              {o.lastRun && <span className="muted"> · 마지막 조회 {when(o.lastRun.at)}: {o.lastRun.checked}대(찾음 {o.lastRun.found} · 못 찾음 {o.lastRun.notFound} · 오류 {o.lastRun.errors}){o.lastRun.error ? ` — ${o.lastRun.error}` : ''}</span>}
            </p>
            {ready && <label className="inline-check small"><input type="checkbox" checked={f.clear} onChange={(e) => setVendor(k, { clear: e.target.checked })} /> 저장한 자격증명 지우기</label>}
          </Card>
        );
      })}
      <div className="actions">
        <button className="primary" onClick={save} disabled={busy}>저장</button>
        <button onClick={run} disabled={busy || !v.enabled} title={v.enabled ? '' : '켜고 저장한 뒤 쓸 수 있습니다'}>지금 조회</button>
      </div>
    </>
  );
}
