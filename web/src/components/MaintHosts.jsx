import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import { ago } from './health.jsx';
import { Card } from './ui.jsx';
import Table from './Table.jsx';

// vCenter 유지보수 모드 호스트 — 용량 화면 카드. 유지보수 모드 호스트는 클러스터 여유(N+1)에서 빠지므로, 잊힌 호스트를 찾게 오래된 것부터 보인다.
// 일수는 포탈이 처음 본 때부터다(vCenter 속성에는 들어간 시각이 없다).
const CL = { over: ['bad', 'N+1 부족'], tight: ['warn', '빠듯함'], single: ['warn', '1대만 일함'], ok: ['good', '여유'] };
const STATE = { up: ['good', '응답'], down: ['bad', '응답 없음'], unknown: ['', '모름'] };

/** 유지보수 모드 호스트 표 — 용량 화면 카드와 질문 답이 같이 쓴다. */
export function MaintTable({ rows, limit = 50 }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={limit} empty="유지보수 모드 호스트가 없습니다." columns={[
      { key: 'name', title: '호스트', render: (r) => <><a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}><b>{r.name}</b></a> <span className="muted small">{r.corpCode}{r.datacenterCode ? ` › ${r.datacenterCode}` : ''}</span></> },
      { key: 'days', title: '유지보수 모드', sort: (r) => -r.since, render: (r) => <span title={`처음 본 시각 ${fmtTime(r.since)}`}>{r.days ? `${r.days}일째` : '오늘'}{r.long && <span className="badge warn" style={{ marginLeft: 6 }}>오래됨</span>}</span> },
      { key: 'cluster', title: '클러스터', sort: (r) => r.cluster?.name || '', render: (r) => (r.cluster ? <>{r.cluster.name} {CL[r.cluster.status] && <span className={`badge ${CL[r.cluster.status][0]}`}>{CL[r.cluster.status][1]}</span>}</> : <span className="muted">—</span>) },
      { key: 'state', title: '상태', render: (r) => <span className={`badge ${(STATE[r.state] || STATE.unknown)[0]}`}>{(STATE[r.state] || STATE.unknown)[1]}</span> },
      { key: 'muted', title: '알림', render: (r) => (r.muted ? <span className="muted small" title={`마지막 보고 ${ago(r.seenAt)}`}>무음</span> : <span className="small">보냄</span>) },
    ]} />
  );
}

export function MaintHosts({ corpId = '' }) {
  const [d, setD] = useState(null);
  useEffect(() => { setD(null); get(`/api/capacity/maintenance${corpId ? `?corpId=${corpId}` : ''}`).then(setD, () => setD(false)); }, [corpId]);
  if (d === false) return null;
  const long = d ? d.rows.filter((r) => r.long).length : 0;
  return (
    <Card title={d ? `vCenter 유지보수 모드 호스트 ${d.rows.length}대${long ? ` — ${d.longDays}일 넘음 ${long}대` : ''}` : 'vCenter 유지보수 모드 호스트'}>
      {!d ? <div className="muted">불러오는 중…</div> : !d.rows.length ? <p className="muted" style={{ margin: 0 }}>지금 유지보수 모드인 ESXi 호스트가 없습니다(엣지 0.7.0 부터 보고).</p> : (
        <MaintTable rows={d.rows} />
      )}
      {d && (
        <p className="muted small" style={{ margin: '6px 0 0' }}>
          일수는 포탈이 처음 본 때부터 셉니다. {d.muting ? '유지보수 모드인 동안 그 호스트 알림은 보내지 않습니다(이벤트는 남김).' : '유지보수 모드여도 알림을 보냅니다(설정에서 무음을 껐음).'} 기준 일수·무음은 정책 › 알림에서 중앙 관리자가 바꿉니다.
        </p>
      )}
    </Card>
  );
}
