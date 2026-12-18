import React, { useEffect, useRef, useState } from 'react';
import { get, post, put, label } from '../api.js';
import { Card, ErrorBox } from '../components/ui.jsx';
import Table from '../components/Table.jsx';
import MultiChart, { PALETTE, fmtVal } from '../components/MultiChart.jsx';

// 지표 탐색 — 볼 수 있는 법인 안에서 지표를 법인·데이터센터·종류·태그 값·장비로 묶어 추이와 순위를 본다.
// 상태는 주소(#/explore?…)에 두어 저장한 보기(☆)·링크로 그대로 다시 연다. 표의 묶음을 누르면 한 단계 좁혀 들어간다.
const METRICS = [['cpu', 'CPU'], ['memory', '메모리'], ['disk', '디스크'], ['ready', 'CPU 준비율'], ['latency', '디스크 지연'], ['net', '네트워크'], ['inlet', '흡기 온도'], ['temp', '온도'], ['power', '전력']];
const BYS = [['corp', '법인'], ['datacenter', '데이터센터'], ['type', '장비 종류'], ['device', '장비'], ['tag', '태그 값']];
const RANGES = [['1h', '1시간'], ['6h', '6시간'], ['24h', '24시간'], ['7d', '7일'], ['30d', '30일']];
const TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const KEYS = ['metric', 'by', 'range', 'agg', 'corpId', 'datacenterId', 'type', 'tags'];

function stateOf(query) {
  const s = Object.fromEntries(KEYS.map((k) => [k, query.get(k) || '']));
  return { ...s, metric: s.metric || 'cpu', by: s.by || 'corp', range: s.range || '24h', agg: s.agg || 'avg' };
}
const hashOf = (s) => {
  const p = new URLSearchParams();
  for (const k of KEYS) if (s[k]) p.set(k, s[k]);
  return `#/explore?${p.toString()}`;
};
/** 대시보드 '묶어 보기' 위젯 → 탐색 주소(기간은 그 대시보드에서 보던 기간) */
export const exploreHref = (w, range) => hashOf({ metric: w.metric, by: w.by, range, agg: w.agg, corpId: w.corpId ? String(w.corpId) : '', datacenterId: w.datacenterId ? String(w.datacenterId) : '', type: w.type || '', tags: w.tags || '' });
const MAX_WIDGETS = 12;

/** 지금 보는 조건을 대시보드 위젯으로 — 있는 대시보드 끝에 붙이거나 새로 만든다. */
function AddToDashboard({ s, onClose }) {
  const [list, setList] = useState(null);
  const [target, setTarget] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    get('/api/dashboards').then((l) => {
      const first = l.find((d) => d.widgets.length < MAX_WIDGETS);
      setList(l); setTarget(first ? String(first.id) : 'new');
    }, setError);
  }, []);
  const widget = { kind: 'explore', title: '', metric: s.metric, by: s.by, agg: s.agg, corpId: s.corpId ? Number(s.corpId) : null, datacenterId: s.datacenterId ? Number(s.datacenterId) : null, type: s.type, tags: s.tags, top: 8 };
  const add = async (e) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      if (target === 'new') {
        const d = await post('/api/dashboards', { name: name.trim(), range: s.range, widgets: [widget] });
        setDone(d);
      } else {
        const d = list.find((x) => String(x.id) === target);
        setDone(await put(`/api/dashboards/${d.id}`, { widgets: [...d.widgets, widget] }));
      }
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  const full = (d) => d.widgets.length >= MAX_WIDGETS;
  return (
    <Card title="대시보드에 추가" actions={<button className="linkish" onClick={onClose} aria-label="닫기">닫기</button>}>
      <ErrorBox error={error} />
      {done ? (
        <p style={{ margin: 0 }}>'{done.name}' 에 넣었습니다(위젯 {done.widgets.length}개). <a href={`#/dashboards/${done.id}`}>대시보드 열기</a></p>
      ) : list && (
        <form className="explore-bar" onSubmit={add}>
          <label>넣을 곳 <select value={target} onChange={(e) => setTarget(e.target.value)}>
            {list.map((d) => <option key={d.id} value={d.id} disabled={full(d)}>{d.name}{full(d) ? ` (가득 참 · ${MAX_WIDGETS}개)` : ` (위젯 ${d.widgets.length}개)`}</option>)}
            <option value="new">새 대시보드…</option>
          </select></label>
          {target === 'new' && <input value={name} onChange={(e) => setName(e.target.value)} placeholder="새 대시보드 이름" maxLength={60} aria-label="새 대시보드 이름" />}
          <button className="primary" disabled={busy || !target || (target === 'new' && !name.trim())}>넣기</button>
          <span className="muted small">지금 고른 지표·묶기·거르기가 위젯이 됩니다. 법인을 고르지 않았으면 볼 때마다 그 사람이 볼 수 있는 법인 전부입니다.</span>
        </form>
      )}
    </Card>
  );
}

export default function ExplorePage({ corps, query }) {
  const s = stateOf(query);
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [dcs, setDcs] = useState([]);
  const [tagKey, setTagKey] = useState(s.by.startsWith('tag:') ? s.by.slice(4) : '');
  const [tagsDraft, setTagsDraft] = useState(s.tags);
  const [adding, setAdding] = useState(false);
  const seq = useRef(0);
  const qs = KEYS.map((k) => `${k}=${encodeURIComponent(s[k])}`).join('&');
  useEffect(() => {
    const my = (seq.current += 1);
    setError(null);
    get(`/api/metrics/explore?${qs}`).then((x) => { if (my === seq.current) setD(x); }, (e) => { if (my === seq.current) { setD(null); setError(e); } });
  }, [qs]);
  useEffect(() => {
    if (!s.corpId) { setDcs([]); return; }
    get(`/api/corps/${s.corpId}/datacenters`).then(setDcs, () => setDcs([]));
  }, [s.corpId]);
  useEffect(() => { setTagsDraft(s.tags); }, [s.tags]);
  useEffect(() => { if (s.by.startsWith('tag:')) setTagKey(s.by.slice(4)); }, [s.by]);
  const go = (patch) => { window.location.hash = hashOf({ ...s, ...patch }); };
  const byKind = s.by.startsWith('tag:') ? 'tag' : s.by;
  const setBy = (k) => {
    if (k !== 'tag') go({ by: k });
    else if (tagKey) go({ by: `tag:${tagKey}` });
    else setTagKey('env');
  };
  /** 묶음 하나로 좁혀 들어가는 주소(없으면 null) */
  const drillPatch = (g) => {
    if (byKind === 'corp') return { corpId: String(g.corpId), datacenterId: '', by: 'datacenter' };
    if (byKind === 'datacenter') return { corpId: String(g.corpId || s.corpId), datacenterId: String(g.datacenterId), by: 'device' };
    if (byKind === 'type') return { type: g.type, by: 'device' };
    if (byKind === 'tag' && g.tag) return { tags: [s.tags, g.tag].filter(Boolean).join(' '), by: 'device' };
    return null;
  };
  const metricLabel = (METRICS.find(([k]) => k === s.metric) || [, s.metric])[1];
  const slotOf = new Map((d?.series || []).map((x) => [x.key, x.slot]));
  const groupName = (g) => (byKind === 'type' ? label(g.label) : g.label);
  return (
    <>
      <div className="head">
        <div>
          <h2>지표 탐색</h2>
          <p className="sub">볼 수 있는 법인 안에서 지표를 묶어 비교합니다. 평균은 표본 합 ÷ 표본 수, 최대는 장비 값 중 최대입니다. 묶음을 누르면 한 단계 좁혀 봅니다.</p>
        </div>
        <div className="actions"><button onClick={() => setAdding(true)} disabled={adding}>대시보드에 추가</button><a className="btn" href="#/">현황으로</a></div>
      </div>
      <Card>
        <div className="explore-bar">
          <label>지표 <select value={s.metric} onChange={(e) => go({ metric: e.target.value })}>{METRICS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select></label>
          <label>묶기 <select value={byKind} onChange={(e) => setBy(e.target.value)}>{BYS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select></label>
          {byKind === 'tag' && (
            <form onSubmit={(e) => { e.preventDefault(); if (tagKey.trim()) go({ by: `tag:${tagKey.trim().toLowerCase()}` }); }} className="inline-form">
              <input value={tagKey} onChange={(e) => setTagKey(e.target.value)} placeholder="태그 키(예: env)" aria-label="태그 키" style={{ width: 120 }} />
              <button type="submit">적용</button>
            </form>
          )}
          <div className="seg" role="group" aria-label="값">
            {[['avg', '평균'], ['max', '최대']].map(([k, t]) => <button key={k} className={s.agg === k ? 'on' : ''} onClick={() => go({ agg: k })}>{t}</button>)}
          </div>
          <div className="seg" role="group" aria-label="기간">
            {RANGES.map(([k, t]) => <button key={k} className={s.range === k ? 'on' : ''} onClick={() => go({ range: k })}>{t}</button>)}
          </div>
        </div>
        <div className="explore-bar">
          <label>법인 <select value={s.corpId} onChange={(e) => go({ corpId: e.target.value, datacenterId: '' })}>
            <option value="">모든 법인</option>
            {corps.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select></label>
          {s.corpId && (
            <label>데이터센터 <select value={s.datacenterId} onChange={(e) => go({ datacenterId: e.target.value })}>
              <option value="">전체</option>
              {dcs.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}
            </select></label>
          )}
          <label>종류 <select value={s.type} onChange={(e) => go({ type: e.target.value })}>
            <option value="">전체</option>
            {TYPES.map((k) => <option key={k} value={k}>{label(k)}</option>)}
          </select></label>
          <form onSubmit={(e) => { e.preventDefault(); go({ tags: tagsDraft.trim() }); }} className="inline-form">
            <input value={tagsDraft} onChange={(e) => setTagsDraft(e.target.value)} placeholder="태그 거르기(env:prod -env:dev)" aria-label="태그 거르기" />
            <button type="submit">거르기</button>
          </form>
          {(s.corpId || s.datacenterId || s.type || s.tags) && <button onClick={() => go({ corpId: '', datacenterId: '', type: '', tags: '' })}>거르기 풀기</button>}
        </div>
      </Card>
      {adding && <AddToDashboard key={qs} s={s} onClose={() => setAdding(false)} />}
      <ErrorBox error={error} />
      {!d && !error && <div className="muted">불러오는 중…</div>}
      {d && (
        <>
          <Card title={`${metricLabel} ${s.agg === 'max' ? '최대' : '평균'} — ${(BYS.find(([k]) => k === byKind) || [, ''])[1]}별${byKind === 'tag' ? `(${s.by.slice(4)})` : ''}`}
            actions={<span className="muted small">장비 {d.deviceCount}대 · 묶음 {d.groupCount}개{d.series.length < d.groupCount ? ` 중 위 ${d.series.length}개 그래프` : ''}</span>}>
            <MultiChart t={d.t} series={d.series} unit={d.unit} resolutionSec={d.resolutionSec} label={metricLabel} />
            {d.series.length > 0 && (
              <div className="legend">
                {d.series.map((x) => (
                  <div key={x.key} className="legend-row"><i style={{ background: PALETTE[x.slot % PALETTE.length] }} /><span className="mchart-name">{byKind === 'type' ? label(x.label) : x.label}</span></div>
                ))}
              </div>
            )}
            <p className="muted small" style={{ margin: '6px 0 0' }}>
              {d.source === 'group' ? '법인·데이터센터·종류별 값은 보고 때 미리 합쳐 둔 값입니다(그때의 데이터센터·종류 기준 · 이 기능 전 기간은 비어 있습니다). ' : ''}
              {d.coarsened ? '장비가 많아 1시간 칸으로 보입니다. ' : ''}
              칸 {d.resolutionSec >= 3600 ? '1시간' : '5분'}.
            </p>
          </Card>
          <Card title="묶음별">
            <Table rows={d.groups} rowKey={(g) => g.key} limit={50} empty="이 범위에 장비가 없습니다." columns={[
              { key: 'label', title: '묶음', sort: (g) => groupName(g), render: (g) => {
                const dot = slotOf.has(g.key) ? <i className="dot-sq" style={{ background: PALETTE[slotOf.get(g.key) % PALETTE.length] }} /> : null;
                if (byKind === 'device') return <>{dot}{g.deviceId && g.corpId ? <a href={`#/corps/${g.corpId}/devices/${g.deviceId}`}>{g.label}</a> : g.label}</>;
                const p = drillPatch(g);
                return <>{dot}{p ? <a href={hashOf({ ...s, ...p })}>{groupName(g)}</a> : groupName(g)}</>;
              } },
              { key: 'devices', title: '장비', sort: (g) => g.devices, render: (g) => g.devices },
              { key: 'avg', title: '평균', sort: (g) => g.avg ?? -1, render: (g) => fmtVal(g.avg, d.unit) },
              { key: 'max', title: '최대', sort: (g) => g.max ?? -1, render: (g) => fmtVal(g.max, d.unit) },
            ]} />
            {d.groupCount > d.groups.length && <p className="muted small" style={{ marginBottom: 0 }}>묶음이 많아 값 순 앞 {d.groups.length}개만 보입니다 — 거르기로 좁혀 보세요.</p>}
          </Card>
        </>
      )}
    </>
  );
}
