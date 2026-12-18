import React, { useEffect, useMemo, useState } from 'react';
import { get, label } from '../api.js';
import { ErrorBox, Card } from './ui.jsx';
import { HealthBadge } from './health.jsx';

const BAD = new Set(['down', 'stale']);
const SHOW = 20;

/**
 * 데이터센터 의존 트리 — 등록된 상위 장비 관계를 나무로. 관계에 들어 있는 장비만 보이고,
 * 노드마다 아래쪽 장애·보고 끊김 장비 수를 붙여 '어디서 번졌는지' 를 한눈에 본다.
 * 상위 장비가 다른 데이터센터에 있으면 그 이름을 뿌리 앞에 적는다.
 */
export default function DepTree({ corpId, dcId }) {
  const [devs, setDevs] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corpId}/devices`).then(setDevs, setError); }, [corpId]);

  const model = useMemo(() => {
    if (!devs) return null;
    const byId = new Map(devs.map((d) => [d.id, d]));
    const kids = new Map();
    for (const d of devs) if (d.upstreamId && byId.has(d.upstreamId)) (kids.get(d.upstreamId) || kids.set(d.upstreamId, []).get(d.upstreamId)).push(d);
    for (const list of kids.values()) list.sort((a, b) => Number(BAD.has(b.health?.state)) - Number(BAD.has(a.health?.state)) || a.name.localeCompare(b.name));
    const inDc = (d) => d.datacenterId === dcId;
    // 뿌리: 이 데이터센터 장비 중 상위가 없거나 다른 데이터센터에 있고, 이 데이터센터에 하위가 있는 것 + 상위가 다른 데이터센터인 단독 장비
    const roots = devs.filter((d) => inDc(d) && (!d.upstreamId || !byId.has(d.upstreamId) || !inDc(byId.get(d.upstreamId)))
      && ((kids.get(d.id) || []).some(inDc) || (d.upstreamId && byId.has(d.upstreamId))));
    const badBelow = new Map();
    const count = (d, seen) => {
      if (badBelow.has(d.id)) return badBelow.get(d.id);
      let n = 0;
      for (const k of kids.get(d.id) || []) { if (seen.has(k.id)) continue; seen.add(k.id); n += (BAD.has(k.health?.state) ? 1 : 0) + count(k, seen); }
      badBelow.set(d.id, n);
      return n;
    };
    for (const r of roots) count(r, new Set([r.id]));
    roots.sort((a, b) => (badBelow.get(b.id) || 0) - (badBelow.get(a.id) || 0) || a.name.localeCompare(b.name));
    const linked = devs.filter((d) => inDc(d) && (d.upstreamId || (kids.get(d.id) || []).length)).length;
    return { byId, kids, roots, badBelow, linked, total: devs.filter(inDc).length };
  }, [devs, dcId]);

  if (error) return <Card title="의존 트리"><ErrorBox error={error} /></Card>;
  if (!model) return <Card title="의존 트리"><div className="muted">불러오는 중…</div></Card>;
  return (
    <Card title={`의존 트리 — 관계 있는 장비 ${model.linked}/${model.total}대`}>
      {!model.roots.length
        ? <p className="muted">장비 수정이나 일괄 수정에서 ‘상위 장비’ 를 지정하면 여기에 의존 관계가 나무 모양으로 보입니다. 상위 장비가 장애인 동안 하위 장비 알림은 억제됩니다.</p>
        : (
          <ul className="deptree">
            {model.roots.map((r) => <Node key={r.id} d={r} m={model} corpId={corpId} dcId={dcId} depth={0} seen={new Set()} root />)}
          </ul>
        )}
    </Card>
  );
}

function Node({ d, m, corpId, dcId, depth, seen, root }) {
  const [open, setOpen] = useState(depth < 2);
  const [more, setMore] = useState(false);
  if (seen.has(d.id) || depth > 9) return null;
  const path = new Set(seen).add(d.id);
  const kids = m.kids.get(d.id) || [];
  const bad = m.badBelow.get(d.id) || 0;
  const up = root && d.upstreamId ? m.byId.get(d.upstreamId) : null;
  const shown = more ? kids : kids.slice(0, SHOW);
  return (
    <li>
      <div className="dt-row">
        {kids.length ? <button className="dt-tog" onClick={() => setOpen(!open)} aria-label={open ? '접기' : '펼치기'}>{open ? '▾' : '▸'}</button> : <span className="dt-tog" />}
        {up && <span className="muted small">{up.name}{up.datacenterId !== dcId ? '(다른 DC)' : ''} › </span>}
        <a href={`#/corps/${corpId}/devices/${d.id}`}>{d.name}</a>
        <span className="muted small">{label(d.type)}</span>
        <HealthBadge health={d.health} />
        {kids.length > 0 && <span className="muted small">하위 {kids.length}</span>}
        {bad > 0 && <span className="badge bad" title="이 장비 아래(하위 전체)에서 장애·보고 끊김인 장비 수">아래 이상 {bad}</span>}
      </div>
      {open && kids.length > 0 && (
        <ul>
          {shown.map((k) => <Node key={k.id} d={k} m={m} corpId={corpId} dcId={dcId} depth={depth + 1} seen={path} />)}
          {kids.length > SHOW && <li><button className="linkish" onClick={() => setMore(!more)}>{more ? '줄이기' : `외 ${kids.length - SHOW}대 더 보기`}</button></li>}
        </ul>
      )}
    </li>
  );
}
