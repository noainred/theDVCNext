import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, label, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import MonitorPreview from './MonitorPreview.jsx';

const TYPES = ['naming', 'required_fields', 'monitoring'];
const DEVICE_TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const FIELDS = { mgmtAddress: '관리 주소', vendor: '제조사', model: '모델', serial: '시리얼', owner: '담당자' };
const EMPTY = {
  name: '', type: 'naming', enforcement: 'audit', description: '', targetAll: true, targetCorpIds: [], enabled: true,
  rules: { pattern: '', fields: [], tagKeys: '', deviceTypes: [], pollIntervalSec: '', forMinutes: '', tagFilter: '', thresholds: { cpu: '', memory: '', disk: '', ready: '', latency: '', certDays: '', fullDays: '', datastore: '', clusterN1: '', portErrors: '' } },
};

function toggleIn(list, v) { return list.includes(v) ? list.filter((x) => x !== v) : [...list, v]; }

function rulesBody(f) {
  const r = f.rules;
  if (f.type === 'naming') return { pattern: r.pattern, deviceTypes: r.deviceTypes };
  if (f.type === 'required_fields') return { fields: r.fields, tagKeys: Array.isArray(r.tagKeys) ? r.tagKeys : String(r.tagKeys || ''), deviceTypes: r.deviceTypes };
  const th = Object.fromEntries(Object.entries(r.thresholds || {}).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, Number(v)]));
  return {
    ...(r.pollIntervalSec !== '' && r.pollIntervalSec != null && !String(r.tagFilter || '').trim() ? { pollIntervalSec: Number(r.pollIntervalSec) } : {}),
    ...(r.forMinutes !== '' && r.forMinutes != null ? { forMinutes: Number(r.forMinutes) } : {}),
    ...(String(r.tagFilter || '').trim() ? { tagFilter: r.tagFilter } : {}),
    thresholds: th,
  };
}

function describeRules(p) {
  const r = p.rules;
  const types = r.deviceTypes?.length ? ` (${r.deviceTypes.map(label).join(', ')})` : '';
  if (p.type === 'naming') return `${r.pattern}${types}`;
  if (p.type === 'required_fields') return `${[...r.fields.map((f) => FIELDS[f] || f), ...(r.tagKeys || []).map((k) => `태그 ${k}:…`)].join(', ')}${types}`;
  const th = r.thresholds || {};
  return [r.tagFilter && `태그 ${r.tagFilter}`, r.pollIntervalSec != null && `주기 ${r.pollIntervalSec}초`, r.forMinutes ? `${r.forMinutes}분 지속 시` : null, th.cpu != null && `CPU ${th.cpu}%`, th.memory != null && `메모리 ${th.memory}%`, th.disk != null && `디스크 ${th.disk}%`, th.ready != null && `CPU 준비율 ${th.ready}%`, th.latency != null && `디스크 지연 ${th.latency}ms`, th.certDays != null && (th.certDays === 0 ? '인증서 경고 끔' : `인증서 ${th.certDays}일 전`), th.fullDays != null && (th.fullDays === 0 ? '가득 참 예고 끔' : `가득 참 ${th.fullDays}일 전 예고`), th.datastore != null && (th.datastore === 0 ? '데이터스토어 경고 끔' : `데이터스토어 ${th.datastore}%`), th.clusterN1 != null && (th.clusterN1 === 0 ? '클러스터 N+1 경고 끔' : `클러스터 N+1 ${th.clusterN1}%`), th.portErrors != null && `포트 오류 +${th.portErrors}건`]
    .filter(Boolean).join(' · ');
}

export default function PoliciesAdmin({ corps, canEdit }) {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewing, setPreviewing] = useState(false);
  useEffect(() => { setPreview(null); }, [form?.id, form?.type, form === null]);
  const load = useCallback(() => get('/api/policies').then(setRows, setError), []);
  useEffect(() => { load(); }, [load]);
  const corpCode = (id) => corps.find((c) => c.id === id)?.code || `#${id}`;

  const runPreview = async () => {
    setError(null); setPreviewing(true);
    try {
      setPreview(await post('/api/policies/preview', { rules: rulesBody(form), targetAll: form.targetAll, targetCorpIds: form.targetAll ? [] : form.targetCorpIds }));
    } catch (e) { setError(e); setPreview(null); } finally { setPreviewing(false); }
  };

  const save = async () => {
    setError(null); setMsg(null);
    const body = {
      name: form.name, description: form.description, enforcement: form.enforcement, enabled: form.enabled,
      targetAll: form.targetAll, targetCorpIds: form.targetAll ? [] : form.targetCorpIds, rules: rulesBody(form),
    };
    try {
      if (form.id) await patch(`/api/policies/${form.id}`, body);
      else await post('/api/policies', { ...body, type: form.type });
      setMsg(form.id ? '정책을 고쳤습니다. 버전이 올라가 대상 법인이 다시 확인해야 합니다.' : '정책을 내렸습니다.');
      setForm(null);
      load();
    } catch (e) { setError(e); }
  };
  const remove = async (p) => {
    if (!window.confirm(`${p.name} 정책을 삭제할까요?`)) return;
    try { await del(`/api/policies/${p.id}`); load(); } catch (e) { setError(e); }
  };
  const editRow = (p) => setForm({
    ...EMPTY, ...p,
    rules: {
      ...EMPTY.rules, ...p.rules,
      pollIntervalSec: p.rules.pollIntervalSec ?? '',
      forMinutes: p.rules.forMinutes ?? '',
      tagFilter: p.rules.tagFilter ?? '',
      thresholds: { ...EMPTY.rules.thresholds, ...(p.rules.thresholds || {}) },
    },
  });
  const setRule = (k, v) => setForm({ ...form, rules: { ...form.rules, [k]: v } });

  return (
    <>
      <p className="sub">중앙이 법인에 내리는 정책입니다. 강제 정책은 위반 장비의 등록·수정을 거부하고, 감사 정책은 위반을 집계만 합니다.</p>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {form && (
        <Card title={form.id ? `정책 수정 — ${form.name} (현재 v${form.version})` : '새 정책'}>
          <div className="form">
            <Field label="이름 *"><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="종류">
              <select value={form.type} disabled={!!form.id} onChange={(e) => setForm({ ...form, type: e.target.value })}>
                {TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
              </select>
            </Field>
            {form.type !== 'monitoring' && (
              <Field label="방식">
                <select value={form.enforcement} onChange={(e) => setForm({ ...form, enforcement: e.target.value })}>
                  {['audit', 'enforce'].map((t) => <option key={t} value={t}>{label(t)}</option>)}
                </select>
              </Field>
            )}
            <Field label="설명"><input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          </div>

          <div style={{ marginTop: 12 }}>
            {form.type === 'naming' && (
              <Field label="이름 규칙(정규식) — 예: ^KR-[A-Z0-9-]+$">
                <input value={form.rules.pattern} onChange={(e) => setRule('pattern', e.target.value)} />
              </Field>
            )}
            {form.type === 'required_fields' && (
              <Field group label="필수 항목">
                <div className="checks">
                  {Object.entries(FIELDS).map(([k, t]) => (
                    <label key={k}><input type="checkbox" checked={form.rules.fields.includes(k)} onChange={() => setRule('fields', toggleIn(form.rules.fields, k))} />{t}</label>
                  ))}
                </div>
              </Field>
            )}
            {form.type === 'required_fields' && (
              <Field label="필수 태그 키(공백 구분 · 예: env team) — 장비에 그 키의 태그가 있어야 합니다">
                <input value={Array.isArray(form.rules.tagKeys) ? form.rules.tagKeys.join(' ') : form.rules.tagKeys || ''} onChange={(e) => setRule('tagKeys', e.target.value)} />
              </Field>
            )}
            {form.type !== 'monitoring' && (
              <Field group label="적용 장비 종류(비우면 전체)">
                <div className="checks">
                  {DEVICE_TYPES.map((k) => (
                    <label key={k}><input type="checkbox" checked={form.rules.deviceTypes.includes(k)} onChange={() => setRule('deviceTypes', toggleIn(form.rules.deviceTypes, k))} />{label(k)}</label>
                  ))}
                </div>
              </Field>
            )}
            {form.type === 'monitoring' && (
              <div className="form">
                <Field label="태그 범위(비우면 법인 전체 · 예: role:db -env:dev)">
                  <input value={form.rules.tagFilter} onChange={(e) => setRule('tagFilter', e.target.value)} />
                </Field>
                <Field label={form.rules.tagFilter.trim() ? '수집 주기 — 법인 단위라 태그 범위에서는 쓰지 않음' : '수집 주기(초, 30~86400)'}>
                  <input value={form.rules.pollIntervalSec} disabled={!!form.rules.tagFilter.trim()} onChange={(e) => setRule('pollIntervalSec', e.target.value)} />
                </Field>
                <Field label="지속 시간(분) — 이만큼 이어져야 이벤트">
                  <input value={form.rules.forMinutes} onChange={(e) => setRule('forMinutes', e.target.value)} placeholder="0 = 바로" />
                </Field>
                {['cpu', 'memory', 'disk', 'ready', 'latency', 'certDays', 'fullDays', 'datastore', 'clusterN1', 'portErrors'].map((k) => (
                  <Field key={k} label={{ cpu: 'CPU 임계치(%)', memory: '메모리 임계치(%)', disk: '디스크 임계치(%)', ready: 'CPU 준비율 임계치(%) — vCenter', latency: '디스크 지연 임계치(ms) — vCenter', certDays: '인증서 만료 경고(일 전, 0 = 끔 · 비우면 30)', fullDays: '용량 가득 참 예고(일 전, 0 = 끔 · 비우면 7) — 디스크·메모리 추세', datastore: '데이터스토어 사용률 경고(%, 0 = 끔 · 비우면 85) — vCenter', clusterN1: '클러스터 N+1 메모리 경고(%, 0 = 끔 · 비우면 100) — 호스트 1대 장애 시', portErrors: '스위치 포트 오류 증가(건/수집 1회, 비우면 끔)' }[k]}>
                    <input value={form.rules.thresholds[k]} onChange={(e) => setRule('thresholds', { ...form.rules.thresholds, [k]: e.target.value })} />
                  </Field>
                ))}
              </div>
            )}
          </div>

          <div style={{ marginTop: 12 }}>
            <Field group label="대상 법인">
              <div className="checks">
                <label><input type="checkbox" checked={form.targetAll} onChange={() => setForm({ ...form, targetAll: !form.targetAll })} />전 법인</label>
                {!form.targetAll && corps.map((c) => (
                  <label key={c.id}><input type="checkbox" checked={form.targetCorpIds.includes(c.id)} onChange={() => setForm({ ...form, targetCorpIds: toggleIn(form.targetCorpIds, c.id) })} />{c.code}</label>
                ))}
              </div>
            </Field>
            <label className="checks" style={{ marginTop: 8 }}><input type="checkbox" checked={form.enabled} onChange={() => setForm({ ...form, enabled: !form.enabled })} />사용</label>
          </div>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={save} disabled={!form.name}>{form.id ? '고쳐서 다시 내리기' : '정책 내리기'}</button>
            {form.type === 'monitoring' && <button onClick={runPreview} disabled={previewing}>{previewing ? '계산 중…' : '미리보기(지금·지난 7일)'}</button>}
            <button onClick={() => { setForm(null); setPreview(null); }}>취소</button>
          </div>
          {form.type === 'monitoring' && preview && <MonitorPreview r={preview} />}
        </Card>
      )}
      <Card title={`정책 ${rows.length}건`} actions={canEdit && !form && <button className="primary" onClick={() => setForm(EMPTY)}>새 정책</button>}>
        <Table
          rows={rows}
          columns={[
            { key: 'name', title: '정책' },
            { key: 'type', title: '종류', render: (p) => label(p.type) },
            { key: 'enforcement', title: '방식', render: (p) => (p.type === 'monitoring' ? '설정 배포' : label(p.enforcement)) },
            { key: 'rules', title: '규칙', sort: (p) => describeRules(p), render: (p) => describeRules(p) },
            { key: 'target', title: '대상', sort: (p) => (p.targetAll ? '' : p.targetCorpIds.map(corpCode).join(',')), render: (p) => (p.targetAll ? '전 법인' : p.targetCorpIds.map(corpCode).join(', ')) },
            { key: 'enabled', title: '상태', render: (p) => (p.enabled ? <span className="badge good">사용</span> : <span className="badge">중지</span>) },
            { key: 'version', title: '버전' },
            { key: 'updatedAt', title: '수정', render: (p) => fmtTime(p.updatedAt) },
            ...(canEdit ? [{
              key: 'act', title: '', nosort: true,
              render: (p) => <div className="actions"><button onClick={() => editRow(p)}>수정</button><button className="danger" onClick={() => remove(p)}>삭제</button></div>,
            }] : []),
          ]}
        />
      </Card>
    </>
  );
}
