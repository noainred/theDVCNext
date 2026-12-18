import React, { useEffect, useState } from 'react';
import { get, fmtTime, label } from '../api.js';
import Table from './Table.jsx';
import { Card, ErrorBox } from './ui.jsx';
import { ago } from './health.jsx';

const FIELD_ORDER = ['vcVersion', 'vcBuild', 'esxiVersion', 'esxiBuild', 'storageVersion', 'netVersion', 'vendor', 'model', 'serial', 'bios', 'bmcFirmware', 'cpuCount', 'memoryGiB', 'certFingerprint',
  'rebootRequired', 'bootTime', 'sshRunning', 'sshPolicy', 'shellRunning', 'shellPolicy', 'ntpServers', 'ntpdRunning', 'lockdown'];
const FIELD = {
  vcVersion: 'vCenter 버전', vcBuild: 'vCenter 빌드', esxiVersion: 'ESXi 버전', esxiBuild: 'ESXi 빌드', storageVersion: '스토리지 OS 버전', netVersion: '네트워크 OS 버전', bios: 'BIOS', bmcFirmware: 'BMC 펌웨어',
  vendor: '제조사', model: '모델', serial: '시리얼', cpuCount: 'CPU 수', memoryGiB: '메모리(GiB)', certFingerprint: '인증서(지문)',
  rebootRequired: '재부팅 필요', bootTime: '부팅 시각', sshRunning: 'SSH', sshPolicy: 'SSH 시작 정책', shellRunning: 'ESXi Shell', shellPolicy: 'ESXi Shell 시작 정책', ntpServers: 'NTP 서버', ntpdRunning: 'NTP 서비스', lockdown: '잠금 모드',
};
const short = (f, v) => (v == null ? '—' : f === 'certFingerprint' ? `${String(v).slice(0, 17)}…` : f === 'bootTime' && Number.isFinite(Date.parse(v)) ? fmtTime(Date.parse(v)) : v);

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
export function DeviceConfig({ config, changes, corpId, baselines = [] }) {
  if (!config) return null;
  const keys = FIELD_ORDER.filter((k) => config.values[k] != null);
  return (
    <Card title="구성(버전·펌웨어·보안)">
      <dl className="kv">
        {keys.map((k) => <React.Fragment key={k}><dt>{FIELD[k]}</dt><dd className="wrap">{short(k === 'certFingerprint' ? '' : k, config.values[k])}</dd></React.Fragment>)}
        <dt>마지막 반영</dt><dd title={fmtTime(config.updatedAt)}>{ago(config.updatedAt)}</dd>
      </dl>
      {baselines.length > 0 && (
        <>
          <h4 className="subh">버전 기준</h4>
          <div className="chips">
            {baselines.map((b) => (
              <span key={b.id} className={`badge ${b.status === 'below' ? 'warn' : b.status === 'ok' ? 'good' : ''}`} title={`${b.fieldLabel} ${b.value ?? '값 없음'} · 기준 ${b.minimum} 이상${b.note ? `\n${b.note}` : ''}`}>
                {b.name}: {b.status === 'below' ? `미달(${b.value} < ${b.minimum})` : b.status === 'ok' ? '충족' : `확인 필요(${b.reason})`}
              </span>
            ))}
          </div>
        </>
      )}
      {changes.length > 0 && <><h4 className="subh">변경 이력</h4><ChangesTable rows={changes} corpId={corpId} /></>}
    </Card>
  );
}

/** 법인 — 중앙이 정한 버전 기준선 대비 미달 장비(기준선이 없으면 아무것도 그리지 않는다). */
function BaselineCompliance({ corp }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/corps/${corp.id}/baselines`).then(setRows, setError); }, [corp.id]);
  if (error) return <ErrorBox error={error} />;
  if (!rows || rows.length === 0) return null;
  const bad = rows.reduce((a, b) => a + b.belowCount, 0);
  return (
    <Card title={`버전 기준 미달 ${bad}대`}>
      <p className="muted" style={{ marginTop: 0 }}>중앙이 정한 기준(이 값 이상)과 엣지가 읽어 온 값을 비교합니다. 값이 없거나 계열이 달라 비교할 수 없는 장비는 미달로 세지 않고 ‘확인 필요’ 로 따로 보입니다.</p>
      <Table
        rows={rows}
        columns={[
          { key: 'name', title: '기준선', render: (b) => <>{b.name}{b.note && <div className="muted small">{b.note}</div>}</> },
          { key: 'fieldLabel', title: '항목' },
          { key: 'minimum', title: '기준(이상)' },
          { key: 'belowCount', title: '미달', render: (b) => (b.belowCount ? <span className="badge warn">{b.belowCount}</span> : <span className="badge good">0</span>) },
          { key: 'inScope', title: '범위 안' },
          {
            key: 'below', title: '미달 장비(값) · 확인 필요', nosort: true,
            render: (b) => (
              <div className="chips">
                {b.below.slice(0, 12).map((x) => <a key={x.deviceId} className="badge warn" href={`#/corps/${corp.id}/devices/${x.deviceId}`}>{x.name} {x.value}</a>)}
                {b.belowCount > 12 && <span className="muted small">외 {b.belowCount - 12}대</span>}
                {b.unknownCount > 0 && <span className="badge" title={b.unknown.slice(0, 30).map((x) => `${x.name}: ${x.reason}${x.value ? `(${x.value})` : ''}`).join('\n')}>확인 필요 {b.unknownCount}</span>}
                {!b.belowCount && !b.unknownCount && <span className="muted small">—</span>}
              </div>
            ),
          },
        ]}
      />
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
      <BaselineCompliance corp={corp} />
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
