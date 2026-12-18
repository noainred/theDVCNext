import React from 'react';
import VmList from '../components/VmList.jsx';

/** 가상 머신 — 볼 수 있는 모든 법인의 VM(엣지가 vCenter 에서 읽어 보낸 목록). 현황 카드·빠른 찾기에서 들어온다. */
export default function VmsPage({ corps, query }) {
  const corpId = query.get('corpId') || '';
  const go = (v) => { window.location.hash = v ? `#/vms?corpId=${v}` : '#/vms'; };
  return (
    <>
      <div className="head">
        <div>
          <h2>가상 머신</h2>
          <p className="sub">vCenter 에서 읽은 VM 목록과 운영 점검 항목(오래된 스냅숏·Tools·오래 꺼짐·경보)입니다.</p>
        </div>
        <div className="actions">
          <select value={corpId} onChange={(e) => go(e.target.value)} aria-label="법인">
            <option value="">모든 법인</option>
            {corps.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select>
        </div>
      </div>
      <VmList key={`${corpId}-${query.get('flag') || ''}-${query.get('q') || ''}`} corpId={corpId} showCorp={!corpId} initialFlag={query.get('flag') || ''} initialQ={query.get('q') || ''} />
    </>
  );
}
