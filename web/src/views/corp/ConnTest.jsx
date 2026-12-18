import React, { useCallback, useEffect, useRef, useState } from 'react';
import { get, post } from '../../api.js';
import { ErrorBox, Card } from '../../components/ui.jsx';

const STEP_KO = { address: '주소', dns: 'DNS', tcp: 'TCP 연결', tls: 'TLS', login: '수집 로그인', agent: '엣지' };
const STATUS = { ok: ['정상', 'good'], warn: ['주의', 'warn'], fail: ['실패', 'bad'], skip: ['건너뜀', ''] };
const CAUSE_KO = { config: '설정 없음', dns: '이름 풀이 실패', refused: '연결 거부', timeout: '응답 없음', network: '경로 없음', tls: 'TLS·인증서', auth: '인증 실패', permission: '권한 부족', other: '기타' };
const HINT = {
  config: '장비의 관리 주소(또는 자격증명 파일의 url)를 확인하세요.',
  dns: '엣지 서버에서 이 이름이 풀리는지(DNS 서버·hosts) 확인하세요.',
  refused: '장비에 그 포트의 서비스가 켜져 있는지, 포트 번호가 맞는지 확인하세요.',
  timeout: '방화벽·라우팅에서 엣지 → 장비 경로가 막혀 있지 않은지 확인하세요.',
  network: '엣지 서버에서 장비 대역으로 가는 경로(라우팅)가 있는지 확인하세요.',
  tls: '인증서 만료·신뢰(caFile 지정) 여부를 확인하세요.',
  auth: '엣지 자격증명 파일의 계정·비밀번호를 확인하세요. 잠금을 피하려고 자동 재시도는 하지 않습니다.',
  permission: '로그인은 됐지만 계정 권한이 부족합니다 — 읽기 권한(예: vCenter Read-only 역할)을 확인하세요.',
};
const STATE_KO = { pending: '엣지가 가져가기를 기다리는 중', running: '엣지에서 시험 중', expired: '10분 안에 결과가 오지 않았습니다 — 이 법인 엣지가 켜져 있는지 확인하세요' };

/** 수집 연결 시험 — 법인 엣지가 장비까지 단계별로(주소·DNS·TCP·TLS·로그인) 시험한 결과. */
export default function ConnTest({ corpId, deviceId, canManage }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const url = `/api/corps/${corpId}/devices/${deviceId}/conn-tests`;
  const load = useCallback(() => { const my = ++seq.current; return get(url).then((x) => { if (my === seq.current) setRows(x); }, setError); }, [url]);
  useEffect(() => { load(); }, [load]);
  const open = rows?.[0] && (rows[0].state === 'pending' || rows[0].state === 'running');
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(load, 3000); // 진행 중일 때만, 끝나면 멈춘다
    return () => clearInterval(timer);
  }, [open, load]);
  const start = async () => {
    setError(null); setBusy(true);
    try { await post(url, {}); await load(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const last = rows?.[0];
  return (
    <Card title="수집 연결 시험" actions={canManage ? <button onClick={start} disabled={busy || open}>{open ? '시험 중…' : '연결 시험'}</button> : null}>
      <ErrorBox error={error} />
      <p className="muted small">이 법인 엣지가 장비까지 주소 → DNS → TCP → TLS → 수집 로그인(엣지 자격증명 파일에 있을 때) 순서로 시험합니다. 중앙에는 단계별 요약만 옵니다.</p>
      {rows && !last && <div className="muted">아직 시험한 적이 없습니다.</div>}
      {last && last.state !== 'done' && <div className={last.state === 'expired' ? 'warn-text' : 'muted'}>{STATE_KO[last.state]}</div>}
      {last && last.state === 'done' && (
        <>
          <div style={{ margin: '6px 0' }}>
            {last.cause ? <span className="badge bad">원인: {CAUSE_KO[last.cause] || last.cause}</span> : <span className="badge good">연결 정상</span>}
            <span className="muted small"> {new Date(last.finishedAt).toLocaleString('ko-KR')} · 엣지 {last.agent || '—'} · 요청 {last.requestedBy || '—'}</span>
          </div>
          {last.cause && HINT[last.cause] && <p className="small warn-fact">{HINT[last.cause]}</p>}
          <ol className="steps small conn-steps">
            {last.steps.map((st, i) => (
              <li key={i}><span className={`badge ${STATUS[st.status]?.[1] || ''}`}>{STATUS[st.status]?.[0] || st.status}</span> <b>{STEP_KO[st.step] || st.step}</b> {st.detail}{st.ms !== null ? <span className="muted"> · {st.ms}ms</span> : null}</li>
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}
