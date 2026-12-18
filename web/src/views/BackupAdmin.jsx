import React, { useCallback, useEffect, useState } from 'react';
import { get, put, post } from '../api.js';
import { ErrorBox, Card, Field } from '../components/ui.jsx';
import Table from '../components/Table.jsx';

const size = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const when = (t) => new Date(t).toLocaleString('ko-KR');

/** DB 백업 — 서버 안에 스냅샷을 남긴다. 내려받기는 없다(비밀번호 해시·암호문이 들어 있다). 복원은 서버 콘솔에서. */
export default function BackupAdmin() {
  const [d, setD] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get('/api/backups').then((x) => { setD(x); setForm(x.settings); }, setError), []);
  useEffect(() => { load(); }, [load]);
  if (!d || !form) return <ErrorBox error={error} />;
  const save = async () => {
    setError(null); setMsg(null); setBusy(true);
    try { await put('/api/settings/backup', { enabled: form.enabled, intervalHours: Number(form.intervalHours), keep: Number(form.keep) }); setMsg('저장했습니다.'); await load(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const now = async () => {
    setError(null); setMsg(null); setBusy(true);
    try { const r = await post('/api/backups', {}); setMsg(`백업했습니다: ${r.name} (${size(r.size)}, ${r.ms}ms)`); await load(); } catch (e) { setError(e); } finally { setBusy(false); }
  };
  return (
    <>
      <h2>DB 백업</h2>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {d.last && !d.last.ok && <div className="note bad-note">마지막 백업이 실패했습니다({when(d.last.at)}): {d.last.error}</div>}
      <Card title="자동 백업">
        <p className="muted">서버가 쓰는 중에도 일관된 스냅샷을 만들고 무결성 검사를 통과한 것만 남깁니다. 위치: <b>{d.dir || '정해지지 않음'}</b></p>
        <label className="inline-check"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> 자동 백업 켜기</label>
        <div className="form" style={{ marginTop: 10, maxWidth: 420 }}>
          <Field label="주기(시간)"><input type="number" min="1" max="168" value={form.intervalHours} onChange={(e) => setForm({ ...form, intervalHours: e.target.value })} /></Field>
          <Field label="보관 개수"><input type="number" min="1" max="90" value={form.keep} onChange={(e) => setForm({ ...form, keep: e.target.value })} /></Field>
        </div>
        <div className="actions" style={{ marginTop: 10 }}>
          <button className="primary" onClick={save} disabled={busy}>저장</button>
          <button onClick={now} disabled={busy || !d.dir}>지금 백업</button>
        </div>
      </Card>
      <Card title={`백업 파일 ${d.files.length}개`}>
        <Table rows={d.files} rowKey={(r) => r.name} empty="아직 백업이 없습니다."
          columns={[
            { key: 'name', title: '파일' },
            { key: 'at', title: '만든 시각', render: (r) => when(r.at) },
            { key: 'size', title: '크기', render: (r) => size(r.size) },
          ]} />
      </Card>
      <Card title="복원 방법">
        <ol className="steps small">
          <li>서버를 멈춥니다.</li>
          <li>서버 콘솔에서 <b>DB_FILE=(DB 경로) node server/scripts/restore.js (백업 파일)</b> 을 실행합니다. 파일 검사를 먼저 하고, 지금 DB 는 옆에 before-restore 이름으로 남깁니다.</li>
          <li>서버를 다시 시작합니다.</li>
        </ol>
        <p className="small warn-fact">OTP·웹훅 주소·벤더 자격증명은 암호화돼 있어, 백업을 만든 서버와 같은 키(DVC_SECRET_KEY 또는 DB 옆 secret.key)가 있어야 풀립니다. 키는 백업에 들어 있지 않으니 따로 보관하세요.</p>
      </Card>
    </>
  );
}
