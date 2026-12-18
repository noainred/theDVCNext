import React, { useEffect, useState } from 'react';
import { get } from '../../api.js';
import { Card } from '../../components/ui.jsx';
import { ago } from '../../components/health.jsx';
import Table from '../../components/Table.jsx';

const SEV = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const TONE = (s) => (s <= 2 ? 'bad' : s <= 4 ? 'warn' : '');
const RANGES = [[24, '24시간'], [168, '7일'], [720, '30일']];

/** syslog 요약 — 엣지가 보낸 심각도별 수와 패턴(숫자·주소는 가림). 받은 적이 없으면 카드를 그리지 않는다. */
export default function DeviceLogs({ corpId, deviceId }) {
  const [hours, setHours] = useState(24);
  const [d, setD] = useState(null);
  useEffect(() => {
    let alive = true;
    get(`/api/corps/${corpId}/devices/${deviceId}/logs?hours=${hours}`).then((x) => alive && setD(x), () => alive && setD(null));
    return () => { alive = false; };
  }, [corpId, deviceId, hours]);
  if (!d || (!d.patterns.length && hours === 24 && !Object.values(d.totals).some(Boolean))) return null;
  const t = d.totals;
  return (
    <Card title="로그(syslog 요약)" actions={<span className="seg">{RANGES.map(([h, l]) => <button key={h} className={h === hours ? 'on' : ''} onClick={() => setHours(h)}>{l}</button>)}</span>}>
      <p className="muted small">엣지가 받은 syslog 의 심각도별 수와 패턴입니다. 원문은 법인 밖으로 나오지 않고, 패턴의 숫자·주소는 * 로 가렸습니다.</p>
      <div className="kv-row">
        <span>심각 <b className={t.crit ? 'warn-fact' : ''}>{t.crit}</b></span><span>오류 <b>{t.err}</b></span><span>경고 <b>{t.warn}</b></span><span>그 밖 <b>{t.other}</b></span>
      </div>
      <Table rows={d.patterns} rowKey={(p) => `${p.severity}|${p.pattern}`} limit={20} empty="이 기간에 받은 패턴이 없습니다."
        columns={[
          { key: 'severity', title: '심각도', render: (p) => <span className={`badge ${TONE(p.severity)}`}>{SEV[p.severity]}</span> },
          { key: 'pattern', title: '패턴', render: (p) => <span className="mono">{p.pattern}</span> },
          { key: 'count', title: '누적 수' },
          { key: 'lastAt', title: '마지막', render: (p) => ago(p.lastAt) },
        ]} />
    </Card>
  );
}
