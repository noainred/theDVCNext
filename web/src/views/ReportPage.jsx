import React, { useEffect, useState } from 'react';
import { get, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Stat } from '../components/ui.jsx';
import { Crumbs } from '../components/nav.jsx';
import { CONF } from '../components/IncidentsTable.jsx';

const M = { cpu: 'CPU', memory: '메모리', disk: '디스크' };
const DAY = 86400000;
const KST = 9 * 3600000;
const dateOf = (t) => new Date(t + KST).toISOString().slice(0, 10);
const pctOr = (v, d = 2) => (v === null || v === undefined ? '—' : `${v.toFixed(d)}%`);
const mins = (m) => (m < 60 ? `${m}분` : `${Math.round(m / 6) / 10}시간`);
const dur = (m) => (m === null || m === undefined ? '—' : m < 60 ? `${m}분` : `${Math.round(m / 6) / 10}시간`);
const CHANGE = { 'device.create': '장비 등록', 'device.delete': '장비 삭제', 'device.update': '장비 수정', 'device.bulk_update': '일괄 수정', 'device.import': 'CSV 가져오기', 'device.fix_applied': '수정 제안 적용', 'downtime.create': '점검 시간', 'event.note': '조치 기록' };

/** 차이 표시 — 좋아진 쪽을 good 으로. lowerIsBetter 면 줄어든 것이 좋음 */
function Delta({ cur, prev, unit = '', lowerIsBetter = false, digits = 0 }) {
  if (cur === null || prev === null || cur === undefined || prev === undefined) return null;
  const d = cur - prev;
  if (Math.abs(d) < (digits ? 10 ** -digits : 1)) return <span className="muted small"> (지난주와 같음)</span>;
  const better = lowerIsBetter ? d < 0 : d > 0;
  return <span className={`small ${better ? 'good-text' : 'bad-text'}`}> ({d > 0 ? '+' : ''}{d.toFixed(digits)}{unit} 지난주 대비)</span>;
}

/** 컴퓨팅 — VM 변경은 그 주, 크기 맞추기·클러스터는 지금(추정). 0 인 항목은 줄이지 않고 '없음' 으로 둔다(살펴봤다는 뜻). */
function ComputeFacts({ c }) {
  const { vmChanges: v, rightsize: rs, clusters: cl, lifecycle: lc } = c.compute;
  const corp = `corpId=${c.corpId}`;
  // 값이 있는 조각만 ' · ' 로 잇는다(0 은 뺌)
  const dots = (xs) => xs.filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x]));
  const vmParts = v ? dots([v.added > 0 && `새로 보임 ${v.added}`, v.removed > 0 && `빠짐 ${v.removed}`, v.moved > 0 && `호스트 이동 ${v.moved}`,
    v.power > 0 && `전원 ${v.power}`, v.resized > 0 && `크기 ${v.resized}`, v.many > 0 && `한꺼번에 많이 ${v.many}`]) : [];
  const clParts = cl ? dots([cl.over > 0 && <span key="o" className="bad-text">N+1 초과 {cl.over}</span>, cl.tight > 0 && `빠듯 ${cl.tight}`,
    cl.overcommit > 0 && `과할당 ${cl.overcommit}`, cl.imbalanced > 0 && <span key="i" className="warn-fact">쏠림 {cl.imbalanced}</span>]) : [];
  // 수명·보안(지금) — 게스트 OS 지원 종료(vms/guestOs.js)·ESXi 보안 구성·재부팅 필요
  const lcParts = lc ? dots([lc.osEol > 0 && <a key="e" className="warn-fact" href={`#/compute/vms?${corp}&flag=osEol`}>지원 끝난 OS VM {lc.osEol}</a>,
    lc.osEolSoon > 0 && <a key="s" href={`#/compute/vms?${corp}&flag=osEolSoon`}>{lc.osSoonDays}일 안 끝나는 OS VM {lc.osEolSoon}</a>,
    lc.vmConnBad > 0 && <a key="c" className="warn-fact" href={`#/compute/vms?${corp}&flag=conn`}>관리 연결 이상 VM {lc.vmConnBad}</a>,
    lc.vmMemReclaim > 0 && <a key="m" className="warn-fact" href={`#/compute/vms?${corp}&flag=memReclaim`}>메모리 회수 중 VM {lc.vmMemReclaim}</a>,
    lc.vmConsolidate > 0 && <a key="o" href={`#/compute/vms?${corp}&flag=consolidate`}>디스크 통합 필요 VM {lc.vmConsolidate}</a>,
    lc.secureWarn > 0 && <span key="w" className="warn-fact">보안 구성 주의 호스트 {lc.secureWarn}</span>,
    lc.nicIssues > 0 && <span key="n" className="warn-fact">업링크 끊김·속도 다름 호스트 {lc.nicIssues}</span>,
    lc.pathIssues > 0 && <span key="p" className="warn-fact">스토리지 경로 끊긴 호스트 {lc.pathIssues}</span>,
    lc.sensorIssues > 0 && <span key="h" className="warn-fact">vCenter 하드웨어 센서 경고 호스트 {lc.sensorIssues}</span>,
    lc.netDrift > 0 && <span key="d" className="warn-fact">네트워크 구성 다른 클러스터 {lc.netDrift}</span>,
    lc.rebootNeeded > 0 && `재부팅 필요 호스트 ${lc.rebootNeeded}`,
    lc.applianceIssues > 0 && <span key="a" className="warn-fact">vCenter 어플라이언스 이상 {lc.applianceIssues}</span>,
    lc.backupIssues > 0 && <span key="b" className="warn-fact">vCenter 파일 백업 실패·오래됨 {lc.backupIssues}</span>]) : [];
  return (
    <div>
      <h4 className="subh">컴퓨팅</h4>
      <ul className="facts">
        {v && <li><a href={`#/compute/vms?${corp}&view=changes`}>VM 변경</a> {vmParts.length ? vmParts : <span className="muted">없음</span>}</li>}
        {rs && <li>
          <a href="#/capacity">크기 맞추기</a> <span className="muted small">(지금, 추정)</span>{' '}
          {rs.judged ? dots([rs.under > 0 && <span key="u" className="warn-fact">늘릴 {rs.under}대</span>,
            rs.over > 0 ? `줄일 ${rs.over}대(vCPU ${rs.reclaimVcpu}·메모리 ${rs.reclaimMemGb}GB)` : '줄일 VM 없음',
            <span key="j" className="muted small">판정 {rs.judged}대{rs.noData ? `, 표본 부족 ${rs.noData}대` : ''}</span>])
            : <span className="muted">사용률 표본이 아직 부족합니다{rs.noData ? `(${rs.noData}대)` : ''}</span>}
        </li>}
        {lc && <li>수명·보안 <span className="muted small">(지금)</span> {lcParts.length ? lcParts : <span className="muted">살펴볼 것 없음</span>}</li>}
        {cl && <li>
          <a href={`#/compute/virtual?${corp}`}>클러스터</a> <span className="muted small">(지금)</span>{' '}
          {clParts.length ? clParts : <span className="muted">살펴볼 것 없음</span>}<span className="muted small"> · 전체 {cl.total}곳</span>
        </li>}
      </ul>
    </div>
  );
}

/** 하드웨어·환경 — 흡기·이벤트·BMC 기록은 그 주, 교체 대상은 지금(서버 weekly.js hardwareStats). */
function HardwareFacts({ c }) {
  const h = c.hardware;
  const corp = `corpId=${c.corpId}`;
  const dcs = h.inlet.datacenters;
  return (
    <div>
      <h4 className="subh">하드웨어·환경</h4>
      <ul className="facts">
        <li>
          데이터센터 흡기 최고{' '}
          {dcs.length ? dcs.slice(0, 4).map((x, i) => (
            <React.Fragment key={x.datacenterId}>{i ? ' · ' : ''}<span className={x.maxC > 32 ? 'bad-text' : x.maxC > 27 ? 'warn-fact' : ''}>{x.code} {x.maxC}°C</span></React.Fragment>
          )) : <span className="muted">보고 없음(엣지 0.11.0+ 의 Redfish 흡기 센서)</span>}
          {dcs.length > 4 && <span className="muted small"> 외 {dcs.length - 4}곳</span>}
          <span className="muted small"> · 권장 18~27°C, 허용 32°C(ASHRAE A1)</span>
        </li>
        <li>
          <a href={`#/compute/servers?${corp}&f=hw`}>하드웨어 이상</a> 새 이벤트 {h.events.opened ? <b>{h.events.opened}건(장비 {h.events.devices}대)</b> : <span className="muted">없음</span>}
          {h.bmc ? <span className="muted small"> · BMC 위험 기록 {h.bmc.critical}건{h.bmc.critical ? `(장비 ${h.bmc.devices}대)` : ''} — 기록을 읽는 서버 {h.bmc.known}/{h.servers}대</span> : null}
        </li>
        <li>
          <a href={`#/compute/servers?${corp}`}>교체 대상</a> <span className="muted small">(지금)</span>{' '}
          {h.refresh.past ? <span className="warn-fact">보증·EOL 지남 {h.refresh.past}대</span> : '지난 것 없음'} · {h.refresh.soonDays}일 안 {h.refresh.soon}대
          {h.refresh.unknown > 0 && <span className="muted small"> · 날짜 모름 {h.refresh.unknown}대</span>}
        </li>
      </ul>
    </div>
  );
}

function CorpSection({ c }) {
  const risks = [...c.risks.forecasts.map((f) => ({ k: `f${f.deviceId}${f.metric}`, ...f, what: `${M[f.metric] || f.metric} ${f.current}% → 임계 ${f.threshold}% 약 ${Math.round(f.daysToThreshold)}일(추정)` })),
    ...c.risks.hardware.map((h) => ({ k: `h${h.deviceId}`, ...h, what: `하드웨어 ${h.health === 'critical' ? '심각' : '경고'}` }))];
  const changes = Object.entries(c.changes);
  const cfg = c.configChanges; // 인프라 구성 변경(엣지가 관측 — vCenter·ESXi·서버), 그 주
  const quiet = !c.events.topDown.length && !c.events.byKind.length && !c.incidents.top.length && !c.services.count && !c.lowestAvailability.length && !risks.length && !changes.length && !c.compute && !cfg?.total;
  return (
    <Card title={<><a href={`#/corps/${c.corpId}`}>{c.corpCode}</a> · {c.corpName} <span className="muted small">장비 {c.devices}대</span></>}>
      <ul className="facts">
        {c.highlights.map((h, i) => <li key={i} className={h.tone === 'bad' ? 'bad-text' : h.tone === 'warn' ? 'warn-fact' : h.tone === 'good' ? 'good-text' : ''}>{h.text}</li>)}
      </ul>
      <div className="kv-row">
        <div><span className="muted">가용률</span> <b>{pctOr(c.availability, 3)}</b><Delta cur={c.availability} prev={c.prev.availability} unit="%p" digits={2} /></div>
        <div><span className="muted">장애 시간</span> <b>{mins(c.events.downMinutes)}</b><Delta cur={c.events.downMinutes} prev={c.prev.downMinutes} unit="분" lowerIsBetter /></div>
        <div><span className="muted">새 이벤트</span> <b>{c.events.opened}건</b><Delta cur={c.events.opened} prev={c.prev.opened} unit="건" lowerIsBetter /></div>
        <div><span className="muted">사건</span> <b>{c.incidents.count}건</b></div>
      </div>
      <div className="kv-row" title="그 주에 열린 이벤트(무음·인증서 제외) 기준. 확인되지 않았거나 아직 열린 이벤트는 시간 계산에 넣지 않습니다.">
        <div><span className="muted">확인까지(중앙값)</span> <b>{dur(c.response.mttaMedianMin)}</b><Delta cur={c.response.mttaMedianMin} prev={c.prev.mttaMedianMin} unit="분" digits={1} lowerIsBetter /></div>
        <div><span className="muted">복구까지(중앙값)</span> <b>{dur(c.response.mttrMedianMin)}</b><Delta cur={c.response.mttrMedianMin} prev={c.prev.mttrMedianMin} unit="분" digits={1} lowerIsBetter /></div>
        <div><span className="muted">확인율</span> <b>{pctOr(c.response.ackRate, 1)}</b> <span className="muted small">({c.response.acked}/{c.response.events}건 · 무음·인증서 제외{c.response.openUnacked ? ` · 열린 채 미확인 ${c.response.openUnacked}` : ''})</span></div>
      </div>
      {!quiet && <div className="grid2 report-grid">
        {c.events.topDown.length > 0 && <div>
          <h4 className="subh">장애 시간이 긴 장비</h4>
          <Table rows={c.events.topDown} rowKey={(r) => r.deviceId} empty="장애가 없었습니다." columns={[
            { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${c.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
            { key: 'downMinutes', title: '장애 시간', render: (r) => mins(r.downMinutes) },
            { key: 'count', title: '새로 난 횟수', render: (r) => `${r.count}번` },
          ]} />
        </div>}
        {c.events.byKind.length > 0 && <div>
          <h4 className="subh">이벤트 종류</h4>
          <Table rows={c.events.byKind} rowKey={(r) => r.kind} empty="새 이벤트가 없었습니다." columns={[
            { key: 'label', title: '종류' }, { key: 'count', title: '건수', render: (r) => `${r.count}건` },
          ]} />
        </div>}
        {c.incidents.top.length > 0 && <div>
          <h4 className="subh">주요 사건</h4>
          <Table rows={c.incidents.top} empty="사건이 없었습니다." columns={[
            { key: 'id', title: '사건', render: (r) => <a href={`#/corps/${c.corpId}/incidents/${r.id}`}>#{r.id}</a> },
            { key: 'datacenterCode', title: 'DC' },
            { key: 'eventCount', title: '이벤트', render: (r) => `${r.eventCount}건` },
            { key: 'minutes', title: '기간', render: (r) => mins(r.minutes) },
            { key: 'headline', title: '원인 후보(추정)', sort: (r) => r.headline?.title, render: (r) => (r.headline ? <>{r.headline.title} <span className={`badge ${CONF[r.headline.confidence][1]}`}>{CONF[r.headline.confidence][0]}</span></> : '—') },
          ]} />
        </div>}
        {c.services.count > 0 && <div>
          <h4 className="subh">서비스 가용률</h4>
          <Table rows={c.services.rows} rowKey={(r) => r.id} empty="서비스가 없습니다." columns={[
            { key: 'name', title: '서비스', render: (r) => <a href={`#/compute/services?svc=${r.id}`}>{r.name}</a> },
            { key: 'availability', title: '이번 주', render: (r) => <span className={r.below ? 'bad-text' : ''}>{pctOr(r.availability, 3)}</span> },
            { key: 'prevAvailability', title: '지난주', render: (r) => pctOr(r.prevAvailability, 3) },
            { key: 'badMinutes', title: '문제 시간', render: (r) => (r.badMinutes ? mins(r.badMinutes) : '—') },
            { key: 'target', title: '목표', render: (r) => (r.target == null ? '—' : `${r.target}%${r.below ? ' 미달' : ''}`) },
          ]} />
          {c.services.more > 0 && <div className="muted small" style={{ marginTop: 6 }}>나머지 {c.services.more}개는 문제 시간이 더 짧습니다.</div>}
        </div>}
        {c.lowestAvailability.length > 0 && <div>
          <h4 className="subh">가용률이 낮은 장비</h4>
          <Table rows={c.lowestAvailability} rowKey={(r) => r.deviceId} empty="장애 보고가 없었습니다." columns={[
            { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${c.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
            { key: 'availability', title: '가용률', render: (r) => pctOr(r.availability, 3) },
          ]} />
        </div>}
        {risks.length > 0 && <div>
          <h4 className="subh">위험 장비(지금 기준)</h4>
          <Table rows={risks} rowKey={(r) => r.k} empty="위험 장비가 없습니다." columns={[
            { key: 'name', title: '장비', render: (r) => <a href={`#/corps/${c.corpId}/devices/${r.deviceId}`}>{r.name}</a> },
            { key: 'what', title: '내용' },
          ]} />
          {c.risks.anomalies > 0 && <div className="muted small" style={{ marginTop: 6 }}>지금 평소와 다른 지표가 있는 장비 {c.risks.anomalies}대</div>}
        </div>}
        {c.compute && <ComputeFacts c={c} />}
        {c.hardware && <HardwareFacts c={c} />}
        {(changes.length > 0 || cfg?.total > 0) && <div>
          <h4 className="subh">이번 주 변경</h4>
          <ul className="facts">
            {changes.map(([k, n]) => <li key={k}>{CHANGE[k] || k} {n}건</li>)}
            {cfg?.total > 0 && <li>
              <a href={`#/compute/servers?corpId=${c.corpId}&view=changes`}>인프라 구성 변경</a> {cfg.total}건 <span className="muted small">({cfg.cats.map((x) => `${x.label} ${x.n}`).join(' · ')})</span>
              {cfg.upgrades.length > 0 && <div className="muted small">{cfg.upgrades.map((u, i) => <div key={i}>{u.label} {u.old ?? '—'} → {u.new ?? '—'} · {u.hosts}대</div>)}</div>}
              {cfg.repeats.length > 0 && <div className="warn-fact small">되풀이 재부팅: {cfg.repeats.map((x) => `${x.name}(${x.n}번)`).join(', ')}</div>}
            </li>}
          </ul>
        </div>}
      </div>}
    </Card>
  );
}

/** 주간 리포트 — 한 주(KST 월~일) 운영 요약. 인쇄하면 PDF 로 저장할 수 있다. */
export default function ReportPage({ week = '', corpId = '' }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    setD(null); setError(null);
    const qs = new URLSearchParams();
    if (week) qs.set('week', week);
    if (corpId) qs.set('corpId', corpId);
    get(`/api/reports/weekly${qs.toString() ? `?${qs}` : ''}`).then((x) => alive && setD(x), (e) => alive && setError(e));
    return () => { alive = false; };
  }, [week, corpId]);
  const go = (start) => { const qs = new URLSearchParams({ week: dateOf(start) }); if (corpId) qs.set('corpId', corpId); window.location.hash = `#/reports?${qs}`; };
  if (!d) return <><Crumbs items={[{ text: '주간 리포트' }]} /><ErrorBox error={error} />{!error && <div className="muted">만드는 중…</div>}</>;
  const tt = d.totals;
  return (
    <>
      <Crumbs items={[{ text: '현황', href: '#/' }, { text: '주간 리포트' }]} />
      <div className="head">
        <div>
          <h2>주간 리포트 · {d.week.label}{d.week.inProgress && <span className="badge warn" style={{ marginLeft: 8 }}>진행 중인 주</span>}</h2>
          <p className="sub muted">KST 월~일 기준 · 만든 시각 {fmtTime(d.generatedAt)}{d.week.inProgress ? ' · 이번 주는 지금까지만 셉니다' : ''} · 가용률은 정상/(정상+장애) 보고 비율(서비스는 상태 기록 — 정상·주의 = 가용), 위험 장비·크기 맞추기·클러스터는 지금 기준입니다.</p>
        </div>
        <div className="actions noprint">
          <button disabled={!d.prevWeek} onClick={() => go(d.week.start - 7 * DAY)}>← 이전 주</button>
          <button disabled={!d.nextWeek} onClick={() => go(d.week.start + 7 * DAY)}>다음 주 →</button>
          <button onClick={() => window.print()}>인쇄·PDF</button>
        </div>
      </div>
      <div className="stats">
        <Stat label="법인" value={tt.corporations} />
        <Stat label="장비" value={tt.devices} />
        <Stat label="가용률" value={pctOr(tt.availability, 3)} tone={tt.availability !== null && tt.availability < 99.9 ? 'warn' : ''} />
        <Stat label="장애 시간" value={mins(tt.downMinutes)} tone={tt.downMinutes ? 'bad' : ''} />
        <Stat label="새 이벤트" value={tt.eventsOpened} />
        <Stat label="사건" value={tt.incidents} />
        <Stat label="확인까지(중앙값)" value={dur(tt.response.mttaMedianMin)} />
        <Stat label="복구까지(중앙값)" value={dur(tt.response.mttrMedianMin)} />
        {tt.servicesWithProblem > 0 && <Stat label="문제 있던 서비스" value={tt.servicesWithProblem} tone="warn" />}
        {tt.servicesBelowTarget > 0 && <Stat label="서비스 목표 미달" value={tt.servicesBelowTarget} tone="bad" />}
        {tt.clustersOver > 0 && <Stat label="N+1 초과 클러스터" value={tt.clustersOver} tone="bad" />}
        {tt.clustersImbalanced > 0 && <Stat label="쏠린 클러스터" value={tt.clustersImbalanced} tone="warn" />}
        {tt.rightsizeUnder > 0 && <Stat label="모자란 VM(추정)" value={tt.rightsizeUnder} tone="warn" />}
        {tt.rightsizeOver > 0 && <Stat label="줄일 수 있는 VM(추정)" value={tt.rightsizeOver} />}
        <Stat label="임계 임박(30일)" value={tt.riskForecasts} tone={tt.riskForecasts ? 'warn' : ''} />
        <Stat label="하드웨어 경고" value={tt.hardware} tone={tt.hardware ? 'warn' : ''} />
        <Stat label="정책 위반 장비" value={tt.violatingDevices} tone={tt.violatingDevices ? 'warn' : ''} />
      </div>
      {d.corporations.length === 0 && <div className="muted">볼 수 있는 법인이 없습니다.</div>}
      {d.corporations.map((c) => <CorpSection key={c.corpId} c={c} />)}
    </>
  );
}
