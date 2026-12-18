import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, label, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import { fmtVal } from '../components/MultiChart.jsx';
import { exploreHref } from './ExplorePage.jsx';

// 묶음 감시 — 법인·데이터센터·(법인 안) 장비 종류로 묶은 지표가 정한 시간 동안 임계를 넘으면 알림(알림 종류 '묶음 감시').
// 전 법인 감시는 중앙 관리자, 법인 감시는 그 법인 관리자가 만든다. 미리보기로 지금 값과 지난 24시간에 울렸을 횟수를 본다.
const METRICS = [['cpu', 'CPU', '%'], ['memory', '메모리', '%'], ['disk', '디스크', '%'], ['ready', 'CPU 준비율', '%'], ['latency', '디스크 지연', 'ms'], ['net', '네트워크', 'Mbps'], ['inlet', '흡기 온도', '°C'], ['temp', '온도', '°C'], ['power', '전력', 'W']];
const BYS = [['datacenter', '데이터센터'], ['corp', '법인'], ['type', '장비 종류(법인 안)']];
const TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const FORS = [5, 10, 15, 30, 60, 120, 240, 360];
const unitOf = (m) => (METRICS.find(([k]) => k === m) || [])[2] || '';
const byText = (by) => (BYS.find(([k]) => k === by) || [, by])[1];
const EMPTY = { name: '', corpId: '', metric: 'cpu', agg: 'avg', by: 'datacenter', op: '>', threshold: '85', forMinutes: 30, type: '', enabled: true };

/** 묶음 하나를 장비별로 펼친 지표 탐색 */
const groupHref = (g, m) => exploreHref({ metric: m.metric, by: 'device', agg: m.agg || 'avg', corpId: g.corpId, datacenterId: g.datacenterId, type: g.type || m.type || '', tags: '' }, '6h');

export default function GroupMonitors({ corps }) {
  const [d, setD] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const load = useCallback(() => get('/api/group-monitors').then(setD, setError), []);
  useEffect(() => { load(); }, [load]);
  if (!d) return error ? <ErrorBox error={error} /> : <div className="muted">불러오는 중…</div>;
  const corpCode = (id) => corps.find((c) => c.id === id)?.code || `#${id}`;
  const scopes = [...(d.canCreate.all ? [['', '전 법인']] : []), ...d.canCreate.corpIds.map((id) => [String(id), corpCode(id)])];
  const body = () => ({ ...form, threshold: Number(form.threshold), forMinutes: Number(form.forMinutes), corpId: form.corpId === '' ? null : Number(form.corpId) });
  const open = (m) => { setPreview(null); setError(null); setForm(m ? { ...m, corpId: m.corpId === null ? '' : String(m.corpId), threshold: String(m.threshold) } : { ...EMPTY, corpId: scopes[0]?.[0] ?? '' }); };
  const save = async () => {
    setBusy(true); setError(null);
    try {
      const { id, corpId, ...rest } = body();
      const pick = { name: rest.name, metric: rest.metric, agg: rest.agg, by: rest.by, op: rest.op, threshold: rest.threshold, forMinutes: rest.forMinutes, type: rest.type, enabled: rest.enabled };
      if (id) await patch(`/api/group-monitors/${id}`, pick); else await post('/api/group-monitors', { ...pick, corpId });
      setForm(null); setPreview(null); await load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const runPreview = async () => {
    setBusy(true); setError(null);
    try { const b = body(); setPreview({ ...(await post('/api/group-monitors/preview', { ...b, name: b.name || '미리보기' })), metric: b.metric, agg: b.agg, type: b.type }); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const remove = async (m) => {
    if (!window.confirm(`'${m.name}' 묶음 감시를 지울까요? 울리던 묶음은 복구 알림 없이 사라집니다.`)) return;
    try { await del(`/api/group-monitors/${m.id}`); load(); } catch (e) { setError(e); }
  };
  const set = (k) => (e) => { setForm({ ...form, [k]: e.target.value }); setPreview(null); };
  const canCreate = scopes.length > 0;
  const okThreshold = form && form.threshold.trim() !== '' && Number.isFinite(Number(form.threshold));

  return (
    <>
      {d.alerts.length > 0 && (
        <Card title={`울리는 묶음 ${d.alerts.length}개`}>
          <AlertTable rows={d.alerts} monitors={d.monitors} />
        </Card>
      )}
      <Card title={`묶음 감시 ${d.monitors.length}개`} actions={<div className="actions"><button onClick={load}>새로고침</button>{canCreate && !form && <button className="primary" onClick={() => open(null)}>감시 추가</button>}</div>}>
        <ErrorBox error={error} />
        <p className="muted" style={{ marginTop: 0 }}>
          장비 하나하나가 아니라 데이터센터·법인·장비 종류로 묶은 값(평균 = 표본 합 ÷ 표본 수, 최대 = 장비 값 중 최대)을 5분 칸으로 봅니다.
          정한 시간 동안 모든 칸이 임계를 넘으면 알리고, 가장 최근 칸이 내려오면 복구로 봅니다. 값이 빈 칸이 섞이면 상태를 바꾸지 않습니다.
          알림은 알림 채널에서 종류 ‘묶음 감시’ 를 고른 채널로 갑니다. 법인 전체 점검 시간 중에는 알리지 않습니다.
        </p>
        {form && (
          <div className="subform">
            <div className="form">
              <Field label="이름 *"><input value={form.name} onChange={set('name')} maxLength={60} placeholder="예: 데이터센터 CPU 압박" /></Field>
              <Field label="범위">
                <select value={form.corpId} onChange={set('corpId')} disabled={!!form.id}>
                  {(form.id ? [[form.corpId, form.corpId === '' ? '전 법인' : corpCode(Number(form.corpId))]] : scopes).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                </select>
              </Field>
              <Field label="지표">
                <div className="pick">
                  <select value={form.metric} onChange={set('metric')} aria-label="지표">{METRICS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
                  <select value={form.agg} onChange={set('agg')} aria-label="값"><option value="avg">평균</option><option value="max">최대</option></select>
                </div>
              </Field>
              <Field label="묶기">
                <select value={form.by} onChange={set('by')}>{BYS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
              </Field>
              <Field label={`임계 (${unitOf(form.metric)}) *`}>
                <div className="pick">
                  <select value={form.op} onChange={set('op')} aria-label="비교"><option value=">">넘으면</option><option value="<">밑돌면</option></select>
                  <input value={form.threshold} onChange={set('threshold')} inputMode="decimal" aria-label="임계 값" style={{ width: 90 }} />
                </div>
              </Field>
              <Field label="지속 시간">
                <select value={form.forMinutes} onChange={set('forMinutes')}>{FORS.map((m) => <option key={m} value={m}>{m >= 60 ? `${m / 60}시간` : `${m}분`}</option>)}</select>
              </Field>
              <Field label="장비 종류(선택)">
                <select value={form.type} onChange={set('type')}><option value="">전체</option>{TYPES.map((x) => <option key={x} value={x}>{label(x)}</option>)}</select>
              </Field>
            </div>
            <label className="checks" style={{ marginTop: 8 }}><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> 사용</label>
            <div className="actions" style={{ marginTop: 10 }}>
              <button className="primary" onClick={save} disabled={busy || !form.name.trim() || !okThreshold}>저장</button>
              <button onClick={runPreview} disabled={busy || !okThreshold}>미리보기</button>
              <button onClick={() => { setForm(null); setPreview(null); setError(null); }}>취소</button>
            </div>
            {preview && <Preview p={preview} />}
          </div>
        )}
        <Table
          rows={d.monitors}
          rowKey={(m) => m.id}
          empty="묶음 감시가 없습니다."
          columns={[
            { key: 'name', title: '이름', render: (m) => <>{m.name}{!m.enabled && <span className="badge" style={{ marginLeft: 6 }}>꺼짐</span>}</> },
            { key: 'scope', title: '범위', sort: (m) => m.corpCode || '', render: (m) => m.corpCode || '전 법인' },
            { key: 'by', title: '묶기', sort: (m) => byText(m.by), render: (m) => `${byText(m.by)}${m.type ? ` · ${label(m.type)}` : ''}` },
            { key: 'condition', title: '조건' },
            { key: 'alerts', title: '울림', sort: (m) => d.alerts.filter((a) => a.monitorId === m.id).length, render: (m) => d.alerts.filter((a) => a.monitorId === m.id).length || '—' },
            { key: 'act', title: '', nosort: true, render: (m) => (m.canEdit ? <div className="actions"><button onClick={() => open(m)}>수정</button><button className="danger" onClick={() => remove(m)}>삭제</button></div> : null) },
          ]}
        />
      </Card>
    </>
  );
}

/** 울리는 묶음 표 — 현황 카드와 같이 쓴다 */
export function AlertTable({ rows, monitors = [], limit }) {
  const mon = (id) => monitors.find((m) => m.id === id) || {};
  return (
    <Table
      rows={rows}
      rowKey={(a) => `${a.monitorId}|${a.key}`}
      limit={limit}
      columns={[
        { key: 'label', title: '묶음', render: (a) => <a href={groupHref(a, { ...mon(a.monitorId), metric: a.metric })}>{a.label}</a> },
        { key: 'name', title: '감시', render: (a) => <>{a.name} <span className="muted small">{a.condition}</span>{a.muted && <span className="badge" style={{ marginLeft: 6 }}>무음</span>}</> },
        { key: 'value', title: '최근 값', sort: (a) => a.value ?? -Infinity, render: (a) => fmtVal(a.value, a.unit) },
        { key: 'peak', title: '가장 나쁜 값', sort: (a) => a.peak ?? -Infinity, render: (a) => fmtVal(a.peak, a.unit) },
        { key: 'since', title: '시작', sort: (a) => a.since, render: (a) => fmtTime(a.since) },
      ]}
    />
  );
}

function Preview({ p }) {
  const u = p.unit;
  return (
    <div style={{ marginTop: 12 }}>
      <b>미리보기 — {p.condition}</b>
      <p className="muted small" style={{ margin: '4px 0 8px' }}>지난 24시간을 5분 칸으로 다시 굴려 본 추정입니다(실제 알림은 저장한 뒤부터). 볼 수 있는 법인의 묶음만 보입니다.</p>
      <Table
        rows={p.rows}
        rowKey={(r) => r.key}
        limit={30}
        empty="이 조건에 맞는 묶음 값이 없습니다(묶음 롤업이 쌓이기 전이거나 범위에 장비가 없음)."
        columns={[
          { key: 'label', title: '묶음', render: (r) => <a href={groupHref(r, p)}>{r.label}</a> },
          { key: 'latest', title: '마지막 값', sort: (r) => r.latest ?? -Infinity, render: (r) => <>{fmtVal(r.latest, u)}{r.breachNow && <span className="badge bad" style={{ marginLeft: 6 }}>넘음</span>}</> },
          { key: 'alertNow', title: '지금이면', sort: (r) => Number(r.alertNow), render: (r) => (r.alertNow ? <b className="bad-text">울림</b> : '조용') },
          { key: 'opens24h', title: '24시간 울린 횟수', sort: (r) => r.opens24h, render: (r) => r.opens24h || '—' },
          { key: 'alertMinutes24h', title: '울린 시간', sort: (r) => r.alertMinutes24h, render: (r) => (r.alertMinutes24h ? `${r.alertMinutes24h}분` : '—') },
        ]}
      />
    </div>
  );
}

/** 현황 카드 — 울리는 묶음이 있을 때만 */
export function GroupAlertsCard() {
  const [rows, setRows] = useState(null);
  useEffect(() => { get('/api/group-monitors/alerts').then(setRows, () => setRows(null)); }, []);
  if (!rows || !rows.length) return null;
  return (
    <Card title={`묶음 감시 울림 ${rows.length}개`} actions={<a className="btn" href="#/policies/group">묶음 감시</a>}>
      <AlertTable rows={rows} limit={10} />
    </Card>
  );
}
