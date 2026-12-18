import React, { useEffect, useState } from 'react';
import { get, post, fmtTime, label } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox, Field } from './ui.jsx';
import { ago } from './health.jsx';

const STATUS = { pending: ['대기', 'warn'], accepted: ['수락', 'good'], rejected: ['거절', 'bad'], cancelled: ['취소', ''] };
const Badge = ({ s }) => <span className={`badge ${STATUS[s][1]}`}>{STATUS[s][0]}</span>;

/** 장비 상세 — 다른 법인으로 이관 요청(보내는 법인 관리자·운영자). 대기 중이면 상태와 취소. */
export function TransferBox({ corp, device, onChange, open, setOpen }) {
  const [targets, setTargets] = useState(null);
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open && !targets) get('/api/transfer-targets').then((x) => setTargets(x.filter((c) => c.id !== corp.id)), setError); }, [open, targets, corp.id]);
  if (!device.canManage) return null;
  const run = async (fn) => { setBusy(true); setError(null); try { await fn(); setOpen(false); onChange(); } catch (e) { setError(e); } finally { setBusy(false); } };
  if (device.transfer) {
    return (
      <div className="note">
        {device.transfer.toCode} 법인으로 이관 요청 대기 중({ago(device.transfer.requestedAt)}). 받는 법인 관리자·운영자가 수락하면 옮겨집니다.{' '}
        <button disabled={busy} onClick={() => run(() => post(`/api/transfers/${device.transfer.id}/cancel`))}>요청 취소</button>
        <ErrorBox error={error} />
      </div>
    );
  }
  if (!open) return null;
  return (
    <Card title="다른 법인으로 이관">
      <p className="muted">받는 법인의 관리자·운영자가 수락해야 옮겨집니다. 옮겨지면 이 법인에서는 더 이상 보이지 않고, 지금 열린 이벤트는 닫힙니다.</p>
      <ErrorBox error={error} />
      <div className="form">
        <Field label="받는 법인">
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">고르세요</option>
            {(targets || []).map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
          </select>
        </Field>
        <Field label="메모(선택)"><input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
      <div className="actions">
        <button className="primary" disabled={!to || busy} onClick={() => run(() => post(`/api/corps/${corp.id}/devices/${device.id}/transfer`, { toCorpId: Number(to), note }))}>이관 요청</button>
        <button onClick={() => setOpen(false)}>닫기</button>
      </div>
    </Card>
  );
}

/** 법인 운영 — 들어오는 요청(수락·거절), 나가는 요청(취소), 최근 30일 처리분. 아무것도 없으면 그리지 않는다. */
export function CorpTransfers({ corp }) {
  const [data, setData] = useState(null);
  const [dcs, setDcs] = useState([]);
  const [pick, setPick] = useState({});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => get(`/api/corps/${corp.id}/transfers`).then(setData, setError);
  useEffect(() => { load(); get(`/api/corps/${corp.id}/datacenters`).then(setDcs, () => setDcs([])); }, [corp.id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return error ? <ErrorBox error={error} /> : null;
  if (!data.incoming.length && !data.outgoing.length && !data.recent.length) return null;
  const act = async (url, body) => { setBusy(true); setError(null); try { await post(url, body); await load(); } catch (e) { setError(e); } finally { setBusy(false); } };
  const devCols = [
    { key: 'deviceName', title: '장비' },
    { key: 'deviceType', title: '종류', render: (r) => label(r.deviceType) },
    { key: 'deviceSerial', title: '시리얼', render: (r) => r.deviceSerial || '—' },
  ];
  return (
    <Card title="장비 이관">
      <ErrorBox error={error} />
      {data.incoming.length > 0 && (
        <>
          <h4 className="subh">받을 장비 {data.incoming.length}대</h4>
          {data.incoming.map((r) => (
            <div key={r.id} className="transfer-item">
              <div>
                <b>{r.deviceName}</b> <span className="muted">{label(r.deviceType)}{r.deviceSerial ? ` · 시리얼 ${r.deviceSerial}` : ''}</span>
                <div className="muted">{r.fromCorp.code} 법인 {r.requestedBy || ''} · <span title={fmtTime(r.requestedAt)}>{ago(r.requestedAt)}</span>{r.note ? ` · ${r.note}` : ''}</div>
              </div>
              {data.canManage ? (
                <div className="actions" style={{ flexWrap: 'wrap' }}>
                  <select value={pick[r.id] || ''} onChange={(e) => setPick({ ...pick, [r.id]: e.target.value })} aria-label="받을 데이터센터">
                    <option value="">받을 데이터센터</option>
                    {dcs.map((d) => <option key={d.id} value={d.id}>{d.code} · {d.name}</option>)}
                  </select>
                  <button className="primary" disabled={busy || !pick[r.id]} onClick={() => act(`/api/transfers/${r.id}/accept`, { datacenterId: Number(pick[r.id]) })}>수락</button>
                  <button disabled={busy} onClick={() => act(`/api/transfers/${r.id}/reject`)}>거절</button>
                </div>
              ) : <span className="muted">관리자·운영자만 처리할 수 있습니다</span>}
            </div>
          ))}
        </>
      )}
      {data.outgoing.length > 0 && (
        <>
          <h4 className="subh">보낸 요청 {data.outgoing.length}건(대기)</h4>
          <Table rows={data.outgoing} rowKey={(r) => r.id} columns={[
            { key: 'to', title: '받는 법인', sort: (r) => r.toCorp.code, render: (r) => r.toCorp.code },
            ...devCols,
            { key: 'requestedAt', title: '요청', render: (r) => <span title={fmtTime(r.requestedAt)}>{r.requestedBy || '—'} · {ago(r.requestedAt)}</span> },
            { key: 'act', title: '처리', nosort: true, render: (r) => (data.canManage ? <button disabled={busy} onClick={() => act(`/api/transfers/${r.id}/cancel`)}>취소</button> : '—') },
          ]} />
        </>
      )}
      {data.recent.length > 0 && (
        <>
          <h4 className="subh">최근 30일 처리</h4>
          <Table rows={data.recent} rowKey={(r) => r.id} limit={10} columns={[
            { key: 'status', title: '결과', render: (r) => <Badge s={r.status} /> },
            { key: 'dir', title: '방향', sort: (r) => `${r.fromCorp.code}${r.toCorp.code}`, render: (r) => `${r.fromCorp.code} → ${r.toCorp.code}` },
            { key: 'deviceName', title: '장비' },
            { key: 'decidedAt', title: '처리', render: (r) => <span title={fmtTime(r.decidedAt)}>{r.decidedBy || '—'} · {ago(r.decidedAt)}</span> },
          ]} />
        </>
      )}
    </Card>
  );
}
