import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, label, fmtTime, actionLabel } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card, Field } from '../../components/ui.jsx';
import { HealthBadge } from '../../components/health.jsx';
import DeviceImport from './DeviceImport.jsx';
import { TagChips, TagFilter } from '../../components/Tags.jsx';
import FixSuggestions from './FixSuggestions.jsx';
import BulkEdit from './BulkEdit.jsx';

const DEVICE_TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const HEALTH_ORDER = { down: 0, stale: 1, unknown: 2, unreported: 3, up: 4 };
const EMPTY_DEV = { datacenterId: '', type: 'server', name: '', mgmtAddress: '', vendor: '', model: '', serial: '', owner: '', status: 'active', notes: '', tags: '', warrantyUntil: '', eolDate: '', upstreamId: '' };

export const DEVICE_TYPES_ALL = DEVICE_TYPES;

/** 장비 등록·수정 양식 — 목록과 장비 상세가 같이 쓴다. */
export const deviceBody = (form) => ({ ...form, datacenterId: Number(form.datacenterId), upstreamId: form.upstreamId ? Number(form.upstreamId) : null });

export function DeviceForm({ corpId, form, setForm, dcs, onSave, onCancel }) {
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const [names, setNames] = useState(null);
  useEffect(() => { if (corpId) get(`/api/corps/${corpId}/device-names`).then(setNames, () => setNames([])); }, [corpId]);
  // 같은 데이터센터 장비를 앞에. 자기 자신은 뺀다(고리·깊이 검사는 서버가 한다).
  const cands = (names || []).filter((n) => n.id !== form.id)
    .sort((a, b) => (String(a.datacenterId) === String(form.datacenterId) ? 0 : 1) - (String(b.datacenterId) === String(form.datacenterId) ? 0 : 1));
  return (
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
            <Field label="보증 만료일"><input type="date" value={form.warrantyUntil || ''} onChange={set('warrantyUntil')} /></Field>
            <Field label="EOL(지원 종료)일"><input type="date" value={form.eolDate || ''} onChange={set('eolDate')} /></Field>
            <Field label="상위 장비(의존 대상)">
              <select value={form.upstreamId ?? ''} onChange={set('upstreamId')} disabled={!names}>
                <option value="">없음</option>
                {cands.map((n) => <option key={n.id} value={n.id}>{n.name} · {label(n.type)} · {n.dcCode}</option>)}
              </select>
            </Field>
            <Field label="상태">
              <select value={form.status} onChange={set('status')}>{['active', 'maintenance', 'retired'].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select>
            </Field>
            <Field label="태그 (공백 구분 · 예: env:prod role:db)">
              <input value={Array.isArray(form.tags) ? form.tags.join(' ') : form.tags || ''} onChange={set('tags')} />
            </Field>
            <Field label="메모"><input value={form.notes} onChange={set('notes')} /></Field>
          </div>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={onSave} disabled={!form.name || !form.datacenterId}>저장</button>
            <button onClick={onCancel}>취소</button>
          </div>
        </Card>
  );
}

const HEALTH_FILTERS = [['', '전체 상태'], ['down', '장애'], ['stale', '보고 끊김'], ['breach', '임계 초과'], ['unknown', '확인 불가'], ['unreported', '미보고'], ['up', '정상']];

/** 장비 목록 — fixedDc 를 주면 그 데이터센터 장비만(데이터센터 화면). */
export function Devices({ corp, fixedDc = null, initialHealth = '', initialTags = '' }) {
  const [rows, setRows] = useState([]);
  const [dcs, setDcs] = useState([]);
  const [filter, setFilter] = useState({ type: '', datacenterId: fixedDc ? String(fixedDc) : '', q: '', tags: initialTags });
  const [hf, setHf] = useState(initialHealth);
  const [form, setForm] = useState(null);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const [sel, setSel] = useState(() => new Set());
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
      const body = deviceBody(form);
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
  const shown = hf ? rows.filter((d) => (hf === 'breach' ? d.health.breaches.length > 0 : d.health.state === hf)) : rows;
  const dcName = (id) => dcs.find((d) => d.id === id)?.code || '—';
  // 선택은 지금 보이는(필터를 통과한) 장비 안에서만 센다 — 필터를 바꾸면 가려진 장비는 일괄 수정에 들어가지 않는다.
  const picked = shown.filter((d) => sel.has(d.id)).map((d) => d.id);
  const allOn = shown.length > 0 && picked.length === shown.length;
  const toggle = (id) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const selCol = corp.canManageDevices ? [{
    key: 'sel', nosort: true,
    title: <input type="checkbox" aria-label="보이는 장비 모두 선택" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(shown.map((d) => d.id)))} />,
    render: (d) => <input type="checkbox" aria-label={`${d.name} 선택`} checked={sel.has(d.id)} onChange={() => toggle(d.id)} />,
  }] : [];
  return (
    <>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {importing && <DeviceImport corp={corp} onClose={() => setImporting(false)} onDone={() => load()} />}
      {form && <DeviceForm corpId={corp.id} form={form} setForm={setForm} dcs={dcs} onSave={save} onCancel={() => setForm(null)} />}
      {picked.length > 0 && <BulkEdit corp={corp} ids={picked} dcs={dcs} onClear={() => setSel(new Set())} onDone={(m) => { setMsg(m); setError(null); setSel(new Set()); load(); }} />}
      <Card
        title={`장비 ${shown.length}대`}
        actions={(
          <>
            {!fixedDc && (
              <select value={filter.datacenterId} onChange={(e) => setFilter({ ...filter, datacenterId: e.target.value })}>
                <option value="">전체 데이터센터</option>
                {dcs.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
              </select>
            )}
            <select value={hf} onChange={(e) => setHf(e.target.value)}>
              {HEALTH_FILTERS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
            </select>
            <select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
              <option value="">전체 종류</option>
              {DEVICE_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
            </select>
            <input placeholder="이름·주소·시리얼" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
            <TagFilter corpId={corp.id} value={filter.tags} onChange={(v) => setFilter((f) => ({ ...f, tags: v }))} />
            <a className="btn" href={`${base}/devices/export.csv`} download>CSV 내보내기</a>
            {corp.canManageDevices && <button onClick={() => setImporting(true)}>CSV · Excel 가져오기</button>}
            {corp.canManageDevices && <button className="primary" onClick={() => setForm({ ...EMPTY_DEV, datacenterId: fixedDc || dcs[0]?.id || '' })}>장비 등록</button>}
          </>
        )}
      >
        <Table
          rows={shown}
          limit={500}
          columns={[
            ...selCol,
            { key: 'name', title: '이름', render: (d) => <a href={`#/corps/${corp.id}/devices/${d.id}`}>{d.name}</a> },
            { key: 'type', title: '종류', render: (d) => label(d.type) },
            { key: 'health', title: '상태', sort: (d) => HEALTH_ORDER[d.health.state] * 10 - d.health.breaches.length, render: (d) => <>{<HealthBadge health={d.health} />}{d.muted && <span className="badge" style={{ marginLeft: 4 }} title={`${d.muted.reason}${d.muted.until ? ` · ${fmtTime(d.muted.until)} 까지` : ''}`}>무음</span>}</> },
            ...(fixedDc ? [] : [{ key: 'datacenterId', title: '데이터센터', sort: (d) => dcName(d.datacenterId), render: (d) => <a href={`#/corps/${corp.id}/dc/${d.datacenterId}`}>{dcName(d.datacenterId)}</a> }]),
            { key: 'mgmtAddress', title: '관리 주소' },
            { key: 'model', title: '모델' },
            { key: 'serial', title: '시리얼' },
            { key: 'owner', title: '담당자' },
            { key: 'tags', title: '태그', sort: (d) => d.tags.join(' '), render: (d) => <TagChips tags={d.tags} /> },
            { key: 'status', title: '운영', render: (d) => label(d.status) },
            {
              key: 'violations', title: '정책', sort: (d) => d.violations.length,
              render: (d) => (d.violations.length
                ? <span className="badge warn" title={d.violations.map((v) => `[${v.policyName}] ${v.message}`).join('\n')}>위반 {d.violations.length}</span>
                : <span className="badge good">준수</span>),
            },
          ]}
        />
      </Card>
    </>
  );
}

export function Datacenters({ corp, onChange }) {
  const [rows, setRows] = useState([]);
  const [form, setForm] = useState({ code: '', name: '', location: '' });
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/datacenters`;
  const load = useCallback(() => get(base).then(setRows, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const add = async () => {
    setError(null);
    try { await post(base, form); setForm({ code: '', name: '', location: '' }); load(); onChange?.(); } catch (e) { setError(e); }
  };
  const remove = async (d) => {
    if (!window.confirm(`${d.code} 을(를) 삭제할까요?`)) return;
    try { await del(`${base}/${d.id}`); load(); onChange?.(); } catch (e) { setError(e); }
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

export function CorpPolicies({ corp }) {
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
            {mon.thresholds.ready != null && <> · CPU 준비율 <b>{mon.thresholds.ready}%</b></>}
            {mon.thresholds.latency != null && <> · 디스크 지연 <b>{mon.thresholds.latency}ms</b></>}
            {mon.thresholds.portErrors != null && <> · 포트 오류 <b>+{mon.thresholds.portErrors}건</b></>}
            {' · '}인증서 경고 <b>{mon.thresholds.certDays === 0 ? '끔' : `${mon.thresholds.certDays ?? 30}일 전`}</b>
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
      <FixSuggestions corp={corp} onApplied={load} />
    </>
  );
}

export function Members({ corp }) {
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

export function CorpAudit({ corp }) {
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
          { key: 'action', title: '동작', render: (r) => actionLabel(r.action) },
          { key: 'target', title: '대상' },
        ]}
      />
    </Card>
  );
}
