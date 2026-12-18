import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, label, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';

const TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const STATUS = { breached: ['목표 미달', 'bad'], at_risk: ['위험', 'warn'], ok: ['정상', 'good'], no_data: ['자료 없음', ''] };
const ORDER = { breached: 0, at_risk: 1, ok: 2, no_data: 3 };
export const SloBadge = ({ s }) => <span className={`badge ${STATUS[s][1]}`}>{STATUS[s][0]}</span>;
export const pctText = (v, d = 3) => (v == null ? '—' : `${Number(v.toFixed(d))}%`);
export const budgetText = (b) => (b == null ? '—' : b < 0 ? `초과 ${Math.round(-b * 100)}%` : `${Math.round(b * 100)}% 남음`);
export const burnText = (b) => (b == null ? '—' : `${b}×`);
const scopeText = (s) => [s.deviceTypes.length ? s.deviceTypes.map(label).join(', ') : '모든 종류', s.tagFilter && `태그 ${s.tagFilter}`].filter(Boolean).join(' · ');

export function Budget({ b }) {
  if (b == null) return '—';
  const w = Math.max(0, Math.min(1, b)) * 100;
  return (
    <span className="budget" title={budgetText(b)}>
      <span className={`budget-bar ${b < 0 ? 'bad' : b < 0.25 ? 'warn' : ''}`}><i style={{ width: `${w}%` }} /></span>
      <span>{budgetText(b)}</span>
    </span>
  );
}

/** 법인별 결과 표 — 목록·현황·법인 개요가 함께 쓴다. */
export function SloResults({ rows, showSlo = false, showCorp = true }) {
  return (
    <Table
      rows={rows}
      rowKey={(r) => `${r.sloId}|${r.corpId}`}
      empty="SLO 가 없습니다."
      columns={[
        { key: 'status', title: '상태', sort: (r) => ORDER[r.status], render: (r) => <SloBadge s={r.status} /> },
        ...(showSlo ? [{ key: 'sloName', title: 'SLO', render: (r) => <a href={r.href || `#/slos/${r.sloId}?corpId=${r.corpId}`}>{r.sloName}</a> }] : []),
        ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (r) => (showSlo ? r.corpCode : <a href={r.href || `#/slos/${r.sloId}?corpId=${r.corpId}`}>{r.corpCode} · {r.corpName}</a>) }] : []),
        { key: 'availability', title: '가용성', render: (r) => <b>{pctText(r.availability)}</b> },
        { key: 'target', title: '목표', render: (r) => `${r.target}% / ${r.windowDays}일` },
        { key: 'budgetRemaining', title: '오류 예산', render: (r) => <Budget b={r.budgetRemaining} /> },
        { key: 'burn1h', title: '소진 1h', render: (r) => burnText(r.burn1h) },
        { key: 'burn6h', title: '소진 6h', render: (r) => burnText(r.burn6h) },
        { key: 'devices', title: '대상', sort: (r) => (r.kind === 'service' ? -1 : r.devices), render: (r) => (r.kind === 'service' ? <span className="muted">서비스 · 기록 {Math.round(r.coverage * 100)}%</span>
          : <>장비 {r.devices}대{r.maintSamples > 0 && <span className="muted small" title="점검 시간에 걸친 표본은 가용성·오류 예산에서 뺍니다"> · 점검 뺌 {r.maintSamples}</span>}</>) },
      ]}
    />
  );
}

/** SLO 목록 → 법인별 결과를 한 줄씩 편 배열 */
export const flatten = (slos) => slos.flatMap((s) => s.results.map((r) => ({ ...r, sloId: s.id, sloName: s.name, target: s.target, windowDays: s.windowDays })));
/** 서비스 SLO(/api/services/slos) → 같은 표에 넣을 줄 */
export const flattenServices = (list) => list.map((x) => ({ ...x, kind: 'service', sloId: `s${x.id}`, sloName: `서비스 ${x.name}`, windowDays: x.days, href: `#/compute/services?svc=${x.id}&view=avail` }));

/** 현황·법인 개요의 SLO 카드 — SLO 가 하나도 없으면 그리지 않는다. */
export function SloCard({ corpId = null, title = 'SLO' }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    const qs = corpId ? `?corpId=${corpId}` : '';
    // 장비 SLO · 서비스 SLO 를 한 표에 — 한쪽을 못 읽어도 다른 쪽은 보인다.
    Promise.all([get(`/api/slos${qs}`).then(flatten, () => []), get(`/api/services/slos${qs}`).then((r) => flattenServices(r.services), () => [])])
      .then(([a, b]) => setRows([...a, ...b]));
  }, [corpId]);
  if (!rows || !rows.length) return null;
  const bad = rows.filter((r) => r.status === 'breached').length;
  const risk = rows.filter((r) => r.status === 'at_risk').length;
  const shown = [...rows].sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.budgetRemaining ?? 9) - (b.budgetRemaining ?? 9));
  return (
    <Card title={`${title} — 목표 미달 ${bad} · 위험 ${risk}`} actions={<a className="btn" href="#/slos">SLO 관리</a>}>
      <SloResults rows={shown.slice(0, 10)} showSlo showCorp={!corpId} />
    </Card>
  );
}

function SloForm({ init, corps, onDone, onCancel }) {
  const [f, setF] = useState(init);
  const [error, setError] = useState(null);
  const save = async () => {
    setError(null);
    const body = { name: f.name, target: Number(f.target), windowDays: Number(f.windowDays), deviceTypes: f.deviceTypes, tagFilter: f.tagFilter };
    try {
      if (f.id) await patch(`/api/slos/${f.id}`, body); else await post('/api/slos', { ...body, corpId: f.corpId || null });
      onDone();
    } catch (e) { setError(e); }
  };
  const toggle = (t) => setF({ ...f, deviceTypes: f.deviceTypes.includes(t) ? f.deviceTypes.filter((x) => x !== t) : [...f.deviceTypes, t] });
  return (
    <Card title={f.id ? `SLO 수정 — ${f.name}` : '새 SLO'}>
      <ErrorBox error={error} />
      <div className="form">
        <Field label="이름 *"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="예: 운영 ESXi 가용성" /></Field>
        {!f.id && (
          <Field label="범위">
            <select value={f.corpId} onChange={(e) => setF({ ...f, corpId: e.target.value })}>
              {corps.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
            </select>
          </Field>
        )}
        <Field label="목표 가용성(%) *"><input value={f.target} onChange={(e) => setF({ ...f, target: e.target.value })} inputMode="decimal" placeholder="99.9" /></Field>
        <Field label="기간">
          <select value={f.windowDays} onChange={(e) => setF({ ...f, windowDays: e.target.value })}>{[7, 14, 30].map((d) => <option key={d} value={d}>최근 {d}일</option>)}</select>
        </Field>
        <Field label="태그 범위(선택)"><input value={f.tagFilter} onChange={(e) => setF({ ...f, tagFilter: e.target.value })} placeholder="env:prod -role:test" /></Field>
      </div>
      <Field group label="장비 종류(고르지 않으면 전부)">
        <div className="checks">{TYPES.map((t) => <label key={t}><input type="checkbox" checked={f.deviceTypes.includes(t)} onChange={() => toggle(t)} /> {label(t)}</label>)}</div>
      </Field>
      <div className="actions" style={{ marginTop: 12 }}>
        <button className="primary" onClick={save} disabled={!f.name || !f.target}>저장</button>
        <button onClick={onCancel}>취소</button>
      </div>
    </Card>
  );
}

/** SLO 목록·관리 */
export default function SloPage({ me }) {
  const [slos, setSlos] = useState(null);
  const [svcSlos, setSvcSlos] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => get('/api/slos').then(setSlos, setError), []);
  useEffect(() => { get('/api/services/slos').then((r) => setSvcSlos(flattenServices(r.services)), setError); }, []);
  useEffect(() => { load(); }, [load]);
  const scopes = [
    ...(me.globalRole === 'central_admin' ? [['', '전 법인(법인마다 따로 계산)']] : []),
    ...me.memberships.filter((m) => m.role === 'corp_admin').map((m) => [String(m.corpId), `${m.corpCode} 법인`]),
  ];
  const remove = async (s) => {
    if (!window.confirm(`'${s.name}' SLO 를 지울까요?`)) return;
    try { await del(`/api/slos/${s.id}`); load(); } catch (e) { setError(e); }
  };
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: 'SLO' }]} />
      <div className="head">
        <div>
          <h2>SLO — 가용성 목표</h2>
          <p className="sub">가용성 = 정상 보고 ÷ (정상 + 장애 보고). 보고가 없거나 ‘모름’ 인 회차는 세지 않습니다. 소진 속도 1× 는 기간 끝에 오류 예산을 딱 다 쓰는 속도입니다.</p>
        </div>
        {scopes.length > 0 && !form && <div className="actions"><button className="primary" onClick={() => setForm({ name: '', corpId: scopes[0][0], target: '99.9', windowDays: '30', deviceTypes: [], tagFilter: '' })}>새 SLO</button></div>}
      </div>
      <ErrorBox error={error} />
      {form && <SloForm init={form} corps={scopes} onDone={() => { setForm(null); load(); }} onCancel={() => setForm(null)} />}
      {slos && slos.length === 0 && <Card><p className="muted">아직 장비 SLO 가 없습니다.{scopes.length ? ' ‘새 SLO’ 로 만드세요.' : ' 중앙 관리자나 법인 관리자가 만들 수 있습니다.'}</p></Card>}
      {slos && slos.map((s) => (
        <Card key={s.id} title={<>{s.name} <span className="muted small">{s.corpId ? `${s.corpCode} 법인` : '전 법인'} · 목표 {s.target}% / {s.windowDays}일 · {scopeText(s)}</span></>}
          actions={s.canEdit && <>
            <button onClick={() => setForm({ id: s.id, name: s.name, target: String(s.target), windowDays: String(s.windowDays), deviceTypes: s.deviceTypes, tagFilter: s.tagFilter })}>수정</button>
            <button className="danger" onClick={() => remove(s)}>삭제</button>
          </>}>
          <SloResults rows={flatten([s])} />
        </Card>
      ))}
      {svcSlos && (
        <Card title={<>서비스 SLO <span className="muted small">— 서비스 상태 기록으로 계산 · 정상·주의 = 가용, 문제 = 불가</span></>}>
          {svcSlos.length ? <SloResults rows={svcSlos} showSlo /> : null}
          <p className="muted small" style={{ margin: svcSlos.length ? '8px 0 0' : 0 }}>
            {svcSlos.length ? '' : '가용성 목표를 정한 서비스가 없습니다. '}목표는 <a href="#/compute/services">컴퓨팅 › 서비스</a> 에서 서비스를 고칠 때 정합니다(법인 관리자·운영자). ‘기록’ 은 기간 중 상태 기록이 있는 시간의 비율입니다.
          </p>
        </Card>
      )}
    </>
  );
}

/** SLO 상세 — 한 법인의 일별 가용률과 장애 기여 장비 */
export function SloDetail({ id, corpId }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/slos/${id}${corpId ? `?corpId=${corpId}` : ''}`).then(setD, setError); }, [id, corpId]);
  if (error) return <ErrorBox error={error} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const r = d.result;
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: 'SLO', href: '#/slos' }, { text: `${d.name} · ${r.corpCode}` }]} />
      <div className="head">
        <div>
          <h2><SloBadge s={r.status} /> {d.name} — <a href={`#/corps/${r.corpId}`}>{r.corpCode}</a></h2>
          <p className="sub">목표 {d.target}% / 최근 {d.windowDays}일 · {scopeText(d)} · 대상 장비 {r.devices}대 · 표본 {r.samples.toLocaleString()}건{r.maintSamples > 0 ? ` · 점검 시간 표본 ${r.maintSamples.toLocaleString()}건 뺌(${r.maintDevices}대)` : ''}</p>
        </div>
      </div>
      <div className="stats">
        <div className="stat"><div className="v">{pctText(r.availability)}</div><div className="l">가용성</div></div>
        <div className="stat"><div className="v">{budgetText(r.budgetRemaining)}</div><div className="l">오류 예산</div></div>
        <div className="stat"><div className="v">{burnText(r.burn1h)}</div><div className="l">소진 속도 1시간</div></div>
        <div className="stat"><div className="v">{burnText(r.burn6h)}</div><div className="l">소진 속도 6시간</div></div>
      </div>
      <Card title="일별 가용률(KST)">
        <div className="daystrip">
          {r.daily.map((x) => {
            const tone = x.availability == null ? 'none' : x.availability < d.target ? 'bad' : 'good';
            return <span key={x.day} className={`day ${tone}`} title={`${x.day} · ${x.availability == null ? '자료 없음' : `${x.availability}%`}`} />;
          })}
        </div>
        <p className="muted small">초록 = 그날 목표 이상 · 빨강 = 목표 미만 · 회색 = 자료 없음. 칸에 마우스를 올리면 값이 보입니다.</p>
      </Card>
      <Card title={`장애 기여 장비 ${r.contributors.length}대`}>
        <Table
          rows={r.contributors}
          rowKey={(x) => x.deviceId}
          empty="기간 안에 장애 보고가 없습니다."
          columns={[
            { key: 'name', title: '장비', render: (x) => <a href={`#/corps/${r.corpId}/devices/${x.deviceId}`}>{x.name}</a> },
            { key: 'type', title: '종류', render: (x) => label(x.type) },
            { key: 'downSamples', title: '장애 보고' },
            { key: 'shareOfErrors', title: '예산 사용 비중', render: (x) => (x.shareOfErrors == null ? '—' : `${Math.round(x.shareOfErrors * 100)}%`) },
            { key: 'availability', title: '장비 가용성', render: (x) => pctText(x.availability) },
          ]}
        />
      </Card>
      <p className="muted small">계산 시각 {fmtTime(Date.now())}. 점검 시간(1회성·반복 일정)에 걸친 시간 칸(1시간, 소진 속도는 5분)은 그 장비의 표본에서 통째로 뺍니다 — 운영 상태 '점검'·vCenter 유지보수 모드는 지난 기록이 없어 빼지 못하니 계획된 작업은 점검 시간으로 등록하세요.</p>
    </>
  );
}
