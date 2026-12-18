import React from 'react';
import { eventValueText, post, fmtTime, label } from '../api.js';
import Table from './Table.jsx';
import { ago } from './health.jsx';

const dur = (from, to) => {
  const s = Math.max(0, Math.round(((to || Date.now()) - from) / 1000));
  if (s < 60) return '1분 미만';
  if (s < 3600) return `${Math.round(s / 60)}분`;
  if (s < 86400) return `${Math.round(s / 360) / 10}시간`;
  return `${Math.round(s / 8640) / 10}일`;
};

/**
 * 이벤트 표 — 법인 열(showCorp)·장비 열(showDevice)은 쓰는 화면에 따라 켠다.
 * canAck(e) 가 참인 열린 이벤트에는 확인 버튼을 단다.
 */
export default function EventsTable({ rows, showCorp = false, showDevice = true, canAck, onChange, limit = 0, empty = '이벤트가 없습니다.' }) {
  const ack = async (e) => {
    try { await post(`/api/corps/${e.corpId}/events/${e.id}/ack`); onChange?.(); } catch (err) { window.alert(err.message); }
  };
  return (
    <Table
      rows={rows}
      limit={limit}
      empty={empty}
      columns={[
        ...(showCorp ? [{ key: 'corpCode', title: '법인', render: (e) => <a href={`#/corps/${e.corpId}`}>{e.corpCode}</a> }] : []),
        ...(showDevice ? [{ key: 'deviceName', title: '장비', render: (e) => <a href={`#/corps/${e.corpId}/devices/${e.deviceId}`}>{e.deviceName}</a> }] : []),
        ...(showDevice ? [{ key: 'deviceType', title: '종류', render: (e) => label(e.deviceType) }] : []),
        { key: 'kindLabel', title: '이벤트', render: (e) => <><a href={`#/corps/${e.corpId}/events/${e.id}`} title="대응 가이드" className="badge-link"><span className={`badge ${e.kind === 'down' || (e.kind === 'hardware' && e.detail.startsWith('심각')) ? 'bad' : 'warn'}`}>{e.kindLabel}</span></a>{e.muted && <span className="badge" title="점검 시간(무음) — 알림을 보내지 않음" style={{ marginLeft: 4 }}>무음</span>}{e.flapping && <span className="badge warn" title="짧은 시간에 같은 이벤트가 반복돼 알림을 멈춘 이벤트" style={{ marginLeft: 4 }}>플래핑</span>}{e.suppressedBy && <span className="badge" title={`상위 장비 ${e.suppressedBy.deviceName || ''} 장애 중에 열린 이벤트 — 기록만 하고 알림은 보내지 않음`} style={{ marginLeft: 4 }}>상위 장애{e.suppressedBy.deviceName ? ` · ${e.suppressedBy.deviceName}` : ''}</span>}</> },
        { key: 'startedAt', title: '발생', render: (e) => <span title={fmtTime(e.startedAt)}>{ago(e.startedAt)}</span> },
        { key: 'dur', title: '지속', sort: (e) => (e.endedAt || Date.now()) - e.startedAt, render: (e) => (e.open ? <b>{dur(e.startedAt)}{dur(e.startedAt) === '1분 미만' ? '' : '째'}</b> : `${dur(e.startedAt, e.endedAt)} (복구 ${fmtTime(e.endedAt)})`) },
        { key: 'value', title: '값', sort: (e) => e.value, render: (e) => eventValueText(e) },
        { key: 'detail', title: '내용' },
        { key: 'guide', title: '대응', nosort: true, render: (e) => <a href={`#/corps/${e.corpId}/events/${e.id}`}>가이드</a> },
        { key: 'incidentId', title: '사건', render: (e) => (e.incidentId ? <a href={`#/corps/${e.corpId}/incidents/${e.incidentId}`}>#{e.incidentId}</a> : '—') },
        {
          key: 'ack', title: '확인', sort: (e) => (e.ackedAt ? 1 : 0),
          render: (e) => (e.ackedAt ? <span className="muted" title={fmtTime(e.ackedAt)}>{e.ackedBy}</span>
            : e.open && canAck?.(e) ? <button onClick={() => ack(e)}>확인</button> : <span className="muted">—</span>),
        },
      ]}
    />
  );
}
