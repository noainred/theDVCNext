import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, label, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import DeviceImport from './DeviceImport.jsx';

const DEVICE_TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const EMPTY_DEV = { datacenterId: '', type: 'server', name: '', mgmtAddress: '', vendor: '', model: '', serial: '', owner: '', status: 'active', notes: '' };

export default function CorpWorkspace({ corpId, me }) {
  const [corp, setCorp] = useState(null);
  const [tab, setTab] = useState('devices');
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corpId}`).then(setCorp, setError); }, [corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!corp) return <div className="muted">불러오는 중…</div>;
  const showAudit = corp.canManageCorp || me.globalRole === 'central_admin';
  return (
    <>
      <h2>{corp.code} · {corp.name}</h2>
      <p className="sub">
        {corp.country} {corp.region} · 내 권한: {corp.myRole ? label(corp.myRole) : `${label(me.globalRole)}(조회 전용)`}
      </p>
      {!corp.canManageDevices && (
        <div className="note">이 법인의 장비는 법인에 등록된 관리자·운영자만 등록·수정할 수 있습니다. 소속 지정은 중앙 사용자 관리에서 합니다.</div>
      )}
      <div className="tabs">
        {[['devices', '장비'], ['datacenters', '데이터센터'], ['policies', '적용 정책'], ['members', '구성원'], ...(showAudit ? [['audit', '감사 로그']] : [])]
          .map(([k, t]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{t}</button>)}
      </div>
      {tab === 'devices' && <Devices corp={corp} />}
      {tab === 'datacenters' && <Datacenters corp={corp} />}
      {tab === 'policies' && <CorpPolicies corp={corp} />}
      {tab === 'members' && <Members corp={corp} />}
      {tab === 'audit' && <CorpAudit corp={corp} />}
    </>
  );
}

function Devices({ corp }) {
  const [rows, setRows] = useState([]);
  const [dcs, setDcs] = useState([]);
  const [filter, setFilter] = useState({ type: '', datacenterId: '', q: '' });
  const [form, setForm] = useState(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const base = `/api/corps/${corp.id}`;

  const load = useCallback(async () => {
    const qs = new URLSearchParams(Object.entries(filter).filter(([, v]) => v)).toString();
    try {
      setRows(await get(`${base}/devices${qs ? `?${qs}` : ''}`));
      setDcs(await get(`${base}/datacenters`));
      setError(null);
    } catch (e) { setError(e); }
  }, [base, filter]);
  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setError(null); setMsg(null);
    try {
      const body = { ...form, datacenterId: Number(form.datacenterId) };
      delete body.id;
      const r = form.id ? await patch(`${base}/devices/${form.id}`, body) : await post(`${base}/devices`, body);
      setMsg(r.violations?.length ? `저장했습니다. 정책 경고: ${r.violations.map((v) => v.message).join(' / ')}` : '저장했습니다.');
      setForm(null);
      load();
    } catch (e) { setError(e); }
  };
  const remove = async (d) => {
    if (!window.confirm(`${d.name} 을(를) 삭제할까요?`)) return;
    try { await del(`${base}/devices/${d.id}`); load(); } catch (e) { setError(e); }
  };
  const dcName = (id) => dcs.find((d) => d.id === id)?.code || '—';
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  return (
    <>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {importing && <DeviceImport corp={corp} onClose={() => setImporting(false)} onDone={() => load()} />}
      {form && (
        <Card title={form.id ? `장비 수정 — ${form.name}` : '장비 등록'}>
          {dcs.length === 0 && <div className="note">먼저 데이터센터를 등록하세요.</div>}
          <div className="form">
            <Field label="데이터센터 *">
              <select value={form.datacenterId} onChange={set('datacenterId')}>
                <option value="">선택</option>
                {dcs.map((d) => <option key={d.id} value={d.id}>{d.code} · {d.name}</option>)}
              </select>
            </Field>
            <Field label="종류 *">
              <select value={form.type} onChange={set('type')}>{DEVICE_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}</select>
            </Field>
            <Field label="이름 *"><input value={form.name} onChange={set('name')} /></Field>
            <Field label="관리 주소"><input value={form.mgmtAddress} onChange={set('mgmtAddress')} placeholder="IP 또는 FQDN" /></Field>
            <Field label="제조사"><input value={form.vendor} onChange={set('vendor')} /></Field>
            <Field label="모델"><input value={form.model} onChange={set('model')} /></Field>
            <Field label="시리얼"><input value={form.serial} onChange={set('serial')} /></Field>
            <Field label="담당자"><input value={form.owner} onChange={set('owner')} /></Field>
            <Field label="상태">
              <select value={form.status} onChange={set('status')}>{['active', 'maintenance', 'retired'].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select>
            </Field>
            <Field label="메모"><input value={form.notes} onChange={set('notes')} /></Field>
          </div>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={save} disabled={!form.name || !form.datacenterId}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </Card>
      )}
      <Card
        title={`장비 ${rows.length}대`}
        actions={(
          <>
            <select value={filter.datacenterId} onChange={(e) => setFilter({ ...filter, datacenterId: e.target.value })}>
              <option value="">전체 데이터센터</option>
              {dcs.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
            </select>
            <select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
              <option value="">전체 종류</option>
              {DEVICE_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
            </select>
            <input placeholder="이름·주소·시리얼" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
            <a className="btn" href={`${base}/devices/export.csv`} download>CSV 내보내기</a>
            {corp.canManageDevices && <button onClick={() => setImporting(true)}>CSV 가져오기</button>}
            {corp.canManageDevices && <button className="primary" onClick={() => setForm({ ...EMPTY_DEV, datacenterId: dcs[0]?.id || '' })}>장비 등록</button>}
          </>
        )}
      >
        <Table
          rows={rows}
          limit={500}
          columns={[
            { key: 'name', title: '이름' },
            { key: 'type', title: '종류', render: (d) => label(d.type) },
            { key: 'datacenterId', title: '데이터센터', sort: (d) => dcName(d.datacenterId), render: (d) => dcName(d.datacenterId) },
            { key: 'mgmtAddress', title: '관리 주소' },
            { key: 'vendor', title: '제조사' },
            { key: 'model', title: '모델' },
            { key: 'serial', title: '시리얼' },
            { key: 'owner', title: '담당자' },
            { key: 'status', title: '상태', render: (d) => label(d.status) },
            {
              key: 'violations', title: '정책', sort: (d) => d.violations.length,
              render: (d) => (d.violations.length
                ? <span className="badge warn" title={d.violations.map((v) => `[${v.policyName}] ${v.message}`).join('\n')}>위반 {d.violations.length}</span>
                : <span className="badge good">준수</span>),
            },
            ...(corp.canManageDevices ? [{
              key: 'act', title: '', nosort: true,
              render: (d) => <div className="actions"><button onClick={() => setForm({ ...d })}>수정</button><button className="danger" onClick={() => remove(d)}>삭제</button></div>,
            }] : []),
          ]}
        />
      </Card>
    </>
  );
}

function Datacenters({ corp }) {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState({ code: '', name: '', location: '' });
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/datacenters`;
  const load = useCallback(() => get(base).then(setRows, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const add = async () => {
    setError(null);
    try { await post(base, form); setForm({ code: '', name: '', location: '' }); load(); } catch (e) { setError(e); }
  };
  const remove = async (d) => {
    if (!window.confirm(`${d.code} 을(를) 삭제할까요?`)) return;
    try { await del(`${base}/${d.id}`); load(); } catch (e) { setError(e); }
  };
  return (
    <>
      <ErrorBox error={error} />
      {corp.canManageCorp && (
        <Card title="데이터센터 등록">
          <div className="form">
            <Field label="코드 *"><input value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="ICN1" /></Field>
            <Field label="이름 *"><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="위치"><input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Field>
            <button className="primary" onClick={add} disabled={!form.code || !form.name}>등록</button>
          </div>
        </Card>
      )}
      <Card title={`데이터센터 ${rows.length}곳`}>
        <Table
          rows={rows}
          columns={[
            { key: 'code', title: '코드' },
            { key: 'name', title: '이름' },
            { key: 'location', title: '위치' },
            { key: 'vcenterCount', title: 'vCenter' },
            { key: 'deviceCount', title: '장비' },
            { key: 'createdAt', title: '등록', render: (d) => fmtTime(d.createdAt) },
            ...(corp.canManageCorp ? [{ key: 'act', title: '', nosort: true, render: (d) => <button className="danger" onClick={() => remove(d)}>삭제</button> }] : []),
          ]}
        />
      </Card>
    </>
  );
}

function CorpPolicies({ corp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/policies`;
  const load = useCallback(() => get(base).then(setData, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const ack = async (p) => { try { await post(`${base}/${p.id}/ack`); load(); } catch (e) { setError(e); } };
  if (!data) return <ErrorBox error={error} />;
  const mon = data.monitoring;
  return (
    <>
      <ErrorBox error={error} />
      <Card title="중앙이 내린 감시 설정(이 법인 적용값)">
        {mon.sources.length === 0 ? <span className="muted">적용된 감시 정책이 없습니다.</span> : (
          <div>
            수집 주기 <b>{mon.pollIntervalSec != null ? `${mon.pollIntervalSec}초` : '—'}</b> ·
            임계치 CPU <b>{mon.thresholds.cpu != null ? `${mon.thresholds.cpu}%` : '—'}</b> ·
            메모리 <b>{mon.thresholds.memory != null ? `${mon.thresholds.memory}%` : '—'}</b> ·
            디스크 <b>{mon.thresholds.disk != null ? `${mon.thresholds.disk}%` : '—'}</b>
            <div className="muted">근거: {mon.sources.map((s) => `${s.name} v${s.version}`).join(', ')}</div>
          </div>
        )}
      </Card>
      <Card title={`적용 정책 ${data.policies.length}건`}>
        <Table
          rows={data.policies}
          columns={[
            { key: 'name', title: '정책' },
            { key: 'type', title: '종류', render: (p) => label(p.type) },
            { key: 'enforcement', title: '방식', render: (p) => (p.type === 'monitoring' ? '설정 배포' : label(p.enforcement)) },
            { key: 'scope', title: '대상', sort: (p) => (p.targetAll ? 0 : 1), render: (p) => (p.targetAll ? '전 법인' : '이 법인 지정') },
            { key: 'enabled', title: '상태', render: (p) => (p.enabled ? '사용' : '중지') },
            { key: 'version', title: '버전' },
            { key: 'violatingDevices', title: '위반 장비', render: (p) => (p.type === 'monitoring' ? '—' : p.violatingDevices) },
            {
              key: 'ack', title: '확인', sort: (p) => (p.needsAck ? 0 : 1),
              render: (p) => (p.needsAck
                ? (corp.canManageCorp ? <button className="primary" onClick={() => ack(p)}>v{p.version} 확인</button> : <span className="badge warn">미확인</span>)
                : <span className="badge good">{p.ackedVersion ? `v${p.ackedVersion} 확인됨` : '—'}</span>),
            },
            { key: 'description', title: '설명' },
          ]}
        />
      </Card>
    </>
  );
}

function Members({ corp }) {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/members`).then(setRows, setError); }, [corp.id]);
  return (
    <Card title={`구성원 ${rows.length}명`}>
      <ErrorBox error={error} />
      <p className="muted">구성원 추가·변경은 중앙 사용자 관리에서만 할 수 있습니다.</p>
      <Table
        rows={rows}
        columns={[
          { key: 'username', title: '사용자' },
          { key: 'displayName', title: '이름' },
          { key: 'role', title: '법인 역할', render: (u) => label(u.role) },
          { key: 'disabled', title: '상태', render: (u) => (u.disabled ? <span className="badge bad">비활성</span> : <span className="badge good">활성</span>) },
        ]}
      />
    </Card>
  );
}

function CorpAudit({ corp }) {
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/audit`).then(setRows, setError); }, [corp.id]);
  return (
    <Card title="법인 감사 로그(최근 200건)">
      <ErrorBox error={error} />
      <Table
        rows={rows}
        columns={[
          { key: 'ts', title: '시각', render: (r) => fmtTime(r.ts) },
          { key: 'username', title: '사용자' },
          { key: 'action', title: '동작' },
          { key: 'target', title: '대상' },
        ]}
      />
    </Card>
  );
}
