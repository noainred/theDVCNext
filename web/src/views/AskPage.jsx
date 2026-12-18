import React, { useEffect, useRef, useState } from 'react';
import { get, post, label } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card } from '../components/ui.jsx';
import { HealthBadge, ago } from '../components/health.jsx';
import EventsTable from '../components/EventsTable.jsx';
import IncidentsTable from '../components/IncidentsTable.jsx';
import { AnomalyTable, ForecastTable } from '../components/Insights.jsx';
import { TagChips } from '../components/Tags.jsx';
import { daysText } from '../components/Certs.jsx';
import { StorageRows } from '../components/Storage.jsx';
import { PortRows } from '../components/Network.jsx';
import { CheckRows } from '../components/Checks.jsx';
import { SloResults } from './SloPage.jsx';
import { DatastoreTable } from '../components/Datastores.jsx';
import { ClusterTable } from '../components/Clusters.jsx';
import { MaintTable } from '../components/MaintHosts.jsx';
import { AlarmTable } from '../components/VcAlarms.jsx';
import { SpareClusters } from './CapacityPage.jsx';
import { RightsizeTable } from '../components/Rightsize.jsx';
import { ChangeList } from '../components/VmChanges.jsx';
import { HeadroomTable } from '../components/Headroom.jsx';
import { osLifeText } from '../components/VmList.jsx';
import { batchBadge, dueText, SvcChips } from '../components/RefreshPlan.jsx';

const EXAMPLES = [
  'CPU 80% 넘는 ESXi 몇 대?', '보고 끊긴 장비', '어제 장애 이벤트', '열린 사건', '메모리 상위 10',
  '디스크 가득 찰 장비', '평소와 다른 장비', '정책 위반 서버', 'env:prod 장애 장비', '인증서 만료 임박', '보증·EOL 임박 장비', '최근 30일 구성 변경', '버전 기준 미달 ESXi', 'SLO 어때', '스토리지 용량', 'err-disabled 포트', '서비스 점검 실패', '스냅숏 오래된 VM', 'Tools 꺼진 VM', 'N+1 부족 클러스터', '쏠린 클러스터', '여유가 바닥날 클러스터', '가득 찰 데이터스토어', '오래된 유지보수 모드 호스트', '확인 안 된 vCenter 경보', '문제 있는 서비스', '여유 호스트', '서비스 SLO', '어제 옮긴 VM', '과하게 잡힌 VM', '4 vCPU 16GB VM 10대 놓을 곳', 'SSH 켜진 호스트', '지원 끝난 OS VM', 'vCenter 백업', '교체할 서버', '업링크 끊긴 호스트', '스토리지 경로 끊긴 호스트', '센서 경고 호스트', '네트워크 구성 다른 클러스터', '네트워크 없는 VM', 'VLAN 120 에 붙은 VM',
];
const pct = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 10) / 10}%`);
const num = (v, u) => (v === null || v === undefined ? '—' : `${Math.round(v)}${u}`);
const go = (q) => { window.location.hash = `#/ask?q=${encodeURIComponent(q)}`; };

const CERT_STATE = { expired: ['만료됨', 'bad'], expiring: ['만료 임박', 'warn'], error: ['못 읽음', ''], ok: ['정상', 'good'] };
function CertRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 인증서가 없습니다." columns={[
      { key: 'state', title: '상태', render: (r) => <span className={`badge ${CERT_STATE[r.state][1]}`}>{CERT_STATE[r.state][0]}</span> },
      { key: 'corpCode', title: '법인' },
      { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
      { key: 'type', title: '종류', render: (r) => label(r.type) },
      { key: 'daysLeft', title: '남은 기간', render: (r) => (r.error ? '—' : daysText(r.daysLeft)) },
      { key: 'issuer', title: '발급자', render: (r) => r.error || r.issuer || '—' },
    ]} />
  );
}
const lifeText = (d, n) => (d ? <span className={n < 0 ? 'bad-text' : n <= 90 ? 'warn-inline' : ''}>{d} <span className="muted">({n < 0 ? `${-n}일 지남` : `${n}일 남음`})</span></span> : <span className="muted">—</span>);
// ESXi 보안 구성(질문 '보안 구성'·'SSH 켜진 호스트') — 주의 먼저. 호스트를 누르면 물리 서버 화면(구성·보안·수명)
function HostSecRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 호스트가 없습니다." columns={[
      { key: 'name', title: '호스트', sort: (r) => `${r.level === 'warn' ? 0 : 1}${r.name}`, render: (r) => (
        <><span className={`badge ${r.level === 'warn' ? 'warn' : ''}`}>{r.level === 'warn' ? '주의' : '참고'}</span> <a href={`#/compute/server?id=${encodeURIComponent(r.deviceId)}`}>{r.name}</a></>
      ) },
      { key: 'issues', title: '항목', sort: (r) => r.issues.length, render: (r) => r.issues.map((i) => i.text).join(' · ') },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.dc}`, render: (r) => `${r.corpCode} · ${r.dc}` },
    ]} />
  );
}
// vCenter 어플라이언스(질문 'vCenter 백업'·'어플라이언스') — 나쁜 것 먼저. vCenter 를 누르면 가상화 화면(어플라이언스 칸)
const AP_LEVEL = { bad: ['bad', '문제'], warn: ['warn', '주의'], info: ['', '참고'], ok: ['good', '정상'] };
function ApplianceRows({ rows }) {
  const backupText = (b) => (!b ? '—' : b.schedules === 0 ? '켜진 일정 없음' : `${b.last?.status === 'FAILED' ? '마지막 작업 실패 · ' : ''}마지막 성공 ${b.lastSuccessDays === null ? '기록 없음' : `${b.lastSuccessDays}일 전`}`);
  return (
    <Table rows={rows} rowKey={(r) => r.vcenterId} limit={50} empty="조건에 맞는 vCenter 가 없습니다." columns={[
      { key: 'name', title: 'vCenter', sort: (r) => `${['bad', 'warn', 'info', 'ok'].indexOf(r.level)}${r.name}`, render: (r) => (
        <><span className={`badge ${AP_LEVEL[r.level][0]}`}>{AP_LEVEL[r.level][1]}</span> <a href={`#/compute/virtual?vc=${encodeURIComponent(r.vcenterId)}`}>{r.name}</a></>
      ) },
      { key: 'issues', title: '내용', sort: (r) => r.issues.length, render: (r) => (r.error ? <span className="muted">못 읽음 — {r.error}</span> : r.issues.length ? r.issues.map((i) => i.text).join(' · ') : <span className="muted">이상 없음</span>) },
      { key: 'backup', title: '파일 백업', sort: (r) => r.backup?.lastSuccessDays ?? null, render: (r) => backupText(r.backup) },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.dc}`, render: (r) => `${r.corpCode} · ${r.dc}` },
    ]} />
  );
}
// ESXi 물리 NIC 업링크(질문 '업링크 끊긴 호스트'·'NIC 속도 다른 호스트') — 나쁜 것 먼저. 호스트를 누르면 물리 서버 화면(물리 NIC · 업링크 카드)
const NIC_TONE = { bad: ['bad', '문제'], warn: ['warn', '주의'], info: ['', '참고'] };
// 호스트끼리 다른 네트워크 구성(질문 '네트워크 구성 다른 클러스터'·'포트그룹 빠진 호스트'·'VLAN 다른 호스트') — 주의 먼저. 클러스터를 누르면 그 vCenter 가상화 화면
const DRIFT_TYPE = { missing: '포트그룹 일부에만', vlan: 'VLAN 다름', dvs: '분산 스위치 빠짐' };
function DriftRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => `${r.vcenterId}|${r.cluster}|${r.type}|${r.name}`} limit={50} empty="조건에 맞는 것이 없습니다." columns={[
      { key: 'level', title: '수준', sort: (r) => (r.level === 'warn' ? 0 : 1), render: (r) => <span className={`badge ${r.level === 'warn' ? 'warn' : ''}`}>{r.level === 'warn' ? '주의' : '참고'}</span> },
      { key: 'cluster', title: '클러스터', sort: (r) => `${r.corpCode}${r.cluster}`, render: (r) => <><a href={`#/compute/virtual?vc=${r.vcenterId}`}>{r.cluster}</a><div className="muted small">{r.corpCode} · {r.dc} · {r.vcenter}</div></> },
      { key: 'type', title: '항목', sort: (r) => DRIFT_TYPE[r.type], render: (r) => <>{DRIFT_TYPE[r.type]} <b>{r.name}</b></> },
      { key: 'vms', title: '쓰는 켜진 VM', sort: (r) => r.vms, render: (r) => (r.vms === null ? '—' : r.vms) },
      { key: 'text', title: '내용', render: (r) => <div className="td-wrap">{r.text}</div> },
    ]} />
  );
}

function NicRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 호스트가 없습니다." columns={[
      { key: 'name', title: '호스트', sort: (r) => `${['bad', 'warn', 'info'].indexOf(r.tone)}${r.name}`, render: (r) => (
        <><span className={`badge ${NIC_TONE[r.tone][0]}`}>{NIC_TONE[r.tone][1]}</span> <a href={`#/compute/server?id=${encodeURIComponent(r.deviceId)}`}>{r.name}</a></>
      ) },
      { key: 'issues', title: '내용', sort: (r) => r.issues.length, render: (r) => r.issues.map((i) => i.text).join(' · ') },
      { key: 'up', title: '업링크 연결', sort: (r) => (r.total ? r.up / r.total : null), render: (r) => `${r.up}/${r.total}` },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.dc}`, render: (r) => `${r.corpCode} · ${r.dc}` },
    ]} />
  );
}
// vCenter 하드웨어 센서(질문 '센서 경고 호스트') — 위험 먼저. 호스트를 누르면 물리 서버 화면(하드웨어 센서 카드)
function SensorRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 호스트가 없습니다." columns={[
      { key: 'name', title: '호스트', sort: (r) => `${['bad', 'warn'].indexOf(r.tone)}${r.name}`, render: (r) => (
        <><span className={`badge ${r.tone}`}>{r.tone === 'bad' ? '위험' : '경고'}</span> <a href={`#/compute/server?id=${encodeURIComponent(r.deviceId)}`}>{r.name}</a></>
      ) },
      { key: 'items', title: '센서', sort: (r) => r.items.length, render: (r) => (
        <div className="td-wrap">{r.items.length ? r.items.map((x) => `${x.kind} ${x.name || '(이름 없음)'}${x.value ? ` ${x.value}` : ''}`).join(' · ') : <span className="muted">수만 받음(엣지가 보낸 줄 밖)</span>}</div>
      ) },
      { key: 'red', title: '위험 · 경고', sort: (r) => r.red * 1000 + r.yellow, render: (r) => `${r.red} · ${r.yellow}` },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.dc}`, render: (r) => `${r.corpCode} · ${r.dc}` },
    ]} />
  );
}
// 스토리지 경로(질문 '스토리지 경로 끊긴 호스트') — 나쁜 것 먼저. 호스트를 누르면 물리 서버 화면(문제 LUN 표)
function PathRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 호스트가 없습니다." columns={[
      { key: 'name', title: '호스트', sort: (r) => `${['bad', 'warn', 'info'].indexOf(r.tone)}${r.name}`, render: (r) => (
        <><span className={`badge ${NIC_TONE[r.tone][0]}`}>{NIC_TONE[r.tone][1]}</span> <a href={`#/compute/server?id=${encodeURIComponent(r.deviceId)}`}>{r.name}</a></>
      ) },
      { key: 'issues', title: '내용', sort: (r) => r.issues.length, render: (r) => <div className="td-wrap">{r.issues.map((i) => i.text).join(' · ')}</div> },
      { key: 'hbas', title: '끊긴 경로 HBA', sort: (r) => r.hbas[0]?.luns ?? null, render: (r) => (r.hbas.length ? r.hbas.map((h) => `${h.hba} (LUN ${h.luns})`).join(', ') : '—') },
      { key: 'luns', title: 'LUN', render: (r) => r.luns },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.dc}`, render: (r) => `${r.corpCode} · ${r.dc}` },
    ]} />
  );
}
// 서버 교체 계획(질문 '교체할 서버') — 기한 이른 순. 서버를 누르면 물리 서버 화면, 클러스터 배지는 같은 분기에 끝나는 호스트를 한 번에 몇 대 뺄 수 있나
function RefreshRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.id} limit={50} empty="조건에 맞는 서버가 없습니다." columns={[
      { key: 'name', title: '서버', render: (r) => (
        <><a href={`#/compute/server?id=${encodeURIComponent(r.id)}`}>{r.name}</a>{r.hwIssue && <> <span className="badge warn">하드웨어</span></>}
          <div className="muted small">{r.type === 'esxi_host' ? 'ESXi' : '서버'}{r.vendor || r.model ? ` · ${[r.vendor, r.model].filter(Boolean).join(' ')}` : ''}</div></>
      ) },
      { key: 'due', title: '기한', sort: (r) => r.due.days, render: (r) => dueText(r.due) },
      { key: 'bucket', title: '분기', sort: (r) => (r.bucket === 'past' ? '0' : r.bucket), render: (r) => r.bucketLabel },
      { key: 'services', title: '걸린 서비스', sort: (r) => r.services.length, render: (r) => <SvcChips list={r.services} /> },
      { key: 'vmsOn', title: '켜진 VM', sort: (r) => r.vmsOn, render: (r) => (r.vmsOn === null ? <span className="muted">—</span> : r.vmsOn) },
      { key: 'cluster', title: '클러스터에서 빼기', sort: (r) => (r.cluster ? ['none', 'unknown', 'some', 'out', 'all'].indexOf(r.cluster.status) : null), render: (r) => (r.cluster
        ? <><a href={`#/compute/virtual?vc=${encodeURIComponent(r.cluster.vcenterId)}`}>{r.cluster.cluster}</a> {batchBadge(r.cluster)}</>
        : <span className="muted">{r.type === 'esxi_host' ? '클러스터 모름' : '—'}</span>) },
      { key: 'where', title: '위치', sort: (r) => `${r.corpCode}${r.datacenterCode}`, render: (r) => `${r.corpCode} · ${r.datacenterCode}` },
    ]} />
  );
}
function LifecycleRows({ rows }) {
  return (
    <Table rows={rows} rowKey={(r) => r.deviceId} limit={50} empty="조건에 맞는 장비가 없습니다." columns={[
      { key: 'corpCode', title: '법인' },
      { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
      { key: 'type', title: '종류', render: (r) => label(r.type) },
      { key: 'dc', title: '데이터센터' },
      { key: 'warrantyDays', title: '보증 만료', sort: (r) => r.warrantyDays, render: (r) => lifeText(r.warrantyUntil, r.warrantyDays) },
      { key: 'eolDays', title: 'EOL', sort: (r) => r.eolDays, render: (r) => lifeText(r.eolDate, r.eolDays) },
    ]} />
  );
}
function ChangeRows({ rows }) {
  return (
    <Table rows={rows} limit={50} empty="조건에 맞는 변경이 없습니다." columns={[
      { key: 'ts', title: '시각', render: (r) => ago(r.ts) },
      { key: 'corpCode', title: '법인' },
      { key: 'deviceName', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.deviceName}</a> },
      { key: 'fieldLabel', title: '항목' },
      { key: 'old', title: '이전', render: (r) => <span className="muted">{r.old ?? '—'}</span> },
      { key: 'new', title: '이후', render: (r) => <b>{r.new ?? '—'}</b> },
    ]} />
  );
}

function BaselineRows({ rows }) {
  return (
    <Table rows={rows} limit={50} rowKey={(r) => `${r.baselineId}-${r.deviceId}`} empty="기준에 못 미치는 장비가 없습니다." columns={[
      { key: 'corpCode', title: '법인' },
      { key: 'deviceName', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.deviceId}`}>{r.deviceName}</a> },
      { key: 'baselineName', title: '기준선' },
      { key: 'fieldLabel', title: '항목' },
      { key: 'value', title: '지금', render: (r) => <b>{r.value}</b> },
      { key: 'minimum', title: '기준(이상)' },
    ]} />
  );
}

const VM_POWER = { on: ['켜짐', 'good'], off: ['꺼짐', ''], suspended: ['일시 중지', 'warn'] };
function VmRows({ rows, flags }) {
  return (
    <Table rows={rows} limit={50} rowKey={(r) => `${r.vcenterId}-${r.key}`} empty="조건에 맞는 VM 이 없습니다." columns={[
      { key: 'corpCode', title: '법인' },
      { key: 'name', title: 'VM', render: (r) => <><a href={`#/compute/vm?vc=${r.vcenterId}&key=${encodeURIComponent(r.key)}`}>{r.name}</a>{r.guestOs && <div className="muted small">{r.guestOs}{r.osLife && r.osLife.state !== 'ok' ? ` · ${osLifeText(r.osLife)}` : ''}</div>}</> },
      { key: 'power', title: '전원', render: (r) => (r.power ? <span className={`badge ${VM_POWER[r.power][1]}`}>{VM_POWER[r.power][0]}</span> : '—') },
      { key: 'host', title: '호스트', render: (r) => (r.hostId ? <a href={`#/corps/${r.corpId}/devices/${r.hostId}`}>{r.host}</a> : r.host || '—') },
      { key: 'vcenterName', title: 'vCenter', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.vcenterId}`}>{r.vcenterName}</a> },
      { key: 'ip', title: 'IP · 네트워크', sort: (r) => r.ip || null, render: (r) => <>{r.ip || '—'}{r.networks?.length > 0 && <div className="muted small">{r.networks.join(', ')}</div>}</> },
      { key: 'flags', title: '점검', sort: (r) => r.flags.length || null, render: (r) => (r.flags.length ? r.flags.map((f) => flags[f] || f).join(' · ') : '—') },
    ]} />
  );
}

const SVC_STATUS = { bad: ['문제', 'bad'], warn: ['주의', 'warn'], ok: ['정상', 'good'] };
const SVC_RANK = { bad: 0, warn: 1, ok: 2 };
function ServiceRows({ rows }) {
  return (
    <Table rows={rows} limit={50} rowKey={(r) => r.id} empty="조건에 맞는 서비스가 없습니다." columns={[
      { key: 'status', title: '상태', sort: (r) => SVC_RANK[r.status], render: (r) => <span className={`badge ${SVC_STATUS[r.status][1]}`}>{SVC_STATUS[r.status][0]}</span> },
      { key: 'corpCode', title: '법인' },
      { key: 'name', title: '서비스', render: (r) => <a href={`#/compute/services?svc=${r.id}`}>{r.name}</a> },
      { key: 'tier', title: '등급', render: (r) => r.tierText || r.tier },
      { key: 'vms', title: 'VM', sort: (r) => r.counts.vms, render: (r) => `${r.counts.vmsOn}/${r.counts.vms}` },
      { key: 'devices', title: '장비', sort: (r) => r.counts.devices, render: (r) => r.counts.devices },
      { key: 'top', title: '가장 급한 것', sort: (r) => r.topInsight?.text || null, render: (r) => (r.status === 'ok' ? '—' : r.topInsight?.text || '—') },
    ]} />
  );
}

/** 헤더의 질문 칸 — 어디서나 질문하면 질문 화면으로 간다. */
/** 질문 칸 + 빠른 찾기 — 두 글자 이상 치면 이름이 맞는 법인·데이터센터·장비를 바로 보인다.
 *  항목을 고르지 않고 Enter 를 누르면 질문으로 해석한다. 늦게 온 이전 응답은 버린다. */
export function AskBox({ initial = '' }) {
  const [q, setQ] = useState(initial);
  const [hits, setHits] = useState(null);
  const [sel, setSel] = useState(-1);
  const [open, setOpen] = useState(false);
  const seq = useRef(0);
  useEffect(() => setQ(initial), [initial]);
  useEffect(() => {
    const t = q.trim();
    const my = ++seq.current;
    if (t.length < 2) { setHits(null); return undefined; }
    const timer = setTimeout(() => {
      get(`/api/search?q=${encodeURIComponent(t)}`).then((d) => { if (my === seq.current) { setHits(d); setSel(-1); } }, () => { if (my === seq.current) setHits(null); });
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);
  const items = hits ? [
    ...(hits.services || []).map((x) => ({ key: `s${x.id}`, href: `#/compute/services?svc=${x.id}`, kind: '서비스', main: x.name, sub: `${x.corpCode} · service:${x.key}${x.owner ? ` · ${x.owner}` : ''}` })),
    ...hits.corps.map((c) => ({ key: `c${c.id}`, href: `#/corps/${c.id}`, kind: '법인', main: c.code, sub: c.name })),
    ...hits.datacenters.map((d) => ({ key: `d${d.id}`, href: `#/corps/${d.corpId}/dc/${d.id}`, kind: '데이터센터', main: d.code, sub: `${d.corpCode} · ${d.name}` })),
    ...hits.devices.map((v) => ({ key: `v${v.id}`, href: `#/corps/${v.corpId}/devices/${v.id}`, kind: label(v.type), main: v.name, sub: `${v.corpCode} › ${v.dcCode}${v.matched === 'other' && v.mgmtAddress ? ` · ${v.mgmtAddress}` : ''}` })),
    ...(hits.vms || []).map((v) => ({ key: `m${v.corpId}-${v.key}`, href: `#/compute/vm?vc=${v.vcenterId}&key=${encodeURIComponent(v.key)}`, kind: 'VM', main: v.name, sub: `${v.corpCode} › ${v.vcenterName}${v.host ? ` · ${v.host}` : ''}${v.ip ? ` · ${v.ip}` : ''}` })),
  ] : [];
  const show = open && hits && q.trim().length >= 2;
  const pick = (it) => { setOpen(false); setQ(''); window.location.hash = it.href; };
  const onKey = (e) => {
    if (e.key === 'Escape') { setOpen(false); return; }
    if (!show || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((i) => (i + 1) % items.length); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setSel((i) => (i <= 0 ? items.length - 1 : i - 1)); }
  };
  return (
    <form className="askbox" role="search" onSubmit={(e) => {
      e.preventDefault();
      if (show && sel >= 0 && items[sel]) { pick(items[sel]); return; }
      if (q.trim()) { setOpen(false); go(q.trim()); }
    }}>
      <input value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onKeyDown={onKey}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        maxLength={300} placeholder="찾기·질문 — 장비 이름 또는 ‘CPU 80% 넘는 ESXi 몇 대?’" aria-label="찾기 또는 질문"
        role="combobox" aria-expanded={!!show} aria-autocomplete="list" />
      {show && (
        <div className="qs" role="listbox">
          {items.map((it, i) => (
            <a key={it.key} href={it.href} role="option" aria-selected={i === sel} className={i === sel ? 'on' : ''}
              onMouseEnter={() => setSel(i)} onMouseDown={(e) => { e.preventDefault(); pick(it); }}>
              <span className="qs-k">{it.kind}</span><span className="qs-m">{it.main}</span><span className="qs-s muted">{it.sub}</span>
            </a>
          ))}
          {!items.length && <div className="qs-empty muted">이름이 맞는 항목이 없습니다.</div>}
          <div className="qs-foot muted">Enter — ‘{q.trim().slice(0, 40)}’ 질문으로 해석</div>
        </div>
      )}
    </form>
  );
}

function DeviceRows({ rows, metric, violations }) {
  return (
    <Table
      rows={rows}
      limit={50}
      columns={[
        { key: 'corpCode', title: '법인', render: (r) => <a href={`#/corps/${r.corpId}`}>{r.corpCode}</a> },
        { key: 'datacenterCode', title: '데이터센터' },
        { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${r.corpId}/devices/${r.id}`}>{r.name}</a> },
        { key: 'type', title: '종류', render: (r) => label(r.type) },
        { key: 'health', title: '상태', render: (r) => <HealthBadge health={{ state: r.health, breaches: r.breaches }} /> },
        ...(violations ? [{ key: 'violations', title: '위반', nosort: true, render: (r) => r.violations.join(' / ') }] : [
          { key: 'cpu', title: 'CPU', render: (r) => <span className={metric === 'cpu' ? 'strong' : ''}>{pct(r.cpu)}</span> },
          { key: 'memory', title: '메모리', render: (r) => <span className={metric === 'memory' ? 'strong' : ''}>{pct(r.memory)}</span> },
          { key: 'disk', title: '디스크', render: (r) => <span className={metric === 'disk' ? 'strong' : ''}>{pct(r.disk)}</span> },
          ...(rows.some((r) => r.temp !== null || r.power !== null || r.inlet != null) ? [
            { key: 'inlet', title: '흡기', render: (r) => <span className={metric === 'inlet' ? 'strong' : ''}>{num(r.inlet, '°C')}</span> },
            { key: 'temp', title: '온도', render: (r) => <span className={metric === 'temp' ? 'strong' : ''}>{num(r.temp, '°C')}</span> },
            { key: 'power', title: '전력', render: (r) => num(r.power, 'W') },
          ] : []),
        ]),
        { key: 'tags', title: '태그', nosort: true, render: (r) => <TagChips tags={r.tags} /> },
      ]}
    />
  );
}

/** 질문 화면 — 규칙으로 해석한 내용과 답을 같이 보인다(외부 전송 없음). */
export default function AskPage({ q }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!q) { setD(null); return undefined; }
    let alive = true;
    setD(null); setError(null);
    post('/api/ask', { q }).then((x) => alive && setD(x), (e) => alive && setError(e));
    return () => { alive = false; };
  }, [q]);
  return (
    <>
      <div className="head"><div><h2>질문</h2>
      <p className="sub muted">포탈 안에서 규칙으로 해석합니다(외부로 보내지 않음). 법인·데이터센터 코드, 장비 종류, 상태(장애·보고 끊김·임계 초과·하드웨어 이상), 지표 조건(CPU 80% 이상), 태그(env:prod), 기간(오늘·어제·지난 3시간), 개수·상위 N, 주제(인증서·보증·EOL·구성 변경·버전 기준 미달·SLO·스토리지 용량·스위치 포트·서비스 점검·가상 머신·데이터스토어·클러스터 N+1·과할당·쏠림·여유가 바닥날 때·유지보수 모드 호스트·vCenter 경보·서비스·서비스 SLO·여유 호스트·VM 변경·VM 크기 맞추기·VM 놓을 곳·ESXi 보안 구성(SSH·Shell·NTP)·지원 끝난 게스트 OS·vCenter 어플라이언스·파일 백업·서버 교체 계획·물리 NIC 업링크·스토리지 경로(멀티패스)·하드웨어 센서·호스트끼리 다른 네트워크 구성·VM 네트워크(포트그룹·VLAN 번호))를 알아듣습니다.</p></div></div>
      <div className="asklarge"><AskBox initial={q} /></div>
      <div className="chips ask-examples">{EXAMPLES.map((x) => <a key={x} className="chip" href={`#/ask?q=${encodeURIComponent(x)}`}>{x}</a>)}</div>
      <ErrorBox error={error} />
      {q && !d && !error && <div className="muted">찾는 중…</div>}
      {d && (
        <Card title={d.text}>
          <div className="interp">
            <span className="muted">이렇게 알아들었습니다:</span>
            {d.interpretation.length === 0 ? <span className="muted">조건 없음(볼 수 있는 전체)</span> : d.interpretation.map((x, i) => <span key={i} className="chip"><b>{x.k}</b> {x.v}</span>)}
          </div>
          {d.unknown.length > 0 && <div className="warn-text">알아듣지 못한 말(무시함): {d.unknown.map((w) => `‘${w}’`).join(' ')}</div>}
          {!d.count && (
            <div style={{ marginTop: 12 }}>
              {(d.topic === 'devices' || d.topic === 'violations') && <DeviceRows rows={d.rows} metric={d.metric} violations={d.topic === 'violations'} />}
              {d.topic === 'events' && <EventsTable rows={d.rows} showCorp canAck={() => false} empty="조건에 맞는 이벤트가 없습니다." />}
              {d.topic === 'incidents' && <IncidentsTable rows={d.rows} showCorp />}
              {d.topic === 'anomalies' && <AnomalyTable rows={d.rows} showCorp limit={50} />}
              {d.topic === 'forecasts' && <ForecastTable rows={d.rows} showCorp limit={50} />}
              {d.topic === 'certs' && <CertRows rows={d.rows} />}
              {d.topic === 'lifecycle' && <LifecycleRows rows={d.rows} />}
              {d.topic === 'changes' && <ChangeRows rows={d.rows} />}
              {d.topic === 'baselines' && <BaselineRows rows={d.rows} />}
              {d.topic === 'slos' && <SloResults rows={d.rows} showSlo />}
              {d.topic === 'storage' && <StorageRows rows={d.rows} />}
              {d.topic === 'ports' && <PortRows rows={d.rows} />}
              {d.topic === 'checks' && <CheckRows rows={d.rows} />}
              {d.topic === 'vms' && <VmRows rows={d.rows} flags={d.flags || {}} />}
              {d.topic === 'datastores' && <DatastoreTable rows={d.rows} showVcenter />}
              {d.topic === 'clusters' && <ClusterTable rows={d.rows} showVcenter />}
              {d.topic === 'maint' && <MaintTable rows={d.rows} />}
              {d.topic === 'reclaim' && <><SpareClusters rows={d.rows} /><p className="muted small">지난 7일 최대 사용량으로, 작은 호스트부터 빼도 N+1 사용률 80% 이하인 만큼의 추정입니다. HA 예약·DRS 규칙·라이선스는 보지 않습니다. <a href="#/capacity">용량 화면</a></p></>}
              {d.topic === 'headroom' && (
                <>
                  {d.rows.length > 0 && <HeadroomTable rows={d.rows} count={d.hrCount} />}
                  {d.near?.length > 0 && <><h4 className="sub-h">{d.hrCount}대가 다 들어가는 곳은 없습니다 — 가장 많이 들어가는 곳</h4><HeadroomTable rows={d.near} count={d.hrCount} /></>}
                  <p className="muted small">{d.size.vcpu} vCPU · {d.size.memGb}GB VM 을 호스트 1대가 빠져도 {d.planPct}% 아래로 남는 범위에서 센 추정입니다(7일 최대 사용량 기준). HA 예약·DRS 규칙·데이터스토어·라이선스는 보지 않습니다. <a href="#/capacity">용량 › VM 놓을 곳 찾기</a></p>
                </>
              )}
              {d.topic === 'vcalarms' && <AlarmTable rows={d.rows} showVcenter />}
              {d.topic === 'hostsec' && (
                <>
                  {d.rows.length > 0 && <HostSecRows rows={d.rows} />}
                  <p className="muted small">보안 구성을 읽은 ESXi 호스트 {d.secKnown}대 기준입니다(엣지 0.13.0 이상, 30분마다). SSH·ESXi Shell 을 켠 지 24시간 안이면 작업 중으로 보고 참고로 둡니다.
                    잠금 모드는 점검하지 않고 값만 봅니다(물리 서버 화면). 클러스터 안 NTP 서버 설정이 갈린 것은 <a href="#/compute/virtual">가상화</a> 화면 ‘볼 것’ 에 있습니다.</p>
                </>
              )}
              {d.topic === 'netdrift' && (
                <>
                  {d.rows.length > 0 && <DriftRows rows={d.rows} />}
                  <p className="muted small">같은 클러스터에서 포트그룹을 받은 ESXi 호스트 2대 이상끼리 비교했습니다(클러스터 {d.driftClusters}곳 · 엣지 0.18.0 이상, 10분마다) — 주의 {d.driftCounts.warn} · 참고 {d.driftCounts.info}.
                    표준 포트그룹이 일부 호스트에만 있거나 VLAN 이 다르면, 그 이름을 쓰는 켜진 VM 이 있을 때 주의(옮기거나 HA 로 다시 켤 때 실패하거나 다른 VLAN 에 붙음), 없으면 참고입니다. 분산 스위치는 연결 여부만 봅니다.</p>
                </>
              )}
              {d.topic === 'vms' && d.vmVlan && (
                <p className="muted small">VLAN {d.vmVlan.vlan} 을 쓰는 포트그룹 — 분산 {d.vmVlan.dvpgPgs}개(vCenter {d.vmVlan.dvpgVcs}곳) · 표준 {d.vmVlan.stdPgs}개(호스트 {d.vmVlan.stdHosts}대) — 에 붙은 VM 입니다.
                  분산 포트그룹은 VLAN 을 받은 vCenter {d.vmVlan.knownVcs}곳(엣지 0.23.0 이상), 표준 포트그룹은 호스트 {d.vmVlan.knownHosts}대(엣지 0.18.0 이상) 기준입니다.
                  {d.vmVlan.trunks > 0 && ` 트렁크(범위·4095)로 이 VLAN 을 지나게 둔 포트그룹 ${d.vmVlan.trunks}개는 VM 이 직접 태그를 붙이는지 알 수 없어 세지 않았습니다.`}
                  {' '}<a href={`#/compute/vms?vlan=${d.vmVlan.vlan}`}>VM 목록에서 보기</a></p>
              )}
              {d.topic === 'vms' && (d.vmNet || d.vmNoNet) && (
                <p className="muted small">{d.vmNoNet ? '켜져 있는데 붙은 네트워크(vNIC 연결)가 없는 VM 입니다.' : '이름 조각이 붙은 네트워크(포트그룹) 이름에 들어 있는 VM 입니다.'} 네트워크는 엣지 0.17.0 이상이 VM 목록에 함께 보냅니다 — 그 전 VM 은 빠집니다.</p>
              )}
              {d.topic === 'nics' && (
                <>
                  {d.rows.length > 0 && <NicRows rows={d.rows} />}
                  <p className="muted small">물리 NIC 를 받은 ESXi 호스트 {d.nicKnown}대 기준입니다(엣지 0.16.0 이상, 10분마다). 스위치마다 업링크로 묶인 NIC 만 봅니다 — 모두 끊김은 문제,
                    하나만 남음(이중화 끊김)·일부 끊김·속도 다름은 주의, 업링크 하나뿐은 참고입니다. 실시간 끊김은 vCenter 경보가 먼저 알립니다.</p>
                </>
              )}
              {d.topic === 'sensors' && (
                <>
                  {d.rows.length > 0 && <SensorRows rows={d.rows} />}
                  <p className="muted small">vCenter 하드웨어 센서를 받은 ESXi 호스트 {d.sensorKnown}대 기준입니다(엣지 0.21.0 이상, 10분마다 — vSphere ‘하드웨어 상태’ 탭과 같은 값). 빨강은 위험, 노랑은 경고이고
                    상태를 알리지 않는 센서는 판정하지 않습니다. BMC(Redfish) 하드웨어 상태는 ‘하드웨어 이상 서버’ 로 물어보세요.</p>
                </>
              )}
              {d.topic === 'storpaths' && (
                <>
                  {d.rows.length > 0 && <PathRows rows={d.rows} />}
                  <p className="muted small">스토리지 경로를 받은 ESXi 호스트 {d.pathKnown}대 기준입니다(엣지 0.20.0 이상, 10분마다). LUN 마다 경로를 셉니다 — 모든 경로가 끊긴 LUN 은 문제,
                    끊긴 경로가 있지만 남은 경로가 있으면 주의, 꺼 둔 경로·공유 스토리지(FC·iSCSI) LUN 의 경로 하나뿐은 참고입니다. 여러 호스트에서 같은 HBA 쪽이 끊겼으면 스위치·패브릭·스토리지 포트를 먼저 보세요.</p>
                </>
              )}
              {d.topic === 'refresh' && (
                <>
                  {d.rows.length > 0 && <RefreshRows rows={d.rows} />}
                  <p className="muted small">기한은 보증 끝과 EOL 중 이른 날이고, {d.rfPast ? '이미 지난 것만' : `${d.rfUntil}(${d.rfMonths}개월 뒤가 든 분기 끝)까지`} 셉니다.
                    {d.rfUnknown > 0 && <> 보증·EOL 을 모르는 물리 서버 {d.rfUnknown}대는 넣지 않았습니다.</>}
                    {d.rfBlocked > 0 && <> <b>한 대도 못 빼는 클러스터 {d.rfBlocked}곳</b> — 교체 전에 호스트를 늘리거나 VM 을 옮겨야 합니다.</>}
                    {' '}‘한 번에 N대씩’ 은 같은 분기에 끝나는 호스트를 큰 것부터 빼도 남는 호스트가 {d.rfTightPct}% 아래인 대수입니다(지금 사용량 기준 추정). <a href="#/compute/servers">물리 서버 › 교체 계획</a></p>
                </>
              )}
              {d.topic === 'appliance' && (
                <>
                  {d.rows.length > 0 && <ApplianceRows rows={d.rows} />}
                  <p className="muted small">어플라이언스 상태를 받은 vCenter {d.apKnown}곳 기준입니다(엣지 0.15.0 이상, 10분마다 · vCenter 7.0U2 이상의 REST API). 상태 색은 vCenter 관리 화면(5480)과 같은 판정이고,
                    파일 백업은 마지막 작업 실패·마지막 성공 7일 넘음을 주의로 봅니다. 읽기 전용 계정이면 일부 항목이 ‘권한 없음’ 일 수 있습니다.</p>
                </>
              )}
              {d.topic === 'services' && <ServiceRows rows={d.rows} />}
              {d.topic === 'rightsize' && (
                <>
                  {d.rows.length > 0 && <RightsizeTable rows={d.rows} mode={d.rsMode} high={d.thresholds.high} limit={50} />}
                  <p className="muted small">켜진 VM 의 최근 {d.thresholds.days}일 사용률 표본(엣지 0.10.0 이상)으로 본 추정입니다 — 판단한 VM {d.totals.judged}대 · 표본 부족 {d.totals.noData}대.
                    {d.rsMode === 'under' ? ' 늘릴 VM 을 물었습니다(줄일 VM 은 ‘과하게 잡힌 VM’).' : ' 줄일 VM 을 물었습니다(늘릴 VM 은 ‘모자란 VM’).'} 포탈은 vCenter 에 아무것도 바꾸지 않습니다. <a href="#/capacity">용량 › VM 크기 맞추기</a></p>
                </>
              )}
              {d.topic === 'vmchanges' && (
                <>
                  {d.rows.length > 0 && <ChangeList rows={d.rows} />}
                  <p className="muted small">VM 목록을 받을 때 앞 목록과 비교한 기록입니다{d.defaultPeriod ? '(기간을 말하지 않아 최근 7일)' : ''} — 시각은 안 때이고, ‘새로 보임·빠짐’ 은 다른 vCenter 로 옮긴 것일 수도 있습니다. <a href="#/compute/vms?view=changes">VM › 최근 변경</a></p>
                </>
              )}
            </div>
          )}
          {d.count && d.total > 0 && <a href={`#/ask?q=${encodeURIComponent(q.replace(/몇\s*(대|개|건)|개수|how\s*many/gi, '').trim() || q)}`}>목록으로 보기 →</a>}
        </Card>
      )}
    </>
  );
}
