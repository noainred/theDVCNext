import React, { useCallback, useEffect, useState } from 'react';
import { get, put, post, del, fmtTime } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card, Field } from '../../components/ui.jsx';

const TZ_HINT = ['Asia/Seoul', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/Warsaw', 'Europe/Berlin', 'Europe/London', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'America/Sao_Paulo'];
const SHIFTS = [[1, '매일'], [7, '매주'], [14, '2주마다']];
const pad = (n) => String(n).padStart(2, '0');
const localInput = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const todayStr = () => localInput(Date.now()).slice(0, 10);

/** 당번 — 지금 당번 · 다가오는 순번 · 대신 서기. 순번은 법인 관리자, 대신 서기는 관리자·운영자가 정한다. 새 사건은 지금 당번에게 자동 지정할 수 있다. */
export default function OnCall({ corp, onChange }) {
  const [data, setData] = useState(null);
  const [rot, setRot] = useState(null);
  const [ov, setOv] = useState(null);
  const [error, setError] = useState(null);
  const base = `/api/corps/${corp.id}/oncall`;
  const load = useCallback(() => get(base).then(setData, setError), [base]);
  useEffect(() => { load(); }, [load]);
  const done = (r) => { setData(r); setRot(null); setOv(null); setError(null); onChange?.(); };

  const editRotation = () => {
    const x = data.rotation;
    setRot(x ? { members: x.members.filter((m) => m.valid).map((m) => m.id), shiftDays: x.shiftDays, handoffTime: x.handoffTime, timezone: x.timezone, anchorDate: x.anchorDate, autoAssign: x.autoAssign }
      : { members: [], shiftDays: 7, handoffTime: '09:00', timezone: 'Asia/Seoul', anchorDate: todayStr(), autoAssign: true });
  };
  const saveRot = async () => { try { done(await put(`${base}/rotation`, { ...rot, shiftDays: Number(rot.shiftDays) })); } catch (e) { setError(e); } };
  const clearRot = async () => {
    if (!window.confirm('당번 순번을 지울까요? 대신 서기는 남습니다.')) return;
    try { done(await put(`${base}/rotation`, { members: [] })); } catch (e) { setError(e); }
  };
  const move = (i, d) => { const m = [...rot.members]; [m[i], m[i + d]] = [m[i + d], m[i]]; setRot({ ...rot, members: m }); };
  const saveOv = async () => {
    try { done(await post(`${base}/overrides`, { userId: Number(ov.userId), startsAt: new Date(ov.start).getTime(), endsAt: new Date(ov.end).getTime(), reason: ov.reason })); } catch (e) { setError(e); }
  };
  const removeOv = async (o) => {
    if (!window.confirm(`${o.username || '사용자'} 의 대신 서기를 지울까요?`)) return;
    try { done(await del(`${base}/overrides/${o.id}`)); } catch (e) { setError(e); }
  };

  if (!data) return <Card title="당번"><ErrorBox error={error} /></Card>;
  const nameOf = (id) => data.candidates.find((u) => u.id === id)?.username || `#${id}`;
  const cur = data.current;
  return (
    <Card
      title="당번"
      actions={!rot && !ov && (
        <>
          {data.canOverride && <button onClick={() => setOv({ userId: data.candidates[0]?.id || '', start: localInput(Date.now()), end: localInput(Date.now() + 86400000), reason: '' })}>대신 서기</button>}
          {data.canEditRotation && <button className="primary" onClick={editRotation}>{data.rotation ? '순번 수정' : '순번 만들기'}</button>}
        </>
      )}
    >
      <ErrorBox error={error} />
      <p>
        {cur ? (
          <>
            지금 당번 <b>{cur.username || '—'}</b>
            <span className="muted"> · {cur.source === 'override' ? `대신 서기${cur.reason ? `(${cur.reason})` : ''}` : '순번'} · {fmtTime(cur.until)} 까지{cur.source === 'rotation' ? '(근사)' : ''}</span>
            {!cur.valid && <span className="badge warn" style={{ marginLeft: 6 }}>관리자·운영자가 아님 — 자동 지정 안 함</span>}
          </>
        ) : <span className="muted">당번이 정해져 있지 않습니다.</span>}
        {data.rotation && <span className="muted"> · 새 사건 자동 지정 {data.rotation.autoAssign ? '켜짐' : '꺼짐'}</span>}
      </p>

      {rot && (
        <div className="subform">
          <Field group label="순번(위에서부터 차례로)">
            <ol className="oc-members">
              {rot.members.map((id, i) => (
                <li key={id}>
                  <span>{nameOf(id)}</span>
                  <span className="actions">
                    <button disabled={i === 0} onClick={() => move(i, -1)} aria-label="위로">↑</button>
                    <button disabled={i === rot.members.length - 1} onClick={() => move(i, 1)} aria-label="아래로">↓</button>
                    <button onClick={() => setRot({ ...rot, members: rot.members.filter((x) => x !== id) })}>빼기</button>
                  </span>
                </li>
              ))}
            </ol>
            <select className="oc-add" value="" onChange={(e) => e.target.value && setRot({ ...rot, members: [...rot.members, Number(e.target.value)] })}>
              <option value="">+ 사람 추가</option>
              {data.candidates.filter((u) => !rot.members.includes(u.id)).map((u) => <option key={u.id} value={u.id}>{u.username}{u.displayName ? ` (${u.displayName})` : ''}</option>)}
            </select>
          </Field>
          <div className="form">
            <Field label="교대 주기">
              <select value={rot.shiftDays} onChange={(e) => setRot({ ...rot, shiftDays: Number(e.target.value) })}>
                {SHIFTS.map(([n, t]) => <option key={n} value={n}>{t}</option>)}
                {!SHIFTS.some(([n]) => n === rot.shiftDays) && <option value={rot.shiftDays}>{rot.shiftDays}일마다</option>}
              </select>
            </Field>
            <Field label="교대 시각(현지)"><input type="time" value={rot.handoffTime} onChange={(e) => setRot({ ...rot, handoffTime: e.target.value })} /></Field>
            <Field label="시간대(IANA)">
              <input list="oc-tz" value={rot.timezone} onChange={(e) => setRot({ ...rot, timezone: e.target.value })} />
              <datalist id="oc-tz">{TZ_HINT.map((z) => <option key={z} value={z} />)}</datalist>
            </Field>
            <Field label="첫 사람 시작 날짜"><input type="date" value={rot.anchorDate} onChange={(e) => setRot({ ...rot, anchorDate: e.target.value })} /></Field>
          </div>
          <label className="checks" style={{ marginTop: 8 }}><input type="checkbox" checked={rot.autoAssign} onChange={(e) => setRot({ ...rot, autoAssign: e.target.checked })} /> 새 사건을 지금 당번에게 자동 지정</label>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={saveRot} disabled={!rot.members.length || !rot.handoffTime || !rot.anchorDate}>저장</button>
            <button onClick={() => setRot(null)}>취소</button>
            {data.rotation && <button className="danger" onClick={clearRot}>순번 지우기</button>}
          </div>
        </div>
      )}

      {ov && (
        <div className="subform">
          <div className="form">
            <Field label="대신 설 사람">
              <select value={ov.userId} onChange={(e) => setOv({ ...ov, userId: e.target.value })}>
                {data.candidates.map((u) => <option key={u.id} value={u.id}>{u.username}</option>)}
              </select>
            </Field>
            <Field label="시작"><input type="datetime-local" value={ov.start} onChange={(e) => setOv({ ...ov, start: e.target.value })} /></Field>
            <Field label="끝"><input type="datetime-local" value={ov.end} onChange={(e) => setOv({ ...ov, end: e.target.value })} /></Field>
            <Field label="사유"><input value={ov.reason} onChange={(e) => setOv({ ...ov, reason: e.target.value })} placeholder="예: 휴가 교대" /></Field>
          </div>
          <p className="muted">시작·끝은 이 브라우저의 시간대로 읽습니다. 한 번에 31일까지.</p>
          <div className="actions">
            <button className="primary" onClick={saveOv} disabled={!ov.userId || !ov.start || !ov.end}>저장</button>
            <button onClick={() => setOv(null)}>취소</button>
          </div>
        </div>
      )}

      <div className="grid2">
        <div>
          <h4 className="subh">다가오는 순번{data.rotation ? ` · ${data.rotation.timezone} ${data.rotation.handoffTime} 교대` : ''}</h4>
          <Table
            rows={data.upcoming}
            rowKey={(r) => r.startDate}
            empty="순번이 없습니다."
            columns={[
              { key: 'startDate', title: '기간', render: (r) => <>{r.startDate} ~ {r.endDate}{r.current && <span className="badge good" style={{ marginLeft: 6 }}>지금</span>}</> },
              { key: 'username', title: '당번', render: (r) => <>{r.username || '—'}{!r.valid && <span className="badge warn" style={{ marginLeft: 6 }}>후보 아님</span>}</> },
            ]}
          />
        </div>
        <div>
          <h4 className="subh">대신 서기</h4>
          <Table
            rows={data.overrides}
            empty="예정된 대신 서기가 없습니다."
            columns={[
              { key: 'username', title: '사람', render: (o) => <>{o.username || '—'}{o.active && <span className="badge good" style={{ marginLeft: 6 }}>진행 중</span>}</> },
              { key: 'startsAt', title: '기간', render: (o) => `${fmtTime(o.startsAt)} ~ ${fmtTime(o.endsAt)}` },
              { key: 'reason', title: '사유', render: (o) => o.reason || '—' },
              ...(data.canOverride ? [{ key: 'x', title: '', nosort: true, render: (o) => <button onClick={() => removeOv(o)}>지우기</button> }] : []),
            ]}
          />
        </div>
      </div>
    </Card>
  );
}
