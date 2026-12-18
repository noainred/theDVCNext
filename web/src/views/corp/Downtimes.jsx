import React, { useCallback, useEffect, useState } from 'react';
import { get, post, del, fmtTime } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card, Field } from '../../components/ui.jsx';

const STATE = { active: ['진행 중', 'warn'], scheduled: ['예정', ''], ended: ['끝남', ''] };
const DURATIONS = [[30, '30분'], [60, '1시간'], [120, '2시간'], [240, '4시간'], [480, '8시간'], [1440, '1일']];

/** 점검 시간(무음) — 그 시간 동안 범위 장비의 이벤트는 기록만 하고 알림은 보내지 않는다. 정하기·취소는 법인 관리자·운영자. */
export default function Downtimes({ corp }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/downtimes`;
  const load = useCallback(() => get(base).then(setData, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const save = async () => {
    setError(null);
    const body = { durationMinutes: Number(form.duration), reason: form.reason };
    if (form.start) body.startsAt = new Date(form.start).getTime();
    if (form.scope === 'tags') body.tagFilter = form.tagFilter;
    if (form.scope === 'device') body.deviceName = form.deviceName;
    try { await post(base, body); setForm(null); load(); } catch (e) { setError(e); }
  };
  const cancel = async (d) => {
    if (!window.confirm(d.state === 'active' ? '지금 점검 시간을 끝낼까요? 이후 이벤트부터 알림이 다시 나갑니다.' : '예정된 점검 시간을 지울까요?')) return;
    try { await del(`${base}/${d.id}`); load(); } catch (e) { setError(e); }
  };
  if (!data) return <Card title="점검 시간(무음)"><ErrorBox error={error} /></Card>;
  const active = data.items.filter((d) => d.state === 'active').length;
  return (
    <Card
      title={`점검 시간(무음)${active ? ` — 진행 중 ${active}건` : ''}`}
      actions={data.canManage && !form && <button className="primary" onClick={() => setForm({ scope: 'corp', tagFilter: '', deviceName: '', duration: 60, start: '', reason: '' })}>점검 시간 정하기</button>}
    >
      <ErrorBox error={error} />
      <p className="muted">점검 시간에 걸린 장비는 장애·임계 초과를 이벤트로 남기되 알림은 보내지 않습니다. 운영 상태가 ‘점검’ 인 장비도 같습니다.</p>
      {form && (
        <div className="subform">
          <div className="form">
            <Field label="범위">
              <select value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>
                <option value="corp">법인 전체</option>
                <option value="tags">태그 범위</option>
                <option value="device">장비 하나</option>
              </select>
            </Field>
            {form.scope === 'tags' && <Field label="태그 (예: cluster:c1 env:prod)"><input value={form.tagFilter} onChange={(e) => setForm({ ...form, tagFilter: e.target.value })} /></Field>}
            {form.scope === 'device' && <Field label="장비 이름"><input value={form.deviceName} onChange={(e) => setForm({ ...form, deviceName: e.target.value })} /></Field>}
            <Field label="시작(비우면 지금)"><input type="datetime-local" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></Field>
            <Field label="길이">
              <select value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })}>
                {DURATIONS.map(([m, t]) => <option key={m} value={m}>{t}</option>)}
              </select>
            </Field>
            <Field label="사유"><input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="예: 펌웨어 업데이트" /></Field>
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={save} disabled={(form.scope === 'tags' && !form.tagFilter.trim()) || (form.scope === 'device' && !form.deviceName.trim())}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </div>
      )}
      <Table
        rows={data.items}
        limit={20}
        empty="정한 점검 시간이 없습니다."
        columns={[
          { key: 'state', title: '상태', sort: (d) => ({ active: 0, scheduled: 1, ended: 2 }[d.state]), render: (d) => <span className={`badge ${STATE[d.state][1]}`}>{STATE[d.state][0]}</span> },
          { key: 'scope', title: '범위', sort: (d) => d.deviceName || d.tagFilter, render: (d) => (d.scope === 'device' ? <a href={`#/corps/${corp.id}/devices/${d.deviceId}`}>{d.deviceName}</a> : d.scope === 'tags' ? <code>{d.tagFilter}</code> : '법인 전체') },
          { key: 'startsAt', title: '시작', render: (d) => fmtTime(d.startsAt) },
          { key: 'endsAt', title: '끝', render: (d) => fmtTime(d.endsAt) },
          { key: 'reason', title: '사유', render: (d) => d.reason || '—' },
          { key: 'createdBy', title: '정한 사람' },
          ...(data.canManage ? [{ key: 'x', title: '', nosort: true, render: (d) => (d.state === 'ended' ? null : <button onClick={() => cancel(d)}>{d.state === 'active' ? '지금 끝내기' : '지우기'}</button>) }] : []),
        ]}
      />
    </Card>
  );
}
