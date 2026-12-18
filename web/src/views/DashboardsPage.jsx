import React, { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, put, del } from '../api.js';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';
import MultiChart, { PALETTE, fmtVal } from '../components/MultiChart.jsx';

// 사용자 정의 대시보드 — 개인 소유. 위젯 둘: 여러 장비 겹쳐 보기 · 법인(태그로 좁힌) 평균·최대.
const METRIC_LABEL = { cpu: 'CPU', memory: '메모리', disk: '디스크', ready: 'CPU 준비율', latency: '디스크 지연', net: '네트워크', temp: '온도', power: '전력' };
const DEVICE_METRICS = Object.keys(METRIC_LABEL);
const CORP_METRICS = ['cpu', 'memory', 'disk'];
const RANGES = [['1h', '1시간'], ['6h', '6시간'], ['24h', '24시간'], ['7d', '7일'], ['30d', '30일']];
const MAX_SERIES = 8;
const MAX_WIDGETS = 12;

export default function DashboardsPage() {
  const [list, setList] = useState(null);
  const [error, setError] = useState(null);
  const [name, setName] = useState('');
  useEffect(() => { get('/api/dashboards').then(setList, setError); }, []);
  const create = async (e) => {
    e.preventDefault();
    try {
      const d = await post('/api/dashboards', { name, widgets: [] });
      window.location.hash = `#/dashboards/${d.id}?edit=1`;
    } catch (err) { setError(err); }
  };
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '대시보드' }]} />
      <div className="head">
        <div>
          <h2>대시보드</h2>
          <p className="sub">여러 장비의 같은 지표를 한 그래프에 겹쳐 보거나 법인 평균을 나란히 둡니다. 나만 보는 화면입니다.</p>
        </div>
      </div>
      <ErrorBox error={error} />
      {list && list.length > 0 && (
        <div className="dash-list" style={{ marginBottom: 16 }}>
          {list.map((d) => (
            <a key={d.id} href={`#/dashboards/${d.id}`}>
              <b>{d.name}</b>
              <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>위젯 {d.widgets.length}개 · 기본 {RANGES.find(([k]) => k === d.range)?.[1] || d.range}</div>
            </a>
          ))}
        </div>
      )}
      {list && list.length === 0 && <p className="muted">아직 만든 대시보드가 없습니다.</p>}
      <Card title="새 대시보드">
        <form className="pick" onSubmit={create}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="이름 (예: 서울 ESXi CPU)" maxLength={60} aria-label="대시보드 이름" />
          <button className="primary" disabled={!name.trim()}>만들기</button>
        </form>
      </Card>
    </>
  );
}

/** 위젯 계열 → 그래프 계열(색 slot 은 위젯 안 순서로 고정) */
function chartSeries(w) {
  if (w.kind === 'devices') return w.series.map((s) => ({ ...s, slot: Math.max(0, w.deviceIds.indexOf(s.deviceId)) }));
  return w.series.map((s, i) => ({ ...s, slot: i }));
}

const stat = (values) => {
  const v = values.filter((x) => typeof x === 'number');
  if (!v.length) return { avg: null, last: null };
  return { avg: Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10, last: v[v.length - 1] };
};

function WidgetView({ w, t, resolutionSec, gap }) {
  const series = chartSeries(w);
  const title = w.title || (w.kind === 'devices' ? `${METRIC_LABEL[w.metric]} · 장비 ${w.deviceIds.length}대` : `${METRIC_LABEL[w.metric]} · 법인 평균·최대`);
  const notes = [w.hidden ? `볼 수 없는 ${w.kind === 'corp' ? '법인' : `장비 ${w.hidden}대`}` : '', w.missing ? `지워진 ${w.kind === 'corp' ? '법인' : `장비 ${w.missing}대`}` : ''].filter(Boolean);
  return (
    <Card title={title} actions={<span className="muted" style={{ fontSize: 12 }}>{METRIC_LABEL[w.metric]} ({w.unit})</span>}>
      <MultiChart t={t} series={series} unit={w.unit} resolutionSec={resolutionSec} gap={gap} label={title} />
      {series.length > 0 && (
        <div className="legend">
          {series.map((s) => {
            const st = stat(s.values);
            const name = s.deviceId ? <a href={`#/corps/${s.corpId}/devices/${s.deviceId}`}>{s.label}</a> : s.label;
            return (
              <div key={s.key} className="legend-row">
                <i style={{ background: PALETTE[s.slot % PALETTE.length] }} />
                <span className="mchart-name">{name}{s.sub && <span className="muted"> · {s.sub}</span>}</span>
                <span className="muted">평균 {fmtVal(st.avg, w.unit)} · 마지막 {fmtVal(st.last, w.unit)}</span>
              </div>
            );
          })}
        </div>
      )}
      {w.kind === 'corp' && w.deviceCount !== null && w.deviceCount !== undefined && <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>태그 {w.tags} — 장비 {w.deviceCount}대</p>}
      {w.kind === 'corp' && w.top?.length > 0 && (
        <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>
          평균 상위: {w.top.map((x, i) => <React.Fragment key={x.deviceId}>{i > 0 && ', '}<a href={`#/corps/${w.corpId}/devices/${x.deviceId}`}>{x.name}</a> {fmtVal(x.avg, '%')}</React.Fragment>)}
        </p>
      )}
      {notes.length > 0 && <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>{notes.join(' · ')} — 그래프에서 뺐습니다.</p>}
    </Card>
  );
}

/** 장비 고르기 — 빠른 찾기 API(조회 범위 안만)로 이름·주소 검색 */
function DevicePicker({ picked, onChange }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState([]);
  const seq = useRef(0);
  useEffect(() => {
    const s = (seq.current += 1);
    if (q.trim().length < 2) { setRes([]); return undefined; }
    const h = setTimeout(() => get(`/api/search?q=${encodeURIComponent(q.trim())}`).then((r) => { if (s === seq.current) setRes(r.devices); }, () => {}), 200);
    return () => clearTimeout(h);
  }, [q]);
  const full = picked.length >= MAX_SERIES;
  return (
    <div>
      <div className="pick">
        {picked.map((d, i) => (
          <span key={d.id} className="chip saved">
            <i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: PALETTE[i] }} />
            {d.name}{d.corpCode && <span className="muted">{d.corpCode}</span>}
            <button type="button" className="linkish" aria-label={`${d.name} 빼기`} onClick={() => onChange(picked.filter((x) => x.id !== d.id))}>×</button>
          </span>
        ))}
      </div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={full ? `장비는 ${MAX_SERIES}대까지입니다` : '장비 이름·주소로 찾기 (2자 이상)'} disabled={full} aria-label="장비 찾기" style={{ marginTop: 6, width: '100%', boxSizing: 'border-box' }} />
      {res.length > 0 && !full && (
        <div className="pick-results">
          {res.filter((d) => !picked.some((p) => p.id === d.id)).map((d) => (
            <button type="button" key={d.id} onClick={() => { onChange([...picked, { id: d.id, name: d.name, corpCode: d.corpCode }]); setQ(''); }}>
              <b className="qs-m">{d.name}</b><span className="qs-s muted">{d.corpCode} · {d.dcCode} · {d.mgmtAddress}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 위젯 추가·수정 양식 */
function WidgetForm({ initial, corps, onSave, onCancel }) {
  const [kind, setKind] = useState(initial?.kind || 'devices');
  const [title, setTitle] = useState(initial?.title || '');
  const [metric, setMetric] = useState(initial?.metric || 'cpu');
  const [devices, setDevices] = useState(initial?.devices || []);
  const [corpId, setCorpId] = useState(initial?.corpId || corps[0]?.id || '');
  const [tags, setTags] = useState(initial?.tags || '');
  const metrics = kind === 'devices' ? DEVICE_METRICS : CORP_METRICS;
  const ok = kind === 'devices' ? devices.length > 0 : !!corpId;
  const save = (e) => {
    e.preventDefault();
    const m = metrics.includes(metric) ? metric : 'cpu';
    onSave(kind === 'devices'
      ? { kind, title: title.trim(), metric: m, deviceIds: devices.map((d) => d.id), devices }
      : { kind, title: title.trim(), metric: m, corpId: Number(corpId), tags: tags.trim() });
  };
  return (
    <form className="subform" onSubmit={save}>
      <div className="grid2">
        <Field label="종류">
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="devices">장비 겹쳐 보기</option>
            <option value="corp">법인 평균·최대</option>
          </select>
        </Field>
        <Field label="지표">
          <select value={metrics.includes(metric) ? metric : 'cpu'} onChange={(e) => setMetric(e.target.value)}>
            {metrics.map((m) => <option key={m} value={m}>{METRIC_LABEL[m]}</option>)}
          </select>
        </Field>
        <Field label="제목(비우면 자동)"><input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={60} /></Field>
        {kind === 'corp' && (
          <Field label="법인">
            <select value={corpId} onChange={(e) => setCorpId(e.target.value)}>
              {corps.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
            </select>
          </Field>
        )}
        {kind === 'corp' && <Field label="태그로 좁히기(선택)"><input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="env:prod -team:lab" maxLength={300} /></Field>}
      </div>
      {kind === 'devices' && <div className="field"><span>장비 (최대 {MAX_SERIES}대, 넣은 순서대로 색이 정해집니다)</span><DevicePicker picked={devices} onChange={setDevices} /></div>}
      <div className="actions" style={{ marginTop: 10 }}>
        <button className="primary" disabled={!ok}>{initial ? '바꾸기' : '추가'}</button>
        <button type="button" onClick={onCancel}>취소</button>
      </div>
    </form>
  );
}

export function DashboardView({ id, corps, edit: editInit }) {
  const [dash, setDash] = useState(null);
  const [data, setData] = useState(null);
  const [range, setRange] = useState(null);
  const [error, setError] = useState(null);
  const [edit, setEdit] = useState(!!editInit);
  const [form, setForm] = useState(null); // null | 'new' | index
  const [name, setName] = useState('');
  const seq = useRef(0);

  const load = useCallback(async (r) => {
    const s = (seq.current += 1);
    try {
      const [d, x] = await Promise.all([get(`/api/dashboards/${id}`), get(`/api/dashboards/${id}/data${r ? `?range=${r}` : ''}`)]);
      if (s !== seq.current) return; // 늦게 온 이전 응답은 버린다
      setDash(d); setData(x); setName(d.name); setRange(x.range); setError(null);
    } catch (err) { if (s === seq.current) setError(err); }
  }, [id]);
  useEffect(() => { load(null); }, [load]);

  const saveWidgets = async (widgets) => {
    try {
      await put(`/api/dashboards/${id}`, { widgets: widgets.map(({ devices, ...w }) => w) });
      setForm(null);
      await load(range);
    } catch (err) { setError(err); }
  };
  if (error && !dash) return <ErrorBox error={error} />;
  if (!dash || !data) return <div className="muted">불러오는 중…</div>;

  // 편집 양식에 장비 이름을 채운다(데이터 응답의 계열 이름)
  const withNames = (w, i) => {
    if (w.kind !== 'devices') return w;
    const names = new Map((data.widgets[i]?.series || []).map((s) => [s.deviceId, s]));
    return { ...w, devices: w.deviceIds.filter((d) => names.has(d)).map((d) => ({ id: d, name: names.get(d).label, corpCode: names.get(d).sub })) };
  };
  const widgets = dash.widgets;
  const move = (i, dir) => { const a = [...widgets]; [a[i], a[i + dir]] = [a[i + dir], a[i]]; saveWidgets(a); };
  const gap = Math.max(1, Math.ceil(450 / data.resolutionSec) - 1);

  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '대시보드', href: '#/dashboards' }, { text: dash.name }]} />
      <div className="head">
        <div>
          <h2>{dash.name}</h2>
          <p className="sub">위젯 {widgets.length}개 · 기간을 바꾸면 이 화면에만 적용됩니다{edit ? '' : ' (기본 기간은 편집에서)'}.</p>
        </div>
        <div className="actions">
          <select value={range || ''} onChange={(e) => { setRange(e.target.value); load(e.target.value); }} aria-label="기간">
            {RANGES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <button onClick={() => load(range)}>새로고침</button>
          <button className={edit ? 'primary' : ''} onClick={() => { setEdit(!edit); setForm(null); }}>{edit ? '편집 끝' : '편집'}</button>
        </div>
      </div>
      <ErrorBox error={error} />
      {edit && (
        <Card title="대시보드 설정">
          <div className="pick">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} aria-label="이름" />
            <select value={dash.range} onChange={(e) => put(`/api/dashboards/${id}`, { range: e.target.value }).then(() => load(e.target.value), setError)} aria-label="기본 기간">
              {RANGES.map(([k, l]) => <option key={k} value={k}>기본 {l}</option>)}
            </select>
            <button disabled={!name.trim() || name === dash.name} onClick={() => put(`/api/dashboards/${id}`, { name }).then(() => load(range), setError)}>이름 저장</button>
            <button className="danger" onClick={() => { if (window.confirm(`'${dash.name}' 대시보드를 지울까요?`)) del(`/api/dashboards/${id}`).then(() => { window.location.hash = '#/dashboards'; }, setError); }}>대시보드 지우기</button>
          </div>
          {form === 'new'
            ? <div style={{ marginTop: 12 }}><WidgetForm corps={corps} onSave={(w) => saveWidgets([...widgets, w])} onCancel={() => setForm(null)} /></div>
            : <div style={{ marginTop: 12 }}><button className="primary" disabled={widgets.length >= MAX_WIDGETS} onClick={() => setForm('new')}>위젯 추가</button>{widgets.length >= MAX_WIDGETS && <span className="muted"> 위젯은 {MAX_WIDGETS}개까지입니다.</span>}</div>}
        </Card>
      )}
      {widgets.length === 0 && !edit && <p className="muted">위젯이 없습니다. '편집' 에서 추가하세요.</p>}
      <div className="dash-grid">
        {data.widgets.map((w, i) => (
          <div key={i} style={{ minWidth: 0 }}>
            {edit && form === i
              ? <WidgetForm initial={withNames(widgets[i], i)} corps={corps} onSave={(nw) => saveWidgets(widgets.map((x, k) => (k === i ? nw : x)))} onCancel={() => setForm(null)} />
              : <WidgetView w={w} t={data.t} resolutionSec={data.resolutionSec} gap={gap} />}
            {edit && form !== i && (
              <div className="actions" style={{ margin: '-8px 0 8px' }}>
                <button onClick={() => setForm(i)}>수정</button>
                <button disabled={i === 0} onClick={() => move(i, -1)}>앞으로</button>
                <button disabled={i === widgets.length - 1} onClick={() => move(i, 1)}>뒤로</button>
                <button className="danger" onClick={() => saveWidgets(widgets.filter((_, k) => k !== i))}>빼기</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </>
  );
}
