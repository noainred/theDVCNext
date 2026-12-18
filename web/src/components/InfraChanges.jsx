import React, { useMemo, useState } from 'react';
import { ErrorBox } from './ui.jsx';
import { useLoad, q, n0 } from '../views/computeShared.js';

// 컴퓨팅 › 물리 서버 › 구성 변경 — vCenter·ESXi·물리 서버에서 엣지가 관측한 구성 변경 묶음(서버 compute/configChanges.js).
// 하루 막대(KST)로 언제 몰렸는지 보고, 막대·종류로 좁힌다. 같은 값으로 이어진 변경(롤링 업그레이드·NTP 일괄 변경)은 한 줄.

const DAYS = [[1, '1일'], [7, '7일'], [30, '30일'], [90, '90일']];
const CAT_ORDER = ['version', 'firmware', 'security', 'boot', 'link', 'hardware', 'cert', 'other'];
const SHOW_NAMES = 3;
const KST_FMT = { timeZone: 'Asia/Seoul' };
const hm = (ms) => new Date(ms).toLocaleTimeString('ko-KR', { ...KST_FMT, hour: '2-digit', minute: '2-digit', hour12: false });
const kstDay = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
const dayLabel = (day) => new Date(`${day}T00:00:00+09:00`).toLocaleDateString('ko-KR', { ...KST_FMT, month: 'long', day: 'numeric', weekday: 'short' });
const shortDay = (day) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
const full = (ms) => new Date(ms).toLocaleString('ko-KR', KST_FMT);
const bootText = (v) => (v ? new Date(v.replace(/Z$/, ':00Z')).toLocaleString('ko-KR', { ...KST_FMT, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
const devHref = (x) => (x.type === 'vcenter' ? `#/compute/virtual${q({ vc: x.id })}` : `#/compute/server${q({ id: x.id })}`);

/** 묶음 한 줄 글 — 되풀이 재부팅은 '재부팅 N번', 부팅 시각은 '재부팅 N대', 나머지는 '항목 앞 → 뒤'(못 읽은 값은 —). 항목 이름은 서버(label). */
export function changeGroupText(g) {
  if (g.repeat) return `재부팅 ${g.repeat}번 되풀이`;
  if (g.field === 'bootTime') return `재부팅 ${g.hosts}대`;
  return `${g.label} ${g.old ?? '—'} → ${g.new ?? '—'}`;
}

function DayBars({ byDay, cats, day, onDay }) {
  const max = Math.max(1, ...byDay.map((x) => x.n));
  const every = byDay.length <= 10 ? 1 : byDay.length <= 31 ? 7 : 14;
  return (
    <div className="ic-days" role="group" aria-label="하루 변경 수(KST)">
      {byDay.map((x, i) => {
        const parts = CAT_ORDER.filter((k) => x.byCat[k]).map((k) => `${cats[k]} ${x.byCat[k]}`).join(' · ');
        const on = day === x.day;
        return (
          <button key={x.day} type="button" className={`ic-day ${on ? 'on' : ''} ${x.n ? '' : 'zero'}`} aria-pressed={on} disabled={!x.n}
            title={`${dayLabel(x.day)} · ${x.n}건${parts ? ` (${parts})` : ''}${x.n ? ' — 누르면 그날만' : ''}`} onClick={() => onDay(on ? null : x.day)}>
            <span className="ic-bar" style={{ height: x.n ? `${Math.max(4, Math.round((x.n / max) * 40))}px` : '2px' }} />
            <span className="ic-lab">{i % every === 0 || i === byDay.length - 1 || on ? shortDay(x.day) : ''}</span>
          </button>
        );
      })}
    </div>
  );
}

function GroupRow({ g, cats, showCorp }) {
  const [open, setOpen] = useState(false);
  const names = open ? g.devices : g.devices.slice(0, SHOW_NAMES);
  const rest = g.hosts - names.length;
  const time = g.at === g.last ? hm(g.last) : kstDay(g.at) === kstDay(g.last) ? `${hm(g.at)}~${hm(g.last)}` : `${shortDay(kstDay(g.at))} ${hm(g.at)}~${hm(g.last)}`;
  const title = g.repeat ? `같은 호스트가 기간 안에 ${g.repeat}번 다시 부팅 — 계획한 것이 아니면 PSOD·전원·하드웨어를 확인하세요.\n부팅 시각(최근 것부터): ${g.times.map(bootText).join(', ')}`
    : g.field === 'bootTime' ? g.devices.map((x) => `${x.name}: 부팅 ${bootText(x.new)}`).join('\n') : `${full(g.at)}${g.at === g.last ? '' : ` ~ ${full(g.last)}`} 사이에 바뀐 값을 받음`;
  return (
    <li>
      <span className="muted" title={title}>{time}</span>
      <span className={`chg-what ${g.repeat ? 'ic-repeat' : ''}`} title={g.repeat ? title : undefined}><span className={`chg-tag ic-c-${g.cat}`}>{cats[g.cat] || g.cat}</span>{changeGroupText(g)}</span>
      <span className="chg-vm ic-who">
        {showCorp && <span className="badge">{g.corpCode}</span>}
        <span className="ic-names">{names.map((x, i) => <React.Fragment key={x.id}>{i > 0 && ', '}<a href={devHref(x)} title={x.dc ? `${x.dc}${g.field === 'bootTime' ? ` · 부팅 ${bootText(x.new)}` : ''}` : undefined}>{x.name}</a></React.Fragment>)}
          {rest > 0 && <> <button type="button" className="linkish" onClick={() => setOpen(true)}>외 {rest}대</button></>}
          {open && g.hosts > g.devices.length && <span className="muted"> (앞 {g.devices.length}대만)</span>}</span>
      </span>
    </li>
  );
}

export default function InfraChanges({ corpId }) {
  const [days, setDays] = useState(7);
  const [cat, setCat] = useState('');
  const [day, setDay] = useState(null);
  const [d, err] = useLoad(`/api/compute/changes${q({ corpId, days, cat })}`);
  const shown = useMemo(() => (d ? (day ? d.groups.filter((g) => kstDay(g.last) === day) : d.groups) : []), [d, day]);
  const byDay = useMemo(() => {
    const m = new Map();
    for (const g of shown) { const k = kstDay(g.last); if (!m.has(k)) m.set(k, []); m.get(k).push(g); }
    return [...m.entries()];
  }, [shown]);
  const pickDays = (k) => { setDays(k); setDay(null); };
  return (
    <section className="card">
      <div className="chg-bar">
        <h3>구성 변경 <span className="muted small">vCenter · ESXi · 물리 서버</span></h3>
        <span className="seg" role="group" aria-label="기간">{DAYS.map(([k, l]) => <button key={k} type="button" className={days === k ? 'on' : ''} aria-pressed={days === k} onClick={() => pickDays(k)}>{l}</button>)}</span>
      </div>
      <ErrorBox error={err} />
      {!d && !err && <div className="muted">불러오는 중…</div>}
      {d && (
        <>
          <DayBars byDay={d.byDay} cats={d.cats} day={day} onDay={setDay} />
          <div className="chg-kinds" role="group" aria-label="종류">
            <button type="button" className={`chip-toggle ${cat ? '' : 'on'}`} aria-pressed={!cat} onClick={() => setCat('')}>전체 {n0(d.counts.total)}</button>
            {CAT_ORDER.filter((k) => d.counts.byCat[k]).map((k) => <button key={k} type="button" className={`chip-toggle ${cat === k ? 'on' : ''}`} aria-pressed={cat === k} onClick={() => setCat(cat === k ? '' : k)}>{d.cats[k]} {n0(d.counts.byCat[k])}</button>)}
            {day && <button type="button" className="chip-toggle on" aria-pressed="true" onClick={() => setDay(null)} title="그날 거르기 풀기">{dayLabel(day)} ✕</button>}
          </div>
          {byDay.length ? byDay.map(([k, gs]) => (
            <div key={k} className="ic-dayblock">
              <div className="ic-dayh">{dayLabel(k)} <span className="muted small">{gs.length}줄</span></div>
              <ul className="chg-list small ic-list">{gs.map((g) => <GroupRow key={g.id} g={g} cats={d.cats} showCorp={!corpId} />)}</ul>
            </div>
          )) : <p className="muted small">{day ? '그날 이 종류의 변경이 없습니다.' : '이 기간에 남은 구성 변경이 없습니다.'}</p>}
          {(d.more || d.truncated) && <p className="muted small">최근 것만 보입니다 — 기간을 줄이거나 종류로 좁혀 보세요.</p>}
          <p className="muted small" style={{ margin: '8px 0 0' }}>엣지가 읽은 구성(버전·펌웨어·보안 설정·부팅 시각·링크)을 앞 값과 비교해 남긴 것입니다. 시각은 바뀐 값을 받은 때이고 실제 변경은 그 앞 수집 이후 어느 때입니다.
            같은 항목이 같은 값으로 {d.groupGapMin >= 60 ? `${d.groupGapMin / 60}시간` : `${d.groupGapMin}분`} 안에 이어 바뀌면 한 줄로, 같은 호스트가 기간 안에 {d.repeatBoots}번 이상 재부팅했으면 한 줄로 묶습니다. 포탈에서 사람이 바꾼 것은 장비 타임라인, VM 변경은 VM › 최근 변경에 있습니다.</p>
        </>
      )}
    </section>
  );
}
