import React, { useEffect, useState } from 'react';
import { get, fmtTime, label } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox } from './ui.jsx';
import { ago } from './health.jsx';

const FIELD_ORDER = ['vcVersion', 'vcBuild', 'esxiVersion', 'esxiBuild', 'storageVersion', 'netVersion', 'vendor', 'model', 'serial', 'bios', 'bmcFirmware', 'cpuCount', 'memoryGiB', 'certFingerprint'];
const FIELD = {
  vcVersion: 'vCenter 버전', vcBuild: 'vCenter 빌드', esxiVersion: 'ESXi 버전', esxiBuild: 'ESXi 빌드', storageVersion: '스토리지 OS 버전', netVersion: '네트워크 OS 버전', bios: 'BIOS', bmcFirmware: 'BMC 펌웨어',
  vendor: '제조사', model: '모델', serial: '시리얼', cpuCount: 'CPU 수', memoryGiB: '메모리(GiB)', certFingerprint: '인증서(지문)',
};
const short = (f, v) => (v == null ? '—' : f === 'certFingerprint' ? `${String(v).slice(0, 17)}…` : v);

function ChangesTable({ rows, showDevice, corpId }) {
  return (
    <Table
      rows={rows}
      limit={20}
      empty="기록된 변경이 없습니다."
      columns={[
        { key: 'ts', title: '시각', render: (c) => <span title={fmtTime(c.ts)}>{ago(c.ts)}</span> },
        ...(showDevice ? [{ key: 'deviceName', title: '장비', render: (c) => <a href={`#/corps/${corpId}/devices/${c.deviceId}`}>{c.deviceName}</a> }] : []),
        { key: 'fieldLabel', title: '항목' },
        { key: 'old', title: '이전', render: (c) => <span className="muted">{short(c.field, c.old)}</span> },
        { key: 'new', title: '이후', render: (c) => <b>{short(c.field, c.new)}</b> },
      ]}
    />
  );
}

/** 장비 상세 — 마지막으로 읽은 구성과 변경 이력. 구성을 읽은 적이 없으면 그리지 않는다. */
export function DeviceConfig({ config, changes, corpId }) {
  if (!config) return null;
  const keys = FIELD_ORDER.filter((k) => config.values[k] != null);
  return (
    <Card title="구성(버전·펌웨어)">
      <dl className="kv">
        {keys.map((k) => <React.Fragment key={k}><dt>{FIELD[k]}</dt><dd className="wrap">{config.values[k]}</dd></React.Fragment>)}
        <dt>마지막 반영</dt><dd title={fmtTime(config.updatedAt)}>{ago(config.updatedAt)}</dd>
      </dl>
      {changes.length > 0 && <><h4 className="subh">변경 이력</h4><ChangesTable rows={changes} corpId={corpId} /></>}
    </Card>
  );
}

/** 법인 — 최근 구성 변경과 버전 분포(같은 모델·종류 안 값이 여럿이면 표준에서 벗어난 후보). */
export function CorpConfig({ corp }) {
  const [changes, setChanges] = useState(null);
  const [spread, setSpread] = useState(null);
  const [days, setDays] = useState(30);
  const [error, setError] = useState(null);
  const [allGroups, setAllGroups] = useState(false);
  useEffect(() => { get(`/api/corps/${corp.id}/changes?days=${days}`).then((r) => setChanges(r.items), setError); }, [corp.id, days]);
  useEffect(() => { get(`/api/corps/${corp.id}/versions`).then(setSpread, setError); }, [corp.id]);
  if (error) return <ErrorBox error={error} />;
  if (!changes || !spread) return null;
  const drift = spread.filter((g) => g.drift);
  const groups = allGroups ? spread : drift;
  return (
    <>
      <Card title={`버전 분포 — 값이 갈린 묶음 ${drift.length}개`} actions={spread.length > drift.length && <button onClick={() => setAllGroups(!allGroups)}>{allGroups ? '갈린 것만' : `전체 ${spread.length}개`}</button>}>
        {spread.length === 0 ? <p className="muted">아직 구성 정보가 없습니다. 엣지의 vCenter·Redfish 수집이 버전·펌웨어를 읽어 옵니다.</p> : (
          <Table
            rows={groups}
            rowKey={(g) => `${g.field}|${g.scope}`}
            empty="모든 묶음이 한 가지 값으로 맞춰져 있습니다."
            columns={[
              { key: 'fieldLabel', title: '항목' },
              { key: 'scope', title: '묶음(모델·종류)', render: (g) => label(g.scope) },
              { key: 'total', title: '장비' },
              {
                key: 'values', title: '값(장비 수)', nosort: true,
                render: (g) => (
                  <div className="chips">
                    {g.values.map((v, i) => (
                      <span key={v.value} className={`badge ${g.drift && i > 0 ? 'warn' : ''}`} title={v.devices.map((d) => d.name).join(', ') + (v.count > v.devices.length ? ' …' : '')}>{v.value} × {v.count}</span>
                    ))}
                  </div>
                ),
              },
            ]}
          />
        )}
        {drift.length > 0 && <p className="muted small">가장 많은 값을 기준으로 다른 값(주황)이 섞인 묶음입니다. 기준이 곧 권장 버전이라는 뜻은 아닙니다 — 벤더 권고 버전과 함께 보세요.</p>}
      </Card>
      <Card title={`구성 변경 ${changes.length}건`} actions={(
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 30, 90, 365].map((d) => <option key={d} value={d}>최근 {d}일</option>)}
        </select>
      )}>
        <ChangesTable rows={changes} showDevice corpId={corp.id} />
      </Card>
    </>
  );
}
