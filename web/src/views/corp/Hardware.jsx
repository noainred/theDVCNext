import React from 'react';
import { fmtTime } from '../../api.js';
import { Card } from '../../components/ui.jsx';
import Table from '../../components/Table.jsx';
import { ago } from '../../components/health.jsx';

const HL = { ok: ['정상', 'good'], warning: ['경고', 'warn'], critical: ['심각', 'bad'] };
const KIND = { temp: '온도', fan: '팬', psu: '전원공급장치', drive: '디스크', controller: '스토리지 컨트롤러', cpu: '프로세서', memory: '메모리' };
const RANK = { critical: 0, warning: 1, ok: 2 };

export function HwBadge({ health }) {
  if (!health) return <span className="muted">—</span>;
  const [t, c] = HL[health];
  return <span className={`badge ${c}`}>{t}</span>;
}

/** 서버 하드웨어(Redfish) — 엣지가 BMC 에서 읽은 최신값. 이상 부속을 먼저 보인다. */
export default function Hardware({ hw }) {
  if (!hw) return null;
  const v = (x, u = '') => (x === null || x === undefined ? '—' : `${typeof x === 'number' ? Math.round(x * 10) / 10 : x}${u}`);
  const comps = [...hw.components].sort((a, b) => (RANK[a.health] ?? 3) - (RANK[b.health] ?? 3) || a.kind.localeCompare(b.kind));
  const bad = comps.filter((c) => c.health === 'warning' || c.health === 'critical').length;
  return (
    <Card title={`하드웨어 — ${bad ? `이상 ${bad}개` : '이상 없음'}`}>
      <div className="grid2">
        <dl className="kv">
          <dt>전체 상태</dt><dd><HwBadge health={hw.health} />{hw.partial && <span className="muted"> 일부 항목을 못 읽음</span>}</dd>
          <dt>전원</dt><dd>{v(hw.powerState)}</dd>
          <dt>소비 전력</dt><dd>{v(hw.powerWatts, ' W')}</dd>
          <dt>최고 온도</dt><dd>{v(hw.maxTempC, ' °C')}</dd>
          <dt>관측 시각</dt><dd><span title={fmtTime(hw.observedAt)}>{ago(hw.observedAt)}</span></dd>
        </dl>
        <dl className="kv">
          <dt>제조사 · 모델</dt><dd>{[hw.manufacturer, hw.model].filter(Boolean).join(' · ') || '—'}</dd>
          <dt>시리얼</dt><dd>{v(hw.serial)}</dd>
          <dt>CPU · 메모리</dt><dd>{v(hw.cpuCount, '소켓')} · {v(hw.memoryGiB, ' GiB')}</dd>
          <dt>BIOS</dt><dd>{v(hw.bios)}</dd>
          <dt>BMC 펌웨어</dt><dd>{v(hw.bmcFirmware)}</dd>
        </dl>
      </div>
      <div style={{ marginTop: 12 }}>
        <Table
          rowKey={(c) => `${c.kind}-${c.name}`}
          rows={comps}
          limit={15}
          empty="부속 정보가 없습니다."
          columns={[
            { key: 'health', title: '상태', sort: (c) => RANK[c.health] ?? 3, render: (c) => <HwBadge health={c.health} /> },
            { key: 'kind', title: '종류', sort: (c) => KIND[c.kind] || c.kind, render: (c) => KIND[c.kind] || c.kind },
            { key: 'name', title: '이름' },
            { key: 'reading', title: '값', sort: (c) => c.reading, render: (c) => (c.reading === null ? '—' : `${c.reading}${c.unit ? ` ${c.unit}` : ''}${c.threshold !== null ? ` (임계 ${c.threshold})` : ''}`) },
          ]}
        />
      </div>
    </Card>
  );
}
