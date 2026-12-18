import React, { useCallback, useEffect, useState } from 'react';
import { get, post } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card } from '../../components/ui.jsx';

const CONF = { high: ['확신 높음', 'good'], medium: ['확신 보통', 'warn'], low: ['확신 낮음', ''] };
const CONF_ORDER = { high: 0, medium: 1, low: 2 };
// 처음 선택 — 확신 높음이고 주의 문구가 없는 것만. 나머지는 사람이 보고 고른다.
const preselect = (s) => s.confidence === 'high' && !s.warning;

/** 정책 위반 수정 제안 — 포탈 안의 근거(관측값·이웃 장비·이름 규칙)로 만든 제안을 골라 승인하면 적용된다. */
export default function FixSuggestions({ corp, onApplied }) {
  const url = `/api/corps/${corp.id}/fix-suggestions`;
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const load = useCallback(() => get(url).then((x) => { setD(x); setSel(new Set(x.suggestions.filter(preselect).map((s) => s.key))); }, setError), [url]);
  useEffect(() => { load(); }, [load]);
  if (!d) return <Card title="수정 제안"><ErrorBox error={error} />{!error && <span className="muted">불러오는 중…</span>}</Card>;
  const toggle = (k) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const all = d.suggestions.length > 0 && sel.size === d.suggestions.length;
  const apply = async () => {
    setBusy(true); setError(null);
    try {
      const r = await post(`${url}/apply`, { keys: [...sel] });
      setResult(r); await load(); onApplied?.();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const actions = d.canApply && d.suggestions.length > 0 && (
    <button className="primary" disabled={busy || sel.size === 0} onClick={apply}>{busy ? '적용 중…' : `선택 ${sel.size}건 승인·적용`}</button>
  );
  return (
    <Card title={`수정 제안 ${d.suggestions.length}건`} actions={actions}>
      <ErrorBox error={error} />
      <p className="muted" style={{ marginTop: 0 }}>
        위반 장비 {d.violatingDevices}대 중 {d.coveredDevices}대에 제안이 있습니다. 근거는 포탈 안의 정보뿐입니다(Redfish 관측값 · 비슷한 장비들의 값 · 이름 규칙).
        {d.canApply ? ' 고른 것만 적용되고 변경 기록에 남습니다.' : ' 적용은 이 법인 관리자·운영자만 할 수 있습니다.'}
      </p>
      {result && (
        <div className="note">
          적용 {result.applied.length}대{result.skipped.length ? ` · 건너뜀 ${result.skipped.length}대` : ''}{result.stale ? ` · 그사이 바뀌어 없어진 제안 ${result.stale}건` : ''}
          {result.skipped.length > 0 && <ul>{result.skipped.map((x) => <li key={x.deviceId}>{x.deviceName}: {x.reason}</li>)}</ul>}
        </div>
      )}
      <Table
        rows={d.suggestions}
        rowKey={(s) => s.key}
        limit={20}
        empty={d.violatingDevices ? '근거가 충분한 제안이 없습니다 — 위반 장비는 직접 고쳐 주세요.' : '정책 위반 장비가 없습니다.'}
        columns={[
          ...(d.canApply ? [{
            key: 'pick', nosort: true,
            title: <input type="checkbox" aria-label="모두 선택" checked={all} onChange={() => setSel(all ? new Set() : new Set(d.suggestions.map((s) => s.key)))} />,
            render: (s) => <input type="checkbox" aria-label={`${s.deviceName} ${s.fieldLabel} 선택`} checked={sel.has(s.key)} onChange={() => toggle(s.key)} />,
          }] : []),
          { key: 'deviceName', title: '장비', render: (s) => <a href={`#/corps/${corp.id}/devices/${s.deviceId}`}>{s.deviceName}</a> },
          { key: 'datacenterCode', title: '데이터센터' },
          { key: 'fieldLabel', title: '항목' },
          { key: 'value', title: '제안 값', render: (s) => <>{s.current ? <><span className="muted">{s.current}</span> → </> : null}<b>{s.value}</b></> },
          { key: 'confidence', title: '확신', sort: (s) => CONF_ORDER[s.confidence], render: (s) => <span className={`badge ${CONF[s.confidence][1]}`}>{CONF[s.confidence][0]}</span> },
          { key: 'source', title: '근거', render: (s) => <>{s.source}{s.warning && <div className="warn-text">⚠ {s.warning}</div>}</> },
          { key: 'policyName', title: '정책' },
        ]}
      />
    </Card>
  );
}
