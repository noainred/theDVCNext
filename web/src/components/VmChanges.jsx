import React, { useState } from 'react';
import { ErrorBox } from './ui.jsx';
import { useLoad, q, n0 } from '../views/computeShared.js';

// VM 변경 기록 — VM 목록을 받을 때 앞 목록과 비교해 서버(vms/changes.js)가 남긴 것. 시각은 '안 때' 이고 실제로 바뀐 때는 앞 목록 이후 어느 때다.
// 목록 줄(ChangeList)은 VM 화면·서비스 상세·VM 탭 '최근 변경' 이 함께 쓴다.

export const KIND_LABEL = { added: '새로 보임', removed: '빠짐', power: '전원', host: '호스트 이동', cpu: 'vCPU', mem: '메모리', name: '이름', storage: '데이터스토어', network: '네트워크', limit: '자원 제한', many: '많이 바뀜' };
const POW = { on: '켜짐', off: '꺼짐', suspended: '일시 중지' };
const gbOf = (mb) => (mb === null || mb === undefined || mb === '' ? '—' : `${Math.round(Number(mb) / 1024)}GB`);
// 자원 제한 '메모리MB/CPUMHz'(서버 changes.js limitKey, -1 = 없음)
const limitText = (v) => {
  const [m, c] = String(v ?? '').split('/').map(Number);
  const one = (n, f) => (!Number.isFinite(n) ? '—' : n < 0 ? '없음' : f(n));
  return `메모리 ${one(m, (x) => (x >= 1024 ? `${Math.round(x / 102.4) / 10}GB` : `${x}MB`))} · CPU ${one(c, (x) => `${x}MHz`)}`;
};
const list = (a) => (a && a.length ? a.join(', ') : '없음');

/** 한 줄 설명 — 값은 서버가 준 그대로(못 읽은 값은 서버가 바뀐 것으로 치지 않아 오지 않는다). */
export function changeText(c) {
  switch (c.kind) {
    case 'added': return c.after ? `새로 보임 · 호스트 ${c.after}` : '새로 보임';
    case 'removed': return c.before ? `목록에서 빠짐 · 마지막 호스트 ${c.before}` : '목록에서 빠짐';
    case 'power': return `전원 ${POW[c.before] || c.before} → ${POW[c.after] || c.after}`;
    case 'host': return `호스트 ${c.before} → ${c.after}`;
    case 'cpu': return `vCPU ${c.before} → ${c.after}`;
    case 'mem': return `메모리 ${gbOf(c.before)} → ${gbOf(c.after)}`;
    case 'name': return `이름 ${c.before} → ${c.after}`;
    case 'storage': return `데이터스토어 ${list(c.before)} → ${list(c.after)}`;
    case 'network': return `네트워크 ${list(c.before)} → ${list(c.after)}`;
    case 'limit': return `자원 제한 ${limitText(c.before)} → ${limitText(c.after)}`;
    case 'many': return `그 밖 ${c.after}건 — 한 번에 많이 바뀌어 줄마다 남기지 않았습니다`;
    default: return c.kind;
  }
}

const when = (ms) => new Date(ms).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const windowTitle = (c) => (c.since ? `${new Date(c.since).toLocaleString('ko-KR')} ~ ${new Date(c.at).toLocaleString('ko-KR')} 사이에 바뀜(VM 목록을 받은 때 알게 됨)` : `${new Date(c.at).toLocaleString('ko-KR')} 에 알게 됨`);
const linkable = (c) => c.kind !== 'removed' && c.kind !== 'many';

/** rows: 서버 changeOut 모양. showVm = VM 이름 칸(VM 화면에서는 뺀다). corpCode: corpId → 코드(여러 법인일 때) — 없으면 줄의 corpCode(질문 칸 답)를 쓴다. */
export function ChangeList({ rows, showVm = true, corpCode = null }) {
  return (
    <ul className={`chg-list small ${showVm ? '' : 'no-vm'}`}>
      {rows.map((c) => (
        <li key={c.id}>
          <span className="muted" title={windowTitle(c)}>{when(c.at)}</span>
          {showVm && (
            <span className="chg-vm">
              {(corpCode || c.corpCode) && <span className="badge">{corpCode ? corpCode(c.corpId) : c.corpCode}</span>}
              {linkable(c) ? <a href={`#/compute/vm${q({ vc: c.vcenterId, key: c.key })}`}>{c.name}</a> : <span>{c.name}</span>}
            </span>
          )}
          <span className="chg-what"><span className={`chg-tag k-${c.kind}`}>{KIND_LABEL[c.kind] || c.kind}</span>{changeText(c)}</span>
        </li>
      ))}
    </ul>
  );
}

const DAYS = [[1, '1일'], [7, '7일'], [30, '30일'], [90, '90일']];
const ORDER = ['added', 'removed', 'power', 'host', 'cpu', 'mem', 'storage', 'network', 'limit', 'name', 'many'];

/** 컴퓨팅 › VM › 최근 변경 — 기간·종류·이름으로 거른다. 법인 범위는 서버가 정한다(볼 수 있는 법인만). */
export default function VmChangesView({ corpId, corps }) {
  const [days, setDays] = useState(7);
  const [kind, setKind] = useState('');
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [d, err] = useLoad(`/api/vms/changes${q({ corpId, days, kind, q: name })}`);
  const code = !corpId && corps?.length > 1 ? (id) => corps.find((c) => c.id === id)?.code || '?' : null;
  return (
    <section className="card">
      <div className="chg-bar">
        <h3>VM 최근 변경</h3>
        <span className="seg" role="group" aria-label="기간">{DAYS.map(([k, l]) => <button key={k} type="button" className={days === k ? 'on' : ''} aria-pressed={days === k} onClick={() => setDays(k)}>{l}</button>)}</span>
        <form className="chg-search" onSubmit={(e) => { e.preventDefault(); setName(text.trim()); }}>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="VM 이름 조각" aria-label="VM 이름 조각" />
          <button type="submit">찾기</button>
        </form>
      </div>
      <ErrorBox error={err} />
      {d && (
        <>
          <div className="chg-kinds" role="group" aria-label="종류">
            <button type="button" className={`chip-toggle ${kind ? '' : 'on'}`} aria-pressed={!kind} onClick={() => setKind('')}>전체 {n0(d.total)}</button>
            {ORDER.filter((k) => d.counts[k]).map((k) => <button key={k} type="button" className={`chip-toggle ${kind === k ? 'on' : ''}`} aria-pressed={kind === k} onClick={() => setKind(kind === k ? '' : k)}>{KIND_LABEL[k]} {n0(d.counts[k])}</button>)}
          </div>
          {d.rows.length ? <ChangeList rows={d.rows} corpCode={code} /> : <p className="muted small">이 기간에 남은 변경이 없습니다.</p>}
          {d.more && <p className="muted small">최근 {d.rows.length}줄만 보입니다 — 종류나 이름으로 좁혀 보세요.</p>}
          <p className="muted small" style={{ margin: '8px 0 0' }}>엣지가 vCenter 에서 읽은 VM 목록(바뀔 때·1시간마다)을 앞 목록과 비교해 남깁니다. 시각은 안 때이고 실제로 바뀐 때는 앞 목록 이후 어느 때입니다(시각에 마우스를 올리면 범위).
            ‘새로 보임·빠짐’ 은 만들기·지우기 말고도 다른 vCenter 로 옮긴 것일 수 있습니다. 90일 보관.</p>
        </>
      )}
    </section>
  );
}
