import React, { useEffect, useMemo, useRef, useState } from 'react';
import { post, patch, del, label } from '../api.js';
import { ErrorBox, Field } from '../components/ui.jsx';
import { n0, pctText, useLoad, q, STATE_LABEL } from './computeShared.js';
import { SloBadge, Budget, pctText as sloPct, burnText } from './SloPage.jsx';
import TrendChart from '../components/TrendChart.jsx';
import Table from '../components/Table.jsx';
import { niceMax } from '../components/MultiChart.jsx';
import { ChangeList, KIND_LABEL } from '../components/VmChanges.jsx';
import { RightsizeTable, usagePoints } from '../components/Rightsize.jsx';

// 컴퓨팅 › 서비스 — 여러 종류의 서버(VM · 물리 서버 · 스토리지 …)를 업무 단위로 한 화면에.
// 목록: 서비스 카드(구성원 칸 — VM 은 원, 물리 장비는 네모) · 서비스 미지정 VM 묶음('서비스로 만들기').
// 상세: 살펴볼 것 → 구성원(역할별) · 실행 위치(호스트) · 저장소(데이터스토어). 호스트·데이터스토어를 누르면 그 위 구성원만 밝게.
// 판정(쏠림·장애·저장소)은 서버(service/services.js)가 낸 것을 그대로 보인다.

const STATUS_LABEL = { bad: '문제', warn: '주의', ok: '정상' };
const TIER_OPTIONS = [[1, '핵심'], [2, '중요'], [3, '일반']];
const lines = (text) => text.split('\n').map((x) => x.trim()).filter(Boolean);

export default function ServicesTab({ corpId, svcId, view, onOpen, onView, onBack, onChanged }) {
  // 만들기·지우기 뒤에는 위쪽 탭 숫자(요약)도 다시 읽는다.
  return svcId ? <ServiceDetail key={svcId} id={svcId} view={view} onView={onView} onBack={() => { onChanged(); onBack(); }} />
    : <ServiceGrid corpId={corpId} onOpen={(id, created) => { if (created) onChanged(); onOpen(id); }} />;
}

/* ───────────── 목록 ───────────── */

function Squares({ list, more }) {
  return (
    <span className="svc-sq" aria-hidden="true">
      {list.map((x, i) => <i key={i} className={`m-${x.s} t-${x.t}`} />)}
      {more > 0 && <small>+{more}</small>}
    </span>
  );
}

const HIST_TEXT = { ok: '정상', warn: '주의', bad: '문제', none: '기록 없음', maint: '점검' };
/** 지난 24시간 상태 띠(칸 = 30분, 칸 안 가장 나쁜 상태). 점검 시간이 든 칸은 빗금. 기록이 하나도 없으면 그리지 않는다(새 서비스 — 5분 안에 생김). */
function Strip({ cells, maint }) {
  if (!cells.some(Boolean)) return null;
  const bad = cells.filter((c) => c === 'bad').length;
  const warn = cells.filter((c) => c === 'warn').length;
  const mt = maint ? maint.filter(Boolean).length : 0;
  const text = `문제 ${bad}칸 · 주의 ${warn}칸${mt ? ` · 점검 ${mt}칸` : ''}`;
  return (
    <span className="svc-strip" role="img" aria-label={`지난 24시간 — ${text}`} title={`지난 24시간(칸 = 30분, 그 30분 중 가장 나쁜 상태${mt ? ', 빗금 = 점검 시간' : ''}) — ${text}`}>
      {cells.map((c, i) => <i key={i} className={`h-${c || 'none'}${maint?.[i] ? ' mt' : ''}`} />)}
    </span>
  );
}

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
/** 점검 끝 시각 — 오늘이면 시:분, 아니면 월/일 시:분 */
const untilText = (ms) => new Date(ms).toLocaleString('ko-KR', sameDay(ms, Date.now()) ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const maintTitle = (m) => `점검 중 — ${untilText(m.until)}까지${m.scope === 'corp' ? ' · 법인 전체 점검' : ''}${m.reason ? ` · ${m.reason}` : ''}\n서비스 알림을 열지 않고, 가용성 목표 계산에서 이 시간을 뺍니다.`;

const SLO_TONE = { breached: 'bad', at_risk: 'warn', ok: 'ok', no_data: 'none' };
const budgetShort = (b) => (b == null ? '' : b < 0 ? ' · 예산 초과' : ` · 예산 ${Math.round(b * 100)}%`);
/** 카드 한 줄 — 가용성 / 목표 · 남은 예산. 기록이 없으면 '기록 모으는 중'. */
function SloLine({ slo }) {
  const text = slo.status === 'no_data' ? `SLO ${slo.target}% · 기록 모으는 중` : `SLO ${sloPct(slo.availability)} / ${slo.target}%${budgetShort(slo.budgetRemaining)}`;
  return <span className={`svc-slo t-${SLO_TONE[slo.status]}`} title={`최근 ${slo.days}일 가용성(정상·주의 = 가용) — 목표 ${slo.target}%`}><i aria-hidden="true" />{text}</span>;
}

/** 지금 사용률(켜진 VM 마지막 표본, 크기 가중) 막대 둘 — 표본이 없으면 그리지 않는다. 90% 이상 주황. */
function UseBars({ r, on }) {
  if (r.cpuUsePct == null && r.memUsePct == null) return null;
  const bar = (label, v) => (
    <span className="svc-use-row">
      <span className="muted">{label}</span>
      <span className="svc-use-track" aria-hidden="true"><i className={v >= 90 ? 'hot' : ''} style={{ width: `${Math.min(100, Math.max(0, v ?? 0))}%` }} /></span>
      <b className={v >= 90 ? 'warn-text-inline' : ''}>{v == null ? '—' : `${v}%`}</b>
    </span>
  );
  return (
    <span className="svc-use small" title={`지금 사용률 — 켜진 VM ${on}대 중 표본 있는 ${r.usageSampled}대의 마지막 표본을 vCPU·설정 메모리로 가중한 평균`}>
      {bar('CPU', r.cpuUsePct)}{bar('메모리', r.memUsePct)}
      {r.usageSampled < on && <span className="muted svc-use-n">표본 {r.usageSampled}/{on}대</span>}
    </span>
  );
}

function ServiceCard({ s, showCorp, onOpen }) {
  const others = s.insightCount - (s.topInsight && s.topInsight.level !== 'info' ? 1 : 0);
  return (
    <button type="button" className={`svc-card s-${s.status}`} onClick={() => onOpen(s.id)} aria-label={`${s.name} — ${STATUS_LABEL[s.status]}`}>
      <span className="svc-top">
        <span className={`svc-dot s-${s.status}`} aria-hidden="true" />
        <b>{s.name}</b>
        {showCorp && <span className="badge">{s.corpCode}</span>}
        <span className={`svc-tier t${s.tier}`}>{s.tierText}</span>
        {s.maint && <span className="svc-maint-chip" title={maintTitle(s.maint)}>점검 중</span>}
      </span>
      <Squares list={s.squares} more={s.moreSquares} />
      {s.strip && <Strip cells={s.strip} maint={s.maintStrip} />}
      {s.slo && <SloLine slo={s.slo} />}
      <span className="small muted">VM {n0(s.counts.vms)}{s.counts.devices > 0 && ` · 장비 ${s.counts.devices}`} · 호스트 {n0(s.counts.hosts)}{s.where.length > 0 && ` · ${s.where.join(' · ')}`}</span>
      <span className="small muted">켜진 VM vCPU {n0(s.resources.vcpuOn)} · 메모리 {n0(s.resources.memGbOn)}GB</span>
      <UseBars r={s.resources} on={s.counts.vmsOn} />
      {s.topInsight
        ? <span className={`svc-note l-${s.topInsight.level}`}>{s.topInsight.text}{others > 0 && <b> 외 {others}건</b>}</span>
        : <span className="svc-note l-ok">살펴볼 것 없음</span>}
    </button>
  );
}

// 계층 보기(#182) — 서비스 한 줄 × 계층 칸. 어느 서비스의 어느 층(VM·호스트·저장소·물리 장비·상위 서비스)이 나쁜지 한눈에. 칸 판정은 서버 services.js layerOf.
const LAYERS = [['vm', 'VM', '구성원 VM — 경보 빨강·관리 연결 이상 = 문제, 노랑·점검 항목 = 주의, 꺼짐 회색'], ['host', '호스트', 'VM 이 놓인 ESXi 호스트 — 장애·하드웨어 위험 = 문제, 보고 끊김·하드웨어 경고·유지보수 = 주의'],
  ['place', '배치', '같은 역할 켜진 VM 이 한 호스트에 몰림(쏠림) = 문제'], ['ds', '데이터스토어', 'VM 이 쓰는 데이터스토어 — 접근 불가 = 문제, 85% 이상 = 주의'],
  ['server', '물리 서버', '태그 service:키 로 묶인 서버·ESXi'], ['storage', '스토리지', '태그로 묶인 스토리지·SAN 스위치'], ['network', '네트워크', '태그로 묶인 네트워크 장비'],
  ['other', '기타 장비', '태그로 묶인 그 밖의 장비'], ['deps', '상위 서비스', '이 서비스가 쓰는 서비스 — 상위가 문제면 주의, 주의면 참고']];
function LayerCell({ c, what }) {
  if (!c) return <span className="muted small">—</span>;
  return <span className={`hx-cell t-${c.tone}`} title={c.names?.length ? `${what}: ${c.names.join(', ')}${c.bad + c.warn > c.names.length ? ' 외' : ''}` : what}>{c.text}</span>;
}
function ServiceLayers({ services, showCorp, onOpen }) {
  const cols = LAYERS.filter(([k]) => services.some((x) => x.layers?.[k]));
  const rank = { bad: 0, warn: 1, info: 2, ok: 3, off: 4 };
  return (
    <div className="card">
      <Table rows={services} rowKey={(x) => x.id} columns={[
        { key: 'name', title: '서비스', sort: (x) => x.name, render: (x) => (
          <div className="hx-host"><button type="button" className="link-btn" onClick={() => onOpen(x.id)}><b>{x.name}</b></button>
            <div className="muted small" title={x.topInsight?.text || ''}>{showCorp ? `${x.corpCode} · ` : ''}{x.tierText}{x.insightCount > 0 ? ` · 살펴볼 것 ${x.insightCount}` : ''}</div>
            <div className="hx-sum">{cols.filter(([k]) => x.layers?.[k] && (x.layers[k].tone === 'bad' || x.layers[k].tone === 'warn')).map(([k, l, what]) => <LayerCell key={k} c={{ ...x.layers[k], text: x.layers[k].text.startsWith(l.split(' ')[0]) ? x.layers[k].text : `${l} ${x.layers[k].text}` }} what={what} />)}</div></div>
        ) },
        { key: 'status', title: '상태', sort: (x) => rank[x.status], render: (x) => <span className={`hx-cell t-${x.status}`}>{STATUS_LABEL[x.status]}</span> },
        ...cols.map(([k, l, what]) => ({ key: k, title: <span title={what}>{l}</span>, sort: (x) => (x.layers?.[k] ? rank[x.layers[k].tone] : null), render: (x) => <LayerCell c={x.layers?.[k]} what={what} /> })),
      ]} />
      <p className="muted small" style={{ margin: '6px 0 0' }}>칸 = 그 층 구성원의 가장 나쁜 색(문제·주의 수 / 전체). — 는 그 층 구성원이 없거나(태그 없음) 값을 받지 못한 것입니다. 머리글에 마우스를 올리면 판정 기준, 칸에 올리면 걸린 이름.</p>
    </div>
  );
}

function ServiceGrid({ corpId, onOpen }) {
  const [d, err] = useLoad(`/api/services${q({ corpId })}`);
  const [draft, setDraft] = useState(null);
  const [view, setView] = useState('cards');
  if (err) return <ErrorBox error={err} />;
  if (!d) return <div className="muted">불러오는 중…</div>;
  const writable = d.writableCorps;
  const canWrite = (cid) => writable.some((c) => c.id === cid);
  const u = d.unassigned;
  return (
    <>
      {draft && <ServiceForm initial={draft} writable={writable} onCancel={() => setDraft(null)} onSaved={(id) => onOpen(id, true)} />}
      <div className={view === 'layers' && d.services.length ? 'svc-wide' : 'cmp-split'}>
        <section className="cmp-main">
          <div className="svc-bar">
            <h3>서비스 <span className="muted small">{n0(d.totals.services)}개{d.totals.bad > 0 && ` · 문제 ${d.totals.bad}`}{d.totals.warn > 0 && ` · 주의 ${d.totals.warn}`} — 문제 먼저</span></h3>
            {view === 'cards' && <span className="svc-legend small muted"><i className="m-vm t-ok" aria-hidden="true" /> VM <i className="m-dev t-ok" aria-hidden="true" /> 물리 장비</span>}
            <span className="grow" />
            {d.services.length > 0 && <span className="seg" role="group" aria-label="보기">{[['cards', '카드'], ['layers', '계층'], ['map', '의존 지도']].map(([k, l]) => <button key={k} type="button" className={view === k ? 'on' : ''} aria-pressed={view === k} onClick={() => setView(k)}>{l}</button>)}</span>}
            {writable.length > 0 && !draft && <button type="button" className="primary" onClick={() => setDraft({ corpId: writable.find((c) => String(c.id) === corpId)?.id ?? writable[0].id })}>서비스 만들기</button>}
          </div>
          {d.services.length && view === 'map' ? <ServiceMap services={d.services} showCorp={!corpId} onOpen={onOpen} /> : d.services.length && view === 'layers' ? <ServiceLayers services={d.services} showCorp={!corpId} onOpen={onOpen} /> : d.services.length ? (
            <div className="svc-grid">{d.services.map((s) => <ServiceCard key={s.id} s={s} showCorp={!corpId} onOpen={onOpen} />)}</div>
          ) : (
            <div className="card muted">
              아직 서비스가 없습니다. 서비스는 여러 VM·물리 서버를 한 업무 단위로 묶어, 어느 호스트·저장소에 몰려 있는지와 장애 영향을 한 화면에서 보게 합니다.
              {writable.length > 0 ? ' 오른쪽 후보에서 \'서비스로 만들기\' 를 누르거나 위 버튼으로 만드세요.' : ' 만들기는 그 법인 관리자·운영자가 합니다.'}
            </div>
          )}
        </section>
        <aside className="cmp-side">
          <div className="card">
            <h3 style={{ marginTop: 0 }}>서비스 미지정 VM {n0(u.count)}대</h3>
            {u.count === 0 ? <p className="good-text small" style={{ margin: 0 }}>모든 VM 이 서비스에 들어 있습니다.</p> : (
              <>
                <p className="muted small">이름 앞부분이 같은 것끼리 묶었습니다. 만들기 전에 패턴과 키를 고칠 수 있습니다.</p>
                <div className="svc-sugg">
                  {u.groups.map((g) => (
                    <div key={`${g.corpId}|${g.pattern}`} className="svc-sugg-row">
                      <code title={g.sample.join(', ')}>{g.pattern}</code>
                      <span className="muted small svc-sugg-n">{g.count}대{!corpId && ` · ${g.corpCode}`}</span>
                      {canWrite(g.corpId) && !draft && (
                        <button type="button" className="small-btn" onClick={() => setDraft({ corpId: g.corpId, name: g.suggestKey ? g.suggestKey.toUpperCase() : '', key: g.suggestKey, patterns: [g.pattern] })}>서비스로 만들기</button>
                      )}
                    </div>
                  ))}
                  {u.other > 0 && <div className="muted small">그 밖에 {n0(u.other)}대 — 이름 앞부분이 겹치지 않음</div>}
                </div>
              </>
            )}
          </div>
          <div className="card">
            <h3 style={{ marginTop: 0 }}>서비스에 묶는 방법</h3>
            <ol className="svc-how small">
              <li>직접 지정 — 예외 몇 대를 VM 이름으로</li>
              <li>VM 이름 패턴 — <code>kr-*-erp-*</code> (* 는 아무 글자)</li>
              <li>물리 장비 태그 — <code>service:erp</code> (역할은 <code>role:db</code>)</li>
            </ol>
            <p className="muted small" style={{ marginBottom: 0 }}>VM 은 위 순서로 먼저 맞는 서비스 하나에 들어갑니다(패턴끼리는 더 긴 것이 이김). 끝 번호만 다른 VM 은 같은 역할로 봅니다. 고치기는 그 법인 관리자·운영자.</p>
          </div>
        </aside>
      </div>
    </>
  );
}

/* ───────────── 의존 지도 ───────────── */

const STATUS_COLOR = { ok: '#17b26a', warn: '#f79009', bad: '#d92d20' };
const NODE_W = 172;
const NODE_H = 46;
const COL_GAP = 76;
const ROW_GAP = 14;
const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** 쓰는 쪽(왼쪽) → 쓰이는 쪽(오른쪽). 열 = 맨 위 소비자에서 몇 단계 아래인지(가장 긴 길), 열 안 순서는 소비자 평균 위치. */
export function layoutMap(services) {
  const byId = new Map(services.map((x) => [x.id, x]));
  const nodes = services.filter((x) => (x.dependsOn || []).some((u) => byId.has(u.id)) || (x.usedBy || []).some((u) => byId.has(u.id)));
  const depth = new Map();
  const visiting = new Set();
  const depthOf = (x) => {
    if (depth.has(x.id)) return depth.get(x.id);
    if (visiting.has(x.id)) return 0; // 고리(쓰기 때 막지만 방어)
    visiting.add(x.id);
    const users = (x.usedBy || []).map((u) => byId.get(u.id)).filter(Boolean);
    const v = users.length ? 1 + Math.max(...users.map(depthOf)) : 0;
    visiting.delete(x.id);
    depth.set(x.id, v);
    return v;
  };
  nodes.forEach(depthOf);
  const cols = [];
  for (const x of nodes) { const c = depth.get(x.id); (cols[c] ||= []).push(x); }
  const row = new Map();
  cols.forEach((col, ci) => {
    if (ci === 0) col.sort((a, b) => a.corpCode.localeCompare(b.corpCode) || a.tier - b.tier || a.name.localeCompare(b.name));
    else {
      const bary = (x) => { const r = (x.usedBy || []).map((u) => row.get(u.id)).filter((v) => v !== undefined); return r.length ? r.reduce((a, v) => a + v, 0) / r.length : 0; };
      col.sort((a, b) => bary(a) - bary(b) || a.name.localeCompare(b.name));
    }
    col.forEach((x, i) => row.set(x.id, i));
  });
  const pos = new Map(nodes.map((x) => [x.id, { x: depth.get(x.id) * (NODE_W + COL_GAP), y: row.get(x.id) * (NODE_H + ROW_GAP) }]));
  const edges = [];
  for (const x of nodes) for (const u of x.dependsOn || []) if (pos.has(u.id)) edges.push({ from: x.id, to: u.id, status: byId.get(u.id).status });
  const width = Math.max(1, cols.length) * (NODE_W + COL_GAP) - COL_GAP;
  const height = Math.max(1, ...cols.map((c) => c.length)) * (NODE_H + ROW_GAP) - ROW_GAP;
  return { nodes, pos, edges, width, height, isolated: services.length - nodes.length };
}

function ServiceMap({ services, showCorp, onOpen }) {
  const m = useMemo(() => layoutMap(services), [services]);
  if (!m.nodes.length) {
    return <div className="card muted">아직 의존 관계가 없습니다. 서비스를 열어 '고치기' 에서 <b>쓰는 서비스</b> 를 고르면(예: SHOP 이 ERP 를 씀) 여기에 지도가 그려지고, 상위 서비스 문제가 하위에 '주의' 로 번집니다.</div>;
  }
  const P = 8;
  return (
    <div className="card svc-map-card">
      <div className="svc-map-scroll">
        <svg className="svc-map" width={m.width + P * 2} height={m.height + P * 2} viewBox={`${-P} ${-P} ${m.width + P * 2} ${m.height + P * 2}`} role="img" aria-label={`서비스 의존 지도 — 서비스 ${m.nodes.length}개, 의존 ${m.edges.length}개`}>
          <defs>
            {['ok', 'warn', 'bad'].map((k) => (
              <marker key={k} id={`svc-arrow-${k}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L8,4 L0,8 z" fill={k === 'ok' ? '#98a2b3' : STATUS_COLOR[k]} />
              </marker>
            ))}
          </defs>
          {m.edges.map((e) => {
            const a = m.pos.get(e.from); const b = m.pos.get(e.to);
            const x1 = a.x + NODE_W; const y1 = a.y + NODE_H / 2; const x2 = b.x - 2; const y2 = b.y + NODE_H / 2;
            const mx = (x1 + x2) / 2;
            return <path key={`${e.from}-${e.to}`} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} fill="none" stroke={e.status === 'ok' ? '#98a2b3' : STATUS_COLOR[e.status]} strokeWidth={e.status === 'ok' ? 1.5 : 2} strokeDasharray={e.status === 'ok' ? '' : '5 3'} markerEnd={`url(#svc-arrow-${e.status})`} />;
          })}
          {m.nodes.map((x) => {
            const p = m.pos.get(x.id);
            const sub = `${showCorp ? `${x.corpCode} · ` : ''}${x.tierText} · VM ${x.counts.vms}${x.counts.devices ? ` · 장비 ${x.counts.devices}` : ''}`;
            return (
              <g key={x.id} className="svc-node" transform={`translate(${p.x},${p.y})`} role="button" tabIndex={0}
                onClick={() => onOpen(x.id)} onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onOpen(x.id); } }}>
                <title>{`${x.name} — ${STATUS_LABEL[x.status]}${x.topInsight && x.status !== 'ok' ? `\n${x.topInsight.text}` : ''}`}</title>
                <rect width={NODE_W} height={NODE_H} rx="8" className="svc-node-box" />
                <rect width="4" height={NODE_H - 12} x="0" y="6" rx="2" fill={STATUS_COLOR[x.status]} />
                <circle cx="16" cy="16" r="5" fill={STATUS_COLOR[x.status]} />
                <text x="27" y="20" className="svc-node-name">{cut(x.name, 16)}</text>
                <text x="12" y="37" className="svc-node-sub">{cut(sub, 26)}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="muted small" style={{ margin: '8px 0 0' }}>
        왼쪽 서비스가 화살표 쪽 서비스를 씁니다. 선 색 = 쓰이는 서비스의 상태(점선 = 주의·문제). 상위가 문제면 하위는 '주의' 로 번집니다.
        {m.isolated > 0 && ` 의존 관계가 없는 서비스 ${m.isolated}개는 카드 보기에 있습니다.`}
      </p>
    </div>
  );
}

/* ───────────── 만들기·고치기 ───────────── */

const ALERT_OPTIONS = [['off', '끔'], ['bad', '문제일 때'], ['warn', '주의부터']];
const ALERT_TEXT = Object.fromEntries(ALERT_OPTIONS);

function ServiceForm({ initial, writable, onCancel, onSaved }) {
  const editing = !!initial.id;
  const [f, setF] = useState({
    corpId: initial.corpId, name: initial.name || '', key: initial.key || '', tier: initial.tier || 2, owner: initial.owner || '', note: initial.note || '',
    patterns: (initial.patterns || []).join('\n'), pins: (initial.pinNames || []).join('\n'), deps: initial.dependsOn || [], alertLevel: initial.alertLevel || 'off',
    sloTarget: initial.sloTarget == null ? '' : String(initial.sloTarget), sloDays: initial.sloDays || 30,
  });
  const [names] = useLoad(`/api/services/names?corpId=${f.corpId}`);
  const depChoices = (names?.services || []).filter((x) => x.id !== initial.id);
  const toggleDep = (id) => setF({ ...f, deps: f.deps.includes(id) ? f.deps.filter((x) => x !== id) : [...f.deps, id] });
  const [pv, setPv] = useState(null);
  const [pvErr, setPvErr] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  // 미리보기 — 입력이 멈추고 0.4초 뒤 한 번. 늦게 온 응답은 버린다.
  useEffect(() => {
    const my = ++seq.current;
    const t = setTimeout(() => {
      post('/api/services/preview', { corpId: f.corpId, id: initial.id, key: f.key.trim(), vmPatterns: lines(f.patterns) })
        .then((r) => { if (my === seq.current) { setPv(r); setPvErr(null); } }, (e) => { if (my === seq.current) { setPv(null); setPvErr(e); } });
    }, 400);
    return () => clearTimeout(t);
  }, [f.corpId, f.key, f.patterns, initial.id]);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    const body = { name: f.name, key: f.key.trim(), tier: Number(f.tier), owner: f.owner, note: f.note, vmPatterns: lines(f.patterns), pinNames: lines(f.pins), dependsOn: names ? f.deps.filter((id) => depChoices.some((x) => x.id === id)) : undefined, alertLevel: f.alertLevel, sloTarget: f.sloTarget.trim() === '' ? null : f.sloTarget.trim(), sloDays: Number(f.sloDays) }; // 쓰는 서비스: 목록을 못 읽었으면 보내지 않음(그대로 둠)
    try {
      if (editing) { await patch(`/api/services/${initial.id}`, body); onSaved(initial.id); } else { const r = await post('/api/services', { ...body, corpId: f.corpId }); onSaved(r.id); }
    } catch (x) { setErr(x); setBusy(false); }
  };
  return (
    <form className="card svc-form" onSubmit={save}>
      <h3 style={{ marginTop: 0 }}>{editing ? `서비스 고치기 — ${initial.name}` : '서비스 만들기'}</h3>
      <ErrorBox error={err} />
      <div className="form">
        {!editing && writable.length > 1 && (
          <Field label="법인"><select value={f.corpId} onChange={(e) => setF({ ...f, corpId: Number(e.target.value), deps: [] })}>{writable.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}</select></Field>
        )}
        <Field label="이름"><input value={f.name} onChange={set('name')} maxLength={60} required placeholder="예: ERP" /></Field>
        <Field label="키 (장비 태그 service:키)"><input value={f.key} onChange={set('key')} maxLength={40} placeholder={editing ? '' : '비우면 이름(영문)에서 만듦'} /></Field>
        <Field label="등급"><select value={f.tier} onChange={set('tier')}>{TIER_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="담당"><input value={f.owner} onChange={set('owner')} maxLength={60} placeholder="예: ERP 운영팀" /></Field>
        <Field label="알림 (종류 '서비스 상태' 채널로)"><select value={f.alertLevel} onChange={set('alertLevel')}>{ALERT_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field label="가용성 목표 % (비우면 없음)"><input value={f.sloTarget} onChange={set('sloTarget')} inputMode="decimal" placeholder="예: 99.9" /></Field>
        <Field label="목표 기간"><select value={f.sloDays} onChange={set('sloDays')}>{[7, 14, 30].map((v) => <option key={v} value={v}>최근 {v}일</option>)}</select></Field>
      </div>
      <div className="svc-form-2">
        <Field label="VM 이름 패턴 (줄마다 하나, * 는 아무 글자)"><textarea rows={3} value={f.patterns} onChange={set('patterns')} placeholder="kr-*-erp-*" /></Field>
        <Field label="직접 지정할 VM 이름 (줄마다 하나 — 패턴보다 먼저)"><textarea rows={3} value={f.pins} onChange={set('pins')} placeholder="kr-icn1-legacy-01" /></Field>
      </div>
      <Field label="메모"><input value={f.note} onChange={set('note')} maxLength={500} /></Field>
      <div className="svc-deps-pick">
        <span className="small"><b>쓰는 서비스</b> <span className="muted">— 이 서비스가 기대는 서비스(같은 법인). 그쪽이 문제면 이 서비스는 '주의' 가 됩니다.</span></span>
        <div className="chips">
          {depChoices.length ? depChoices.map((x) => (
            <button key={x.id} type="button" className={`chip-toggle${f.deps.includes(x.id) ? ' on' : ''}`} aria-pressed={f.deps.includes(x.id)} onClick={() => toggleDep(x.id)}>{f.deps.includes(x.id) ? '✓ ' : ''}{x.name}</button>
          )) : <span className="muted small">{names ? '고를 수 있는 다른 서비스가 없습니다.' : '불러오는 중…'}</span>}
        </div>
      </div>
      <div className="svc-preview small" aria-live="polite">
        {pvErr ? <span className="warn-text-inline">{pvErr.body?.message || pvErr.message}</span> : !pv ? <span className="muted">미리보는 중…</span> : (
          <>
            <b>패턴으로 VM {n0(pv.vms)}대</b>{pv.devices > 0 && <> · 태그 service:{f.key.trim()} 장비 {pv.devices}대</>}
            {pv.taken > 0 && <span className="warn-text-inline"> · 패턴은 맞지만 다른 서비스(직접 지정·더 긴 패턴)가 가져가는 VM {pv.taken}대 ({pv.takenSample.join(', ')}{pv.taken > pv.takenSample.length ? ' …' : ''})</span>}
            {pv.sample.length > 0 && <div className="muted">{pv.sample.join(', ')}{pv.vms > pv.sample.length ? ` 외 ${n0(pv.vms - pv.sample.length)}대` : ''}</div>}
            <div className="muted">직접 지정한 VM 은 저장하면 더해집니다.</div>
          </>
        )}
      </div>
      <div className="actions" style={{ marginTop: 10 }}>
        <button type="submit" className="primary" disabled={busy}>{editing ? '저장' : '만들기'}</button>
        <button type="button" onClick={onCancel} disabled={busy}>취소</button>
      </div>
    </form>
  );
}

/* ───────────── 상세 ───────────── */

const memberSub = (v) => `${v.host || '호스트 모름'}${v.power !== 'on' ? ' · 꺼짐' : ''}`;

function RelChip({ x }) {
  return <a className="svc-relchip" href={`#/compute/services?svc=${x.id}`} title={STATUS_LABEL[x.status]}><span className={`svc-dot s-${x.status}`} aria-hidden="true" />{x.name}</a>;
}

const HIST_DAYS = [[1, '1일'], [7, '7일'], [30, '30일']];
const pctOf = (ms, total) => (total ? Math.round((ms / total) * 1000) / 10 : 0);
const hm = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${Math.floor(m / 1440)}일 ${Math.floor((m % 1440) / 60)}시간`; };
const when = (ms, days) => new Date(ms).toLocaleString('ko-KR', days > 1 ? { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });

/** 몰림 풀기 제안 — 서버(service/spread.js)가 고른 받을 호스트 · 안내 · PowerCLI 초안(복사만). 포탈은 VM 을 옮기지 않는다. */
function SpreadBox({ plans, corpId }) {
  const [open, setOpen] = useState(null);
  const [msg, setMsg] = useState(null); // [i, text]
  const copy = async (i, text) => {
    try { await navigator.clipboard.writeText(text); setMsg([i, '복사했습니다.']); } catch { setOpen(i); setMsg([i, '복사하지 못했습니다 — 아래에서 직접 고르세요.']); }
  };
  const pctPair = (m) => (m.memPctAfter == null ? '메모리 여유 모름' : `메모리 ${m.memPctBefore}% → ${m.memPctAfter}%`);
  return (
    <div className="svc-hist svc-spread">
      <div className="svc-hist-h"><b>몰림 풀기 제안</b><span className="muted small">같은 역할 VM 을 같은 클러스터의 다른 호스트로 나눕니다 — 포탈은 VM 을 옮기지 않습니다</span></div>
      {plans.map((p, i) => (
        <div key={`${p.vcenterId}|${p.role}`} className="spread-plan">
          <div className="small"><b>역할 {p.role}</b> <span className="muted">— {p.host} 에 켜진 VM {p.vms.length}대{p.cluster ? ` · 클러스터 ${p.cluster}` : ''} · {p.keep} 는 그대로</span></div>
          {p.moves.length > 0 && (
            <ul className="spread-moves small">
              {p.moves.map((m) => (
                <li key={m.vm}>
                  <a href={`#/compute/vm${q({ vc: p.vcenterId, key: m.vmKey })}`}>{m.vm}</a>
                  <span className="muted" aria-hidden="true">→</span>
                  {m.toDeviceId ? <a href={`#/corps/${corpId}/devices/${m.toDeviceId}`}><b>{m.to}</b></a> : <b>{m.to}</b>}
                  <span className="muted">{pctPair(m)}</span>
                </li>
              ))}
            </ul>
          )}
          {p.notes.map((n, k) => <div key={k} className="muted small">{n}</div>)}
          {p.powercli && (
            <div className="spread-act">
              <button type="button" onClick={() => copy(i, p.powercli)}>PowerCLI 초안 복사</button>
              <button type="button" className="link-btn small" onClick={() => setOpen(open === i ? null : i)}>{open === i ? '초안 접기' : '초안 보기'}</button>
              {msg && msg[0] === i && <span className="small muted" role="status">{msg[1]}</span>}
            </div>
          )}
          {open === i && <pre className="spread-code">{p.powercli}</pre>}
        </div>
      ))}
      <p className="muted small" style={{ margin: 0 }}>받을 호스트는 연결됨·유지보수 아님·장애 아님 가운데, 옮긴 뒤 메모리가 90% 를 넘지 않는 곳(VM 설정 메모리로 보수적으로 셈)에서 덜 받은 곳·여유 큰 곳 순으로 골랐습니다. CPU 는 보지 않았습니다. DRS ‘VM 분리’ 규칙을 두면 DRS 가 다시 몰지 않습니다.</p>
    </div>
  );
}

const TREND_DAYS = [[30, '30일'], [90, '90일'], [365, '1년']];
const TREND_CHARTS = [['vmsOn', '켜진 VM', '대'], ['vcpuOn', '켜진 VM vCPU', '개'], ['memGbOn', '켜진 VM 메모리', 'GB']];
const DAY_MS = 86400000;
const signed = (v) => (v > 0 ? `+${n0(v)}` : v < 0 ? `−${n0(-v)}` : '0');
/** 크기 추이 — 켜진 VM 수·vCPU·메모리를 날짜마다(서버 service/trend.js). 기록 없는 날은 선을 끊는다. 그래프 하나에 지표 하나. */
function SizeTrend({ id }) {
  const [days, setDays] = useState(90);
  const [hover, setHover] = useState(null);
  const [d, err] = useLoad(`/api/services/${id}/trend?days=${days}`);
  const points = useMemo(() => {
    if (!d || !d.points.length) return [];
    // 첫 기록일부터 오늘까지 하루 한 칸 — 빈 날은 null(0 으로 채우지 않는다)
    const by = new Map(d.points.map((p) => [p.day, p]));
    const out = [];
    const last = d.points[d.points.length - 1].t;
    for (let t = d.points[0].t; t <= last + 1000; t += DAY_MS) {
      const day = new Date(t + 9 * 3600000).toISOString().slice(0, 10);
      const p = by.get(day);
      out.push(p ? { ...p, t } : { t, day, vmsOn: null, vcpuOn: null, memGbOn: null });
    }
    return out;
  }, [d]);
  return (
    <div className="svc-hist">
      <div className="svc-hist-h">
        <b>크기 추이</b>
        <span className="seg" role="group" aria-label="기간">{TREND_DAYS.map(([k, l]) => <button key={k} type="button" className={days === k ? 'on' : ''} onClick={() => setDays(k)}>{l}</button>)}</span>
        {d?.change && <span className="small muted">{d.sinceDay} 대비 — 켜진 VM {signed(d.change.vmsOn)} · vCPU {signed(d.change.vcpuOn)} · 메모리 {signed(d.change.memGbOn)}GB</span>}
      </div>
      <ErrorBox error={err} />
      {d && (points.length < 2
        ? <p className="muted small" style={{ margin: 0 }}>{points.length ? '기록이 하루치뿐입니다 — 내일부터 선이 그려집니다.' : '아직 기록이 없습니다 — 5분 안에 오늘 줄이 생깁니다.'}</p>
        : (
          <div className="trends">
            {TREND_CHARTS.map(([k, title, unit]) => {
              const cur = points[points.length - 1][k];
              return (
                <TrendChart key={k} title={title} points={points} valueKey={k} unit={unit} yMax={niceMax(points.map((p) => p[k]), unit)} resolutionSec={86400}
                  hover={hover} onHover={setHover} gap={1} valueLabel="그날" summary={<>지금 <b>{cur == null ? '—' : `${n0(cur)}${unit}`}</b></>} />
              );
            })}
          </div>
        ))}
      <p className="muted small" style={{ margin: '6px 0 0' }}>하루 한 줄(그날 마지막 판정 값). 구성원 판정 그대로라 VM 이름 패턴을 바꾸면 그날부터 값이 달라집니다. 400일 보관.</p>
    </div>
  );
}

const MAINT_STATE = { active: ['진행 중', 'maint'], scheduled: ['예정', ''], ended: ['끝남', ''] };
const MAINT_DURATIONS = [[30, '30분'], [60, '1시간'], [120, '2시간'], [240, '4시간'], [480, '8시간'], [1440, '1일']];
const span2 = (a, b) => `${when(a, 7)} ~ ${sameDay(a, b) ? when(b, 1) : when(b, 7)}`;
/**
 * 점검 시간 — 이 서비스에 걸리는 점검(서비스 점검 = 태그 범위 service:<key> · 법인 전체 · 반복 일정). 정하기·취소는 점검 시간 API 그대로
 * (법인 관리자·운영자). 여기서 만든 것(own)만 여기서 취소하고, 다른 범위는 법인 › 운영에서 바꾼다. 판정·효과는 서버(service/maint.js).
 */
function MaintBox({ s, m, canWrite, onChanged }) {
  const [form, setForm] = useState(null);
  const [sure, setSure] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/corps/${s.corpId}/downtimes`;
  const open = m.items.filter((x) => x.state !== 'ended');
  const ended = m.items.filter((x) => x.state === 'ended').slice(0, 3);
  if (!canWrite && !m.items.length && !m.schedules.length) return null;
  const save = async () => {
    setErr(null); setBusy(true);
    try {
      await post(base, { tagFilter: m.tagFilter, durationMinutes: Number(form.duration), reason: form.reason.trim(), ...(form.start ? { startsAt: new Date(form.start).getTime() } : {}) });
      setForm(null); onChanged();
    } catch (x) { setErr(x); } finally { setBusy(false); }
  };
  const cancel = async (x) => {
    setErr(null); setBusy(true);
    try { await del(`${base}/${x.id}`); setSure(null); onChanged(); } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  const row = (x) => (
    <li key={x.id}>
      <span className={`badge ${MAINT_STATE[x.state][1]}`}>{MAINT_STATE[x.state][0]}</span>
      <span className="svc-maint-when">{span2(x.startsAt, x.endsAt)}</span>
      <span className="svc-hist-why"><span className="muted">{hm(x.endsAt - x.startsAt)} · </span>{x.reason || <span className="muted">사유 없음</span>}{!x.own && <span className="muted"> · {x.scope === 'corp' ? '법인 전체 점검' : <>범위 <code className="svc-code">{x.tagFilter}</code></>}</span>}{x.createdBy && <span className="muted"> · {x.createdBy}</span>}</span>
      <span className="svc-maint-act">
        {canWrite && x.own && x.state !== 'ended' && (sure === x.id
          ? <><button type="button" className="small-btn danger" disabled={busy} onClick={() => cancel(x)}>{x.state === 'active' ? '지금 끝내기' : '지우기'}</button><button type="button" className="small-btn" onClick={() => setSure(null)}>아니요</button></>
          : <button type="button" className="small-btn" onClick={() => setSure(x.id)}>{x.state === 'active' ? '끝내기' : '취소'}</button>)}
      </span>
    </li>
  );
  return (
    <div className="svc-hist svc-maint">
      <div className="svc-hist-h">
        <b>점검 시간</b>
        {s.maint ? <span className="badge maint">점검 중 · {untilText(s.maint.until)}까지</span> : !open.length && !m.schedules.length && <span className="muted small">정한 점검 시간이 없습니다</span>}
        <span className="grow" />
        {canWrite && !form && <button type="button" className="small-btn" onClick={() => setForm({ start: '', duration: 60, reason: '' })}>점검 시간 정하기</button>}
      </div>
      <ErrorBox error={err} />
      {form && (
        <div className="svc-maint-form">
          <Field label="시작(비우면 지금)"><input type="datetime-local" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></Field>
          <Field label="길이">
            <select value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })}>{MAINT_DURATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          </Field>
          <Field label="사유"><input value={form.reason} maxLength={200} placeholder="예: 정기 배포" onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          <span className="svc-maint-btns"><button type="button" className="primary" disabled={busy} onClick={save}>저장</button><button type="button" onClick={() => setForm(null)}>취소</button></span>
        </div>
      )}
      {(open.length > 0 || ended.length > 0) && <ul className="svc-maint-list small">{open.map(row)}{ended.map(row)}</ul>}
      {m.schedules.length > 0 && (
        <ul className="svc-maint-list small">
          {m.schedules.map((x) => (
            <li key={`s${x.id}`}><span className="badge">반복</span><span>{x.text}</span><span className="svc-hist-why">{x.reason || ''}{x.scope === 'corp' ? <span className="muted"> · 법인 전체</span> : <span className="muted"> · 범위 <code className="svc-code">{x.tagFilter}</code></span>}</span><span /></li>
          ))}
        </ul>
      )}
      <p className="muted small" style={{ margin: '6px 0 0' }}>점검 중에는 서비스 알림을 열지 않고 가용성 목표·주간 리포트 가용률에서 그 시간을 뺍니다(상태 판정은 그대로 보입니다). 구성원 장비(태그 service:{s.key})의 알림도 무음입니다. 반복 일정과 다른 범위의 점검은 <a href={`#/corps/${s.corpId}/ops`}>법인 › 운영</a>에서 정합니다 — 태그 범위 ‘service:{s.key}’ 로 정하면 이 서비스 점검이 됩니다.</p>
    </div>
  );
}

const CHG_ORDER = ['added', 'removed', 'power', 'host', 'cpu', 'mem', 'storage', 'name'];
/** 최근 7일 구성원 VM 변경 — 서버가 지금 소속 규칙으로 법인 기록을 거른 것(빠진 VM 도 이름·직접 지정으로 맞춤). */
/** 자원 사용 — 구성원 VM 의 최근 30일 사용률(vCPU·메모리 가중) · 크기를 맞출 VM. 계산은 서버(service/usage.js), 판정은 용량 화면과 같다. */
function UsageBox({ u }) {
  const [hover, setHover] = useState(null);
  const th = u.thresholds; const t = u.totals;
  const points = useMemo(() => usagePoints(u.days, th.days), [u, th.days]);
  if (!t.vmsOn) return null;
  const last = u.days[u.days.length - 1];
  return (
    <div className="svc-hist">
      <div className="svc-hist-h">
        <b>자원 사용</b><span className="muted small">켜진 VM {n0(t.vmsOn)}대 중 표본 있는 VM {n0(t.withSamples)}대 · 최근 {th.days}일</span>
        {(t.over > 0 || t.under > 0) && (
          <span className="svc-hist-pct small">
            {t.over > 0 && <span>줄일 수 있음 <b>VM {t.over}대</b> · vCPU {t.reclaimVcpu} · 메모리 {t.reclaimMemGb}GB</span>}
            {t.under > 0 && <span className="warn-text-inline">모자람 <b>VM {t.under}대</b></span>}
          </span>
        )}
      </div>
      {!u.days.length
        ? <p className="muted small" style={{ margin: 0 }}>아직 사용률 표본이 없습니다 — 엣지 0.10.0 이상이 VM 목록과 함께 켜진 VM 의 CPU·활성 메모리 사용률을 보냅니다.</p>
        : (
          <div className="trends">
            <TrendChart title="CPU (vCPU 가중)" points={points} valueKey="cpuAvg" maxKey="cpuMax" resolutionSec={86400} hover={hover} onHover={setHover} gap={1}
              summary={<>마지막 날 평균 <b>{last?.cpuAvg == null ? '—' : `${last.cpuAvg}%`}</b></>} />
            <TrendChart title="활성 메모리 (설정 메모리 가중)" points={points} valueKey="memAvg" maxKey="memMax" resolutionSec={86400} hover={hover} onHover={setHover} gap={1}
              summary={<>마지막 날 평균 <b>{last?.memAvg == null ? '—' : `${last.memAvg}%`}</b></>} />
          </div>
        )}
      {u.over.length > 0 && <><h4 className="sub-h">과하게 잡힌 VM{t.over > u.over.length ? ` — 되찾는 양 큰 순 ${u.over.length}대 (전체 ${t.over}대)` : ''}</h4><RightsizeTable rows={u.over} mode="over" high={th.high} limit={5} compact /></>}
      {u.under.length > 0 && <><h4 className="sub-h">모자란 VM</h4><RightsizeTable rows={u.under} mode="under" high={th.high} limit={5} compact /></>}
      {t.judged > 0 && !t.over && !t.under && <p className="muted small" style={{ margin: '4px 0 0' }}>판단한 VM {t.judged}대는 모두 크기가 맞습니다.</p>}
      <p className="muted small" style={{ margin: '4px 0 0' }}>
        지금 구성원 기준입니다. 선 = 그날 VM 평균을 vCPU(메모리는 설정 메모리)로 가중한 값, 띠 위쪽 = VM 마다의 하루 최대를 같은 식으로 더한 값(모두 같은 때 가장 바빴다고 본 상한).
        크기 판단은 표본 있는 날 {th.minDays}일 이상인 켜진 VM 만이고 기준은 <a href="#/capacity">용량 › VM 크기 맞추기</a>와 같습니다{t.noData ? ` — 표본 부족 ${t.noData}대` : ''}.
      </p>
    </div>
  );
}

// 늘릴 수 있는 수(추정) — 계산은 서버 capacity/headroom.js serviceHeadroom(용량 › VM 놓을 곳 찾기와 같은 식).
const SCALE_REASON = { single: '일하는 호스트 1대', none: '일하는 호스트 없음', unknown: '메모리 값 모름', size: '크기 모름' };
const SCALE_BY = { mem: '메모리', cpu: 'CPU' };
function ScaleBox({ id }) {
  const [d, err] = useLoad(`/api/services/${id}/headroom`);
  if (err) return <ErrorBox error={err} />;
  if (!d || !d.roles.length) return null;
  return (
    <div className="svc-hist">
      <div className="svc-hist-h">
        <b>늘릴 수 있는 수</b><span className="muted small">역할마다 흔한 크기의 VM 을 지금 놓인 클러스터에 더 놓으면 — 호스트 1대가 빠져도 {d.planPct}% 아래로 남는 범위(추정)</span>
      </div>
      <div className="svc-scale">
        {d.roles.map((r) => (
          <div key={r.label} className="svc-scale-row">
            <span className="svc-scale-role"><b>{r.label}</b><span className="muted small">{r.size ? `${r.size.vcpu} vCPU · ${r.size.memGb}GB` : '크기 모름'} × {r.vms}대{r.size && r.size.same < r.size.of ? ` (흔한 크기 ${r.size.same}/${r.size.of}대)` : ''}</span></span>
            <span className="svc-scale-n">{r.slots === null ? <span className="muted">—</span> : r.slots === 0 ? <b className="bad-text">자리 없음</b> : <b>+{r.slots}대</b>}</span>
            <span className="chips">
              {r.clusters.map((c) => (
                <a key={`${c.vcenterId}|${c.key}`} className={`badge ${c.slots === 0 ? 'warn' : ''}`} href={`#/compute/virtual${q({ vc: c.vcenterId, trend: c.key })}`}
                  title={`${c.vcenter} › ${c.cluster} — 이 역할 VM ${c.vms}대가 있음${c.slots !== null ? ` · 먼저 막히는 것 ${SCALE_BY[c.by]}` : ''}. 누르면 1대 장애 시 추이`}>
                  {c.cluster} {c.slots === null ? SCALE_REASON[c.reason] || '판단 안 함' : c.slots ? `+${c.slots} · ${SCALE_BY[c.by]}` : `0 · ${SCALE_BY[c.by]}`}
                </a>
              ))}
              {r.unplaced > 0 && <span className="muted small">클러스터를 모르는 VM {r.unplaced}대</span>}
            </span>
          </div>
        ))}
      </div>
      <p className="muted small" style={{ margin: '4px 0 0' }}>
        역할마다 따로 센 값이라 더하면 안 됩니다(같은 클러스터의 자리를 역할끼리 나눠 씀). 새 VM 은 설정 메모리를 다 쓰고 CPU 는 그 클러스터 vCPU 하나당 평균만큼 쓴다고 보며,
        사용량은 호스트마다 지난 7일 최대입니다 — <a href="#/capacity">용량 › VM 놓을 곳 찾기</a>와 같은 식. HA 예약·DRS 규칙·데이터스토어·라이선스는 보지 않습니다.
      </p>
    </div>
  );
}

function ChangesBox({ c }) {
  const [all, setAll] = useState(false);
  const rows = all ? c.rows : c.rows.slice(0, 6);
  return (
    <div className="svc-hist">
      <div className="svc-hist-h">
        <b>최근 변경</b><span className="muted small">VM · 최근 {c.days}일</span>
        {c.total > 0 && <span className="svc-hist-pct small">{CHG_ORDER.filter((k) => c.counts[k]).map((k) => <span key={k}><span className={`chg-tag k-${k}`}>{KIND_LABEL[k]}</span>{c.counts[k]}</span>)}</span>}
      </div>
      {c.total ? <ChangeList rows={rows} /> : <p className="muted small" style={{ margin: 0 }}>구성원 VM 에 바뀐 것이 없습니다.</p>}
      {c.rows.length > 6 && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `${c.rows.length}줄 모두 보기${c.total > c.rows.length ? ` (전체 ${c.total}건 중)` : ''}`}</button>}
      <p className="muted small" style={{ margin: '4px 0 0' }}>VM 목록을 받을 때 앞 목록과 비교한 것입니다(시각 = 안 때). 전체는 <a href="#/compute/vms?view=changes">VM › 최근 변경</a>.</p>
    </div>
  );
}

const minText = (m) => (m >= 120 ? `${Math.round(m / 6) / 10}시간` : `${m}분`);
/** 가용성 목표 — 가용성 · 오류 예산(분) · 소진 속도 · 일별 칸. 계산은 서버(service/slo.js)가 상태 기록으로 한다. */
function SloBox({ slo }) {
  const tone = (x) => (x.availability == null ? 'none' : x.availability < slo.target ? 'bad' : 'good');
  return (
    <div className="svc-hist svc-slobox">
      <div className="svc-hist-h">
        <b>가용성 목표 {slo.target}%</b><span className="muted small">최근 {slo.days}일</span><SloBadge s={slo.status} />
        {slo.coverage < 0.95 && <span className="muted small" title="기간 중 상태 기록이 있는 시간 — 기록이 짧으면 가용성이 쉽게 출렁입니다">기록 {Math.round(slo.coverage * 100)}%만 있음</span>}
        {slo.maintMinutes > 0 && <span className="muted small" title="점검 시간 동안의 기록은 가용·불가 어느 쪽에도 넣지 않습니다">점검 {minText(slo.maintMinutes)} 뺌</span>}
      </div>
      <div className="svc-slo-kpis">
        <div><span className="muted small">가용성</span><b>{sloPct(slo.availability)}</b></div>
        <div><span className="muted small">오류 예산</span><Budget b={slo.budgetRemaining} />{slo.minutes > 0 && <span className="muted small">허용 {minText(slo.allowedMinutes)} 중 {minText(slo.badMinutes)} 씀</span>}</div>
        <div><span className="muted small">소진 속도</span><b>{burnText(slo.burn1h)} <span className="muted small">1시간</span> · {burnText(slo.burn6h)} <span className="muted small">6시간</span></b></div>
      </div>
      {slo.daily && (
        <div className="daystrip" role="img" aria-label={`일별 가용성 ${slo.daily.length}일 — 목표 미만 ${slo.daily.filter((x) => tone(x) === 'bad').length}일`}>
          {slo.daily.map((x) => <span key={x.day} className={`day ${tone(x)}`} title={`${x.day} · ${x.availability == null ? '기록 없음' : `${x.availability}%`}`} />)}
        </div>
      )}
      <p className="muted small" style={{ margin: 0 }}>정상·주의 = 가용, 문제 = 불가, 기록 없는 시간과 점검 시간은 빼고 셉니다. 소진 속도 1× 는 기간 끝에 예산을 딱 다 쓰는 속도입니다. 상태가 나빠지거나 회복되면 알림 종류 ‘SLO 상태’ 채널로 보냅니다.</p>
    </div>
  );
}

/** 상태 기록 — 기간 띠(구간 너비 = 시간) · 상태별 비율 · 바뀐 때 목록. 판정은 5분마다라 바뀐 시각은 ±5분. */
function StatusHistory({ id }) {
  const [days, setDays] = useState(1);
  const [all, setAll] = useState(false);
  const [d, err] = useLoad(`/api/services/${id}/history?days=${days}`);
  const span = d ? d.until - d.since : 0;
  const shown = d ? (all ? d.changes : d.changes.slice(0, 6)) : [];
  return (
    <div className="svc-hist">
      <div className="svc-hist-h">
        <b>상태 기록</b>
        <span className="seg" role="group" aria-label="기간">{HIST_DAYS.map(([k, l]) => <button key={k} type="button" className={days === k ? 'on' : ''} onClick={() => { setDays(k); setAll(false); }}>{l}</button>)}</span>
        {d && <span className="svc-hist-pct small">{['ok', 'warn', 'bad', 'none', 'maint'].filter((k) => d.ms[k] > 0 && (k !== 'none' || pctOf(d.ms[k], span) >= 0.1)).map((k) => <span key={k} title={k === 'maint' ? '점검 시간이 걸려 있던 시간(빗금) — 상태별 시간과 겹칩니다' : undefined}><i className={k === 'maint' ? 'h-none mt' : `h-${k}`} aria-hidden="true" />{HIST_TEXT[k]} {pctOf(d.ms[k], span) || '<0.1'}%</span>)}</span>}
      </div>
      <ErrorBox error={err} />
      {d && (
        <>
          <div className="svc-hist-bar" role="img" aria-label={`지난 ${days}일 — 정상 ${pctOf(d.ms.ok, span)}% · 주의 ${pctOf(d.ms.warn, span)}% · 문제 ${pctOf(d.ms.bad, span)}% · 기록 없음 ${pctOf(d.ms.none, span)}%`}>
            {d.segments.filter((g) => g.to > g.from).map((g, i) => (
              <i key={i} className={`h-${g.status}${g.maint ? ' mt' : ''}`} style={{ left: `${((g.from - d.since) / span) * 100}%`, width: `${Math.max(0.25, ((g.to - g.from) / span) * 100)}%` }}
                title={`${HIST_TEXT[g.status]}${g.maint ? '(점검 중)' : ''} · ${when(g.from, days)} ~ ${when(g.to, days)} (${hm(g.to - g.from)})${g.reason ? `\n${g.reason}` : ''}`} />
            ))}
          </div>
          <div className="svc-hist-axis small muted"><span>{when(d.since, days)}</span><span>{when(d.since + span / 2, days)}</span><span>지금</span></div>
          {d.changes.length > 0 ? (
            <ul className="svc-hist-list small">
              {shown.map((c, i) => (
                <li key={i}>
                  <span className="muted">{when(c.at, 7)}</span>
                  {c.prev && c.prev === c.status && c.maint !== c.prevMaint
                    ? <span><b className="h-text-maint">{c.maint ? '점검 시작' : '점검 끝'}</b> <span className="muted">({HIST_TEXT[c.status]})</span></span>
                    : <span>{c.prev ? <span className="muted">{HIST_TEXT[c.prev]} → </span> : <span className="muted">기록 시작 → </span>}<b className={`h-text-${c.status}`}>{HIST_TEXT[c.status]}</b>{c.maint && <span className="muted"> · 점검 중</span>}</span>}
                  <span className="svc-hist-why">{c.reason || ''}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted small" style={{ margin: '4px 0 0' }}>이 기간에 바뀐 적이 없습니다.</p>}
          {d.changes.length > 6 && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? '접기' : `바뀐 때 ${d.changes.length}${d.moreChanges ? '+' : ''}개 모두 보기`}</button>}
          <p className="muted small" style={{ margin: '4px 0 0' }}>5분마다 판정해 적습니다 — 바뀐 시각은 앞 판정과의 사이(±5분)이고, 포탈이 판정하지 못한 동안은 '기록 없음' 입니다. 빗금은 점검 시간. 30일 보관.</p>
        </>
      )}
    </div>
  );
}

// 서비스 상세 보기 — 구성(기본: 구성원·실행 위치·저장소) · 가용성(SLO·상태 기록·점검) · 자원(크기 추이·사용률) · 변경(VM)
export const SVC_VIEWS = [['map', '구성'], ['avail', '가용성'], ['res', '자원'], ['chg', '변경']];
// 호스트 열 머리 — 첫 DNS 낱말의 끝 두 조각(kr-icn1-esx-01 → esx-01). 전체 이름은 title 로.
const shortHost = (n) => { const first = String(n).split('.')[0]; const p = first.split('-'); return p.length > 2 ? p.slice(-2).join('-') : first; };
/**
 * 배치 — 역할(행) × 호스트(열, 클러스터별 묶음). 한 칸에 그 역할 VM 이 그 호스트에 몇 대 있는지 점으로.
 * 같은 역할이 한 호스트에 몰린 칸(서버 판정 hosts[].concentrated)은 주황 테두리, 장애 호스트 열은 붉게. 호스트 머리를 누르면 아래 목록에서 그 위 구성원만 밝게.
 */
function Placement({ s, focus, onPick }) {
  const vmRoles = s.roles.filter((r) => r.kind === 'vm' && r.vms.length);
  if (!vmRoles.length || !s.hosts.length) return null;
  const groups = [];
  const gi = new Map();
  for (const h of s.hosts) {
    const g = `${h.vcenterId}|${h.cluster || ''}`;
    if (!gi.has(g)) { gi.set(g, groups.length); groups.push({ key: g, name: h.cluster || '클러스터 밖', vcenter: h.vcenter, hosts: [] }); }
    groups[gi.get(g)].hosts.push(h);
  }
  for (const g of groups) g.hosts.sort((a, b) => a.name.localeCompare(b.name));
  const cols = groups.flatMap((g) => g.hosts);
  const known = new Set(cols.map((h) => h.key));
  const cell = new Map();
  let unplaced = 0;
  for (const r of vmRoles) {
    for (const v of r.vms) {
      const hk = `${v.vcenterId}|${v.host}`;
      if (!known.has(hk)) { unplaced += 1; continue; }
      const k = `${r.label}|${hk}`;
      if (!cell.has(k)) cell.set(k, []);
      cell.get(k).push(v);
    }
  }
  const devices = s.roles.filter((r) => r.kind !== 'vm').reduce((a, r) => a + r.devices.length, 0);
  const isOn = (h) => focus?.kind === 'host' && focus.key === h.key;
  return (
    <div className="svc-place">
      <h4>배치 <span className="muted">— 역할 × 호스트. 점 하나 = VM 한 대, 주황 테두리 = 같은 역할이 한 호스트에 몰림. 호스트를 누르면 아래에서 그 위 구성원만 밝게</span></h4>
      <div className="svc-place-scroll">
        <div className="svc-place-grid" style={{ gridTemplateColumns: `minmax(80px, 120px) repeat(${cols.length}, minmax(56px, 1fr))` }}>
          <div />
          {groups.map((g) => <div key={g.key} className="svc-pl-group" style={{ gridColumn: `span ${g.hosts.length}` }} title={`${g.vcenter} › ${g.name}`}>{g.name}</div>)}
          <div />
          {cols.map((h) => (
            <button key={h.key} type="button" className={`svc-pl-host t-${h.tone} ${isOn(h) ? 'on' : ''}`} aria-pressed={isOn(h)} onClick={() => onPick('host', h.key)}
              title={`${h.name} · ${h.cluster || '클러스터 밖'}${h.state !== 'up' ? ` · ${STATE_LABEL[h.state] || h.state}` : ''}${h.maint ? ' · 유지보수' : ''}${h.cpu !== null ? ` · CPU ${Math.round(h.cpu)}%` : ''} · 이 서비스 VM ${h.count}대`}>
              <span>{shortHost(h.name)}</span>{(h.state === 'down' || h.state === 'stale' || h.maint) && <small>{h.maint ? '유지보수' : STATE_LABEL[h.state]}</small>}
            </button>
          ))}
          {vmRoles.map((r) => (
            <React.Fragment key={r.label}>
              <div className="svc-pl-role" title={`${r.label} — VM ${r.vms.length}대`}><b>{r.label}</b><span className="muted">{r.vms.length}</span></div>
              {cols.map((h) => {
                const vms = cell.get(`${r.label}|${h.key}`) || [];
                const hot = vms.some((v) => h.concentrated.includes(v.role));
                return (
                  <div key={h.key} className={`svc-pl-cell ${hot ? 'hot' : ''} ${isOn(h) ? 'on' : ''} ${h.tone === 'bad' ? 'down' : ''}`} title={hot ? `${shortHost(h.name)} 에 같은 역할 VM 이 몰려 있습니다` : undefined}>
                    {vms.map((v) => <a key={v.key} href={`#/compute/vm?vc=${v.vcenterId}&key=${encodeURIComponent(v.key)}`} className={`svc-pl-vm t-${v.tone}`} title={`${v.name}${v.power !== 'on' ? ' · 꺼짐' : ''}`} aria-label={v.name} />)}
                  </div>
                );
              })}
            </React.Fragment>
          ))}
        </div>
      </div>
      {(devices > 0 || unplaced > 0) && <p className="muted small" style={{ margin: '4px 0 0' }}>{[devices > 0 && `물리 장비 ${devices}대는 호스트가 없어 아래 목록에만 있습니다`, unplaced > 0 && `호스트를 모르는 VM ${unplaced}대는 빠졌습니다`].filter(Boolean).join(' · ')}.</p>}
    </div>
  );
}

function ServiceDetail({ id, view, onView, onBack }) {
  const sub = SVC_VIEWS.some(([k]) => k === view) ? view : 'map';
  const [d, err, reload] = useLoad(`/api/services/${id}`);
  const [focus, setFocus] = useState(null); // { kind: 'host'|'ds', key }
  const [editing, setEditing] = useState(false);
  const [sure, setSure] = useState(false);
  const [actErr, setActErr] = useState(null);
  const s = d?.service;
  const lit = useMemo(() => {
    if (!focus || !s) return null;
    const on = new Set();
    for (const r of s.roles) for (const v of r.vms) {
      if (focus.kind === 'host' ? `${v.vcenterId}|${v.host}` === focus.key : (v.dsKeys || []).some((k) => `${v.vcenterId}|${k}` === focus.key)) on.add(`${v.vcenterId}|${v.key}`);
    }
    return on;
  }, [focus, s]);
  if (err) return <><button type="button" className="link-btn" onClick={onBack}>← 서비스 목록</button><ErrorBox error={err} /></>;
  if (!s) return <div className="muted">불러오는 중…</div>;
  const remove = async () => {
    try { await del(`/api/services/${id}`); onBack(); } catch (x) { setActErr(x); }
  };
  const pick = (kind, key) => setFocus(focus && focus.kind === kind && focus.key === key ? null : { kind, key });
  const memberCount = s.counts.vms + s.counts.devices;
  return (
    <>
      <button type="button" className="link-btn" onClick={onBack}>← 서비스 목록</button>
      {editing && (
        <ServiceForm initial={{ id: s.id, corpId: s.corpId, name: s.name, key: s.key, tier: s.tier, owner: s.owner, note: s.note, patterns: s.patterns, pinNames: d.pins.filter((p) => p.present).map((p) => p.name), dependsOn: (s.dependsOn || []).map((x) => x.id), alertLevel: s.alertLevel, sloTarget: s.sloTarget, sloDays: s.sloDays }}
          writable={[]} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); }} />
      )}
      <section className="card svc-detail">
        <div className="svc-dhead">
          <span className={`svc-dot big s-${s.status}`} aria-hidden="true" />
          <h3>{s.name}</h3>
          <span className={`svc-tier t${s.tier}`}>{s.tierText}</span>
          <span className="muted small">{s.corpCode}{s.owner && ` · 담당 ${s.owner}`}{s.where.length > 0 && ` · ${s.where.join(' · ')}`}</span>
          <span className={`badge ${s.alertOpen ? 'bad' : ''}`} title={s.alertOpen ? `알림 열림 — ${new Date(s.alertOpen).toLocaleString('ko-KR')} 부터` : '서비스 상태 알림 기준(고치기에서 바꿈)'}>알림 {ALERT_TEXT[s.alertLevel] || '끔'}{s.alertOpen ? ' · 열림' : ''}</span>
          {s.maint && <span className="badge maint" title={maintTitle(s.maint)}>점검 중 · {untilText(s.maint.until)}까지</span>}
          <span className="grow" />
          {d.canWrite && !editing && <button type="button" onClick={() => setEditing(true)}>고치기</button>}
          {d.canWrite && (sure
            ? <><button type="button" className="danger" onClick={remove}>정말 지우기</button><button type="button" onClick={() => setSure(false)}>취소</button></>
            : <button type="button" onClick={() => setSure(true)}>지우기</button>)}
        </div>
        <ErrorBox error={actErr} />
        {s.note && <p className="muted small" style={{ marginTop: 0 }}>{s.note}</p>}
        <div className="svc-kpis small">
          <span><b>{n0(s.counts.vms)}</b> VM (켜짐 {n0(s.counts.vmsOn)})</span>
          <span><b>{n0(s.counts.devices)}</b> 물리 장비</span>
          <span><b>{n0(s.counts.hosts)}</b> 호스트</span>
          <span>켜진 VM vCPU <b>{n0(s.resources.vcpuOn)}</b> · 메모리 <b>{n0(s.resources.memGbOn)}</b>GB</span>
          {(s.resources.cpuUsePct != null || s.resources.memUsePct != null) && (
            <span title={`켜진 VM 중 표본 있는 ${s.resources.usageSampled}대의 마지막 표본, vCPU·설정 메모리 가중`}>지금 사용 CPU <b>{s.resources.cpuUsePct ?? '—'}</b>{s.resources.cpuUsePct != null && '%'} · 메모리 <b>{s.resources.memUsePct ?? '—'}</b>{s.resources.memUsePct != null && '%'}</span>
          )}
        </div>
        {(s.dependsOn?.length > 0 || s.usedBy?.length > 0) && (
          <div className="svc-rel small">
            {s.dependsOn.length > 0 && <span><span className="muted">쓰는 서비스</span> {s.dependsOn.map((x) => <RelChip key={x.id} x={x} />)}</span>}
            {s.usedBy.length > 0 && <span><span className="muted">이 서비스를 쓰는 서비스</span> {s.usedBy.map((x) => <RelChip key={x.id} x={x} />)}</span>}
          </div>
        )}
        {s.insights.map((x, i) => <div key={i} className={`svc-insight l-${x.level}`}><span className="svc-ins-tag">{x.level === 'bad' ? '문제' : x.level === 'warn' ? '주의' : '참고'}</span><span>{x.text}</span></div>)}
        {!s.insights.length && <div className="svc-insight l-ok"><span className="svc-ins-tag">정상</span><span>쏠림·장애·저장소 모두 이상 없습니다.</span></div>}
        <div className="tabs svc-views" role="tablist" aria-label="서비스 보기">
          {SVC_VIEWS.map(([k, t]) => {
            const note = k === 'avail' ? (s.maint ? '점검 중' : s.slo?.status === 'breached' ? '목표 미달' : s.slo?.status === 'at_risk' ? '예산 위험' : s.slo ? `${s.slo.availability ?? '—'}%` : '')
              : k === 'res' ? (d.usage ? [d.usage.totals.under && `모자람 ${d.usage.totals.under}`, d.usage.totals.over && `줄일 ${d.usage.totals.over}`].filter(Boolean).join(' · ') : '')
                : k === 'chg' ? (d.changes?.total ? `${d.changes.total}` : '') : `${n0(memberCount)}`;
            const hot = (k === 'avail' && (s.slo?.status === 'breached' || s.slo?.status === 'at_risk' || s.maint)) || (k === 'res' && d.usage?.totals.under > 0);
            return (
              <button key={k} type="button" role="tab" aria-selected={sub === k} className={sub === k ? 'on' : ''} onClick={() => onView(k === 'map' ? null : k)}>
                {t}{note && <span className={`count ${hot ? 'hot' : ''}`}>{note}</span>}
              </button>
            );
          })}
        </div>
        {sub === 'avail' && (
          <>
            {d.maintenance && <MaintBox s={s} m={d.maintenance} canWrite={d.canWrite} onChanged={reload} />}
            {s.slo ? <SloBox slo={s.slo} /> : <p className="muted small" style={{ margin: '0 0 8px' }}>가용성 목표가 없습니다{d.canWrite ? ' — ‘고치기’ 에서 정하면 상태 기록으로 오류 예산을 셉니다' : ''}.</p>}
            <StatusHistory id={s.id} />
          </>
        )}
        {sub === 'res' && (
          <>
            <SizeTrend id={s.id} />
            {d.usage ? <UsageBox u={d.usage} /> : <p className="muted small">켜진 구성원 VM 의 사용률 표본이 아직 없습니다(엣지 0.10.0 이상이 보냄).</p>}
            <ScaleBox id={s.id} />
          </>
        )}
        {sub === 'chg' && (d.changes ? <ChangesBox c={d.changes} /> : <p className="muted small">VM 변경 기록이 없습니다(VM 목록을 두 번 이상 받아야 비교합니다).</p>)}
        {sub === 'map' && d.spread?.length > 0 && <SpreadBox plans={d.spread} corpId={s.corpId} />}
        {sub === 'map' && focus && <div className="svc-focus small">밝게 보는 중: <b>{focus.kind === 'host' ? s.hosts.find((h) => h.key === focus.key)?.name : s.datastores.find((x) => x.focusKey === focus.key)?.name}</b> <button type="button" className="link-btn" onClick={() => setFocus(null)}>모두 보기</button></div>}
        {sub === 'map' && <Placement s={s} focus={focus} onPick={pick} />}
        {sub === 'map' && <div className="svc-lanes">
          <div className="svc-lane">
            <h4>구성원 {n0(memberCount)} <span className="muted">— 역할별</span></h4>
            {s.roles.map((r) => (
              <div key={`${r.kind}:${r.label}`} className="svc-role">
                <div className="svc-role-h"><b>{r.label}</b> <span className="muted">{r.kind === 'vm' ? `VM ${r.vms.length}` : `${r.devices.length}대`}</span></div>
                <div className="svc-members">
                  {r.vms.map((v) => {
                    const dim = lit && !lit.has(`${v.vcenterId}|${v.key}`);
                    return (
                      <div key={`${v.vcenterId}|${v.key}`} className={`svc-mem ${dim ? 'dim' : ''} ${lit && !dim ? 'lit' : ''}`} title={`${v.name} · ${v.vcenter}${v.flags.length ? ` · ${v.flags.join(', ')}` : ''}`}>
                        <span className="svc-mem-n"><i className={`m-vm t-${v.tone}`} aria-hidden="true" /><a href={`#/compute/vm?vc=${v.vcenterId}&key=${encodeURIComponent(v.key)}`}>{v.name}</a>{v.pinned && <span className="badge">지정</span>}</span>
                        <span className="muted">{memberSub(v)}</span>
                      </div>
                    );
                  })}
                  {r.devices.map((x) => (
                    <a key={x.id} href={`#/corps/${s.corpId}/devices/${x.id}`} className={`svc-mem ${lit ? 'dim' : ''}`}>
                      <span className="svc-mem-n"><i className={`m-dev t-${x.tone}`} aria-hidden="true" /><span>{x.name}</span></span>
                      <span className="muted">{label(x.type)} · {STATE_LABEL[x.state] || x.state}{x.hwHealth && x.hwHealth !== 'ok' ? ` · 하드웨어 ${x.hwHealth === 'critical' ? '위험' : '경고'}` : ''}</span>
                    </a>
                  ))}
                </div>
              </div>
            ))}
            {!s.roles.length && <p className="muted small">구성원이 없습니다.</p>}
          </div>
          <div className="svc-lane">
            <h4>실행 위치 <span className="muted">— 누르면 그 위 구성원만 밝게</span></h4>
            {s.hosts.length ? s.hosts.map((h) => (
              <button key={h.key} type="button" className={`svc-host ${focus?.kind === 'host' && focus.key === h.key ? 'on' : ''}`} aria-pressed={focus?.kind === 'host' && focus.key === h.key} onClick={() => pick('host', h.key)}>
                <i className={`m-dev t-${h.tone}`} aria-hidden="true" />
                <span className="grow svc-host-n"><b>{h.name}</b><span className="muted small">{[h.cluster, h.state !== 'up' ? STATE_LABEL[h.state] : null, h.maint ? '유지보수' : null, h.cpu !== null ? `CPU ${Math.round(h.cpu)}%` : null].filter(Boolean).join(' · ')}</span>
                  {h.concentrated.length > 0 && <span className="svc-hot small">몰림: {h.concentrated.map((x) => x.split(/[-_.]/).pop()).join(', ')}</span>}</span>
                <span className="svc-host-c"><b>{h.count}</b><span className="muted small">대</span></span>
              </button>
            )) : <p className="muted small">VM 이 놓인 호스트가 없습니다(물리 장비만 있거나 VM 목록이 없음).</p>}
          </div>
          <div className="svc-lane">
            <h4>저장소 <span className="muted">— 구성원 VM 이 쓰는 데이터스토어</span></h4>
            {!s.dsKnown ? <p className="muted small">VM 이 쓰는 데이터스토어는 엣지 0.9.0 이상이 VM 목록에 실어 보냅니다.</p>
              : s.datastores.map((x) => (
                <button key={x.focusKey} type="button" className={`svc-ds ${focus?.kind === 'ds' && focus.key === x.focusKey ? 'on' : ''}`} aria-pressed={focus?.kind === 'ds' && focus.key === x.focusKey} onClick={() => pick('ds', x.focusKey)}>
                  <span className="svc-ds-h"><b>{x.name}</b><span className={`small ${x.tone === 'warn' || x.tone === 'bad' ? 'warn-text-inline' : 'muted'}`}>{x.accessible === false ? '접근 불가' : pctText(x.usedPct)}</span></span>
                  <span className="cmp-bar"><span style={{ width: `${Math.min(100, x.usedPct ?? 0)}%` }} className={x.tone === 'warn' || x.tone === 'bad' ? 'hot' : ''} /></span>
                  <span className="muted small">VM {x.count}대{x.capacityGb !== null ? ` · ${n0(Math.round(x.capacityGb))}GB` : ''}</span>
                </button>
              ))}
          </div>
        </div>}
      </section>
      {sub === 'map' && <section className="card">
        <h3 style={{ marginTop: 0 }}>소속 규칙</h3>
        <dl className="cmp-dl">
          <dt>VM 이름 패턴</dt><dd>{s.patterns.length ? s.patterns.map((p) => <code key={p} className="svc-code">{p}</code>) : <span className="muted">없음</span>}</dd>
          <dt>장비 태그</dt><dd><code className="svc-code">service:{s.key}</code> <span className="muted small">(역할은 role:값)</span></dd>
          <dt>직접 지정</dt><dd>{d.pins.length ? d.pins.map((p) => <span key={p.name} className={`badge ${p.present ? '' : 'warn'}`} title={p.present ? '' : '지금 VM 목록에 없음 — 고치기에서 저장하면 빠집니다'}>{p.name}{!p.present && ' (없음)'}</span>) : <span className="muted">없음</span>}</dd>
        </dl>
      </section>}
    </>
  );
}
