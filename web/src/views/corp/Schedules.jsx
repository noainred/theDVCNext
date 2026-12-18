import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card, Field } from '../../components/ui.jsx';

const DAYS = [[1, '월'], [2, '화'], [3, '수'], [4, '목'], [5, '금'], [6, '토'], [7, '일']];
const LENGTHS = [[30, '30분'], [60, '1시간'], [120, '2시간'], [180, '3시간'], [240, '4시간'], [480, '8시간'], [720, '12시간'], [1440, '24시간']];
const TZ_HINT = ['Asia/Seoul', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/Warsaw', 'Europe/Berlin', 'Europe/London', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'America/Sao_Paulo'];
const EMPTY = { scope: 'corp', tagFilter: '', deviceName: '', downstream: true, weekdays: [], startTime: '02:00', durationMinutes: 120, timezone: 'Asia/Seoul', reason: '' };

/** 반복 점검 시간 — 매주 정해진 요일·시각(법인 현지 시간대)마다 범위 장비를 무음으로. 정하기·끄기·지우기는 법인 관리자·운영자. */
export default function Schedules({ corp }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/downtime-schedules`;
  const load = useCallback(() => get(base).then(setData, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const toggleDay = (d) => setForm({ ...form, weekdays: form.weekdays.includes(d) ? form.weekdays.filter((x) => x !== d) : [...form.weekdays, d] });
  const save = async () => {
    setError(null);
    const body = { weekdays: form.weekdays, startTime: form.startTime, durationMinutes: Number(form.durationMinutes), timezone: form.timezone.trim(), reason: form.reason };
    if (form.scope === 'tags') body.tagFilter = form.tagFilter;
    if (form.scope === 'device') { body.deviceName = form.deviceName; if (form.downstream) body.includeDownstream = true; }
    try { await post(base, body); setForm(null); load(); } catch (e) { setError(e); }
  };
  const toggle = async (s) => { try { await patch(`${base}/${s.id}`, { enabled: !s.enabled }); load(); } catch (e) { setError(e); } };
  const remove = async (s) => {
    if (!window.confirm(`반복 점검 시간 ‘${s.text}’ 을(를) 지울까요?`)) return;
    try { await del(`${base}/${s.id}`); load(); } catch (e) { setError(e); }
  };
  if (!data) return <Card title="반복 점검 시간"><ErrorBox error={error} /></Card>;
  const active = data.items.filter((s) => s.active).length;
  return (
    <Card
      title={`반복 점검 시간${active ? ` — 지금 진행 중 ${active}건` : ''}`}
      actions={data.canManage && !form && <button className="primary" onClick={() => setForm({ ...EMPTY })}>반복 일정 추가</button>}
    >
      <ErrorBox error={error} />
      <p className="muted">매주 정해진 작업 창(백업·패치·배치)을 법인 현지 시간대로 정해 두면, 그 시간 동안 범위 장비의 이벤트는 기록만 하고 알림은 보내지 않습니다.</p>
      {form && (
        <div className="subform">
          <div className="form">
            <Field label="범위">
              <select value={form.scope} onChange={set('scope')}>
                <option value="corp">법인 전체</option>
                <option value="tags">태그 범위</option>
                <option value="device">장비 하나</option>
              </select>
            </Field>
            {form.scope === 'tags' && <Field label="태그 (예: role:backup env:prod)"><input value={form.tagFilter} onChange={set('tagFilter')} /></Field>}
            {form.scope === 'device' && <Field label="장비 이름"><input value={form.deviceName} onChange={set('deviceName')} /></Field>}
            {form.scope === 'device' && (
              <Field group label="하위 장비">
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, minHeight: 34 }} title="상위 장비로 이 장비를 둔 장비(사슬 전체)도 무음"><input type="checkbox" checked={form.downstream} onChange={(e) => setForm({ ...form, downstream: e.target.checked })} />하위 장비도 함께 무음</label>
              </Field>
            )}
            <Field label="시작 시각(현지)"><input type="time" value={form.startTime} onChange={set('startTime')} /></Field>
            <Field label="길이">
              <select value={form.durationMinutes} onChange={set('durationMinutes')}>
                {LENGTHS.map(([m, t]) => <option key={m} value={m}>{t}</option>)}
              </select>
            </Field>
            <Field label="시간대(IANA)">
              <input list="tz-list" value={form.timezone} onChange={set('timezone')} />
              <datalist id="tz-list">{TZ_HINT.map((z) => <option key={z} value={z} />)}</datalist>
            </Field>
            <Field label="사유"><input value={form.reason} onChange={set('reason')} placeholder="예: 주간 백업" /></Field>
          </div>
          <Field group label="요일">
            <div className="checks">{DAYS.map(([d, t]) => <label key={d}><input type="checkbox" checked={form.weekdays.includes(d)} onChange={() => toggleDay(d)} />{t}</label>)}</div>
          </Field>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={save} disabled={!form.weekdays.length || !form.startTime || (form.scope === 'tags' && !form.tagFilter.trim()) || (form.scope === 'device' && !form.deviceName.trim())}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </div>
      )}
      <Table
        rows={data.items}
        empty="반복 점검 시간이 없습니다."
        columns={[
          { key: 'state', title: '상태', sort: (s) => (s.active ? 0 : s.enabled ? 1 : 2), render: (s) => (s.active ? <span className="badge warn">진행 중</span> : s.enabled ? <span className="badge">대기</span> : <span className="badge">꺼짐</span>) },
          { key: 'text', title: '일정' },
          { key: 'scope', title: '범위', sort: (s) => s.deviceName || s.tagFilter, render: (s) => (s.scope === 'device' ? <><a href={`#/corps/${corp.id}/devices/${s.deviceId}`}>{s.deviceName}</a>{s.includeDownstream && <span className="muted small"> + 하위 장비</span>}</> : s.scope === 'tags' ? <code>{s.tagFilter}</code> : '법인 전체') },
          { key: 'reason', title: '사유', render: (s) => s.reason || '—' },
          { key: 'createdBy', title: '정한 사람' },
          ...(data.canManage ? [{ key: 'x', title: '', nosort: true, render: (s) => (
            <div className="actions" style={{ flexWrap: 'wrap' }}>
              <button onClick={() => toggle(s)}>{s.enabled ? '끄기' : '켜기'}</button>
              <button className="danger" onClick={() => remove(s)}>지우기</button>
            </div>
          ) }] : []),
        ]}
      />
    </Card>
  );
}
