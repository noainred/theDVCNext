import React, { useEffect, useState } from 'react';
import { get, post, label } from '../../api.js';
import { ErrorBox } from '../../components/ui.jsx';

const STATUS = ['active', 'maintenance', 'retired'];
const MAX = 1000;
const split = (s) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

/**
 * 장비 일괄 수정 막대 — 고른 장비의 운영 상태·담당자·데이터센터를 바꾸고 태그를 더하거나 뺀다.
 * 비운 칸은 바꾸지 않는다. 강제 정책을 어기게 되는 장비가 하나라도 있으면 서버가 하나도 바꾸지 않는다.
 */
export default function BulkEdit({ corp, ids, dcs, onDone, onClear }) {
  const [f, setF] = useState({ status: '', owner: '', ownerOn: false, datacenterId: '', addTags: '', removeTags: '', upstream: '' });
  const [names, setNames] = useState([]);
  useEffect(() => { get(`/api/corps/${corp.id}/device-names`).then(setNames, () => setNames([])); }, [corp.id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const body = { ids };
  if (f.status) body.status = f.status;
  if (f.ownerOn) body.owner = f.owner;
  if (f.datacenterId) body.datacenterId = Number(f.datacenterId);
  if (f.upstream) body.upstreamId = f.upstream === 'none' ? null : Number(f.upstream);
  if (f.addTags.trim()) body.addTags = split(f.addTags);
  if (f.removeTags.trim()) body.removeTags = split(f.removeTags);
  const changes = Object.keys(body).length > 1;
  const apply = async () => {
    const what = [f.status && `운영 상태 → ${label(f.status)}`, f.ownerOn && `담당자 → ${f.owner || '(비움)'}`, f.datacenterId && `데이터센터 → ${dcs.find((d) => String(d.id) === f.datacenterId)?.code}`,
      f.upstream && `상위 장비 → ${f.upstream === 'none' ? '없음' : names.find((n) => String(n.id) === f.upstream)?.name}`,
      body.addTags && `태그 더하기 ${body.addTags.join(' ')}`, body.removeTags && `태그 빼기 ${body.removeTags.join(' ')}`].filter(Boolean).join('\n');
    if (!window.confirm(`장비 ${ids.length}대를 바꿀까요?\n${what}`)) return;
    setBusy(true); setError(null);
    try {
      const r = await post(`/api/corps/${corp.id}/devices/bulk`, body);
      onDone(`${r.updated}대 바꿈${r.unchanged ? ` · ${r.unchanged}대는 이미 같아 그대로` : ''}${r.policyWarnings ? ` · 감사 정책 경고 ${r.policyWarnings}대` : ''}`);
      setF({ status: '', owner: '', ownerOn: false, datacenterId: '', addTags: '', removeTags: '', upstream: '' });
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <div className="subform bulk">
      <div className="bulk-head">
        <b>선택 {ids.length}대 일괄 수정</b>
        {ids.length > MAX && <span className="bad-text"> — 한 번에 {MAX}대까지입니다. 필터로 줄이세요.</span>}
        <button onClick={onClear}>선택 해제</button>
      </div>
      <ErrorBox error={error} />
      <div className="bulk-row">
        <label>운영 상태
          <select value={f.status} onChange={set('status')}>
            <option value="">그대로</option>
            {STATUS.map((s) => <option key={s} value={s}>{label(s)}</option>)}
          </select>
        </label>
        <label>데이터센터
          <select value={f.datacenterId} onChange={set('datacenterId')}>
            <option value="">그대로</option>
            {dcs.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
          </select>
        </label>
        <label>상위 장비
          <select value={f.upstream} onChange={set('upstream')}>
            <option value="">그대로</option>
            <option value="none">없음(지우기)</option>
            {names.map((n) => <option key={n.id} value={n.id}>{n.name} · {n.dcCode}</option>)}
          </select>
        </label>
        <label><span><input type="checkbox" checked={f.ownerOn} onChange={set('ownerOn')} /> 담당자 바꾸기</span>
          <input value={f.owner} onChange={set('owner')} disabled={!f.ownerOn} placeholder="비우면 담당자 지움" />
        </label>
        <label>태그 더하기<input value={f.addTags} onChange={set('addTags')} placeholder="env:prod team:infra" /></label>
        <label>태그 빼기<input value={f.removeTags} onChange={set('removeTags')} placeholder="env:dev · env:* (키 전부)" /></label>
      </div>
      <div className="actions">
        <button className="primary" onClick={apply} disabled={busy || !changes || ids.length > MAX}>{busy ? '적용 중…' : '적용'}</button>
        <span className="muted small">비운 칸은 바꾸지 않습니다. 강제 정책을 어기게 되는 장비가 있으면 하나도 바꾸지 않습니다.</span>
      </div>
    </div>
  );
}
