import React, { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, put, patch, del, fmtTime } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const KINDS = [['down', '장애'], ['stale', '보고 끊김'], ['breach:cpu', 'CPU 임계'], ['breach:memory', '메모리 임계'], ['breach:disk', '디스크 임계'], ['breach:ready', 'CPU 준비율 임계'], ['breach:latency', '디스크 지연 임계'], ['hardware', '하드웨어 이상'], ['cert', '인증서 만료 임박'], ['forecast', '용량 가득 참 예고'], ['port', '포트 err-disabled'], ['port_errors', '포트 오류 증가'], ['check', '서비스 점검 실패'], ['slo', 'SLO 상태(장비·서비스)'], ['policy', '정책 위반(법인별 요약)'], ['agent', '엣지 끊김·복구'], ['log', '심각 로그(syslog)'], ['datastore', '데이터스토어 용량'], ['cluster', '클러스터 N+1 부족'], ['vcalarm', 'vCenter 경보'], ['appliance', 'vCenter 어플라이언스 상태'], ['bmclog', 'BMC 새 위험 기록'], ['group', '묶음 감시'], ['service', '서비스 상태(알림 켠 서비스)']];
const FORMATS = [['generic', '일반 JSON'], ['slack', 'Slack'], ['teams', 'Teams']];
const EMPTY = { name: '', format: 'slack', url: '', targetAll: true, targetCorpIds: [], kinds: [], onOpen: true, onClose: true, groupIncidents: true, ratePerMin: 20, escalateMin: 0, dailyAt: '', dailyTz: 'Asia/Seoul', tagFilter: '', enabled: true };
const toggleIn = (list, v) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
const STATUS = { pending: ['대기', 'warn'], sent: ['보냄', 'good'], failed: ['실패', 'bad'], merged: ['묶음으로 보냄', ''] };

/** 알림 채널 — 이벤트가 열리고 닫힐 때 웹훅으로 보낸다. 관리는 중앙 관리자, 조회는 중앙 역할. */
export default function NotifyAdmin({ corps, canEdit }) {
  const [rows, setRows] = useState([]);
  const [outbox, setOutbox] = useState([]);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState(null);
  const load = useCallback(() => Promise.all([get('/api/notify/channels'), get('/api/notify/outbox')])
    .then(([c, o]) => { setRows(c); setOutbox(o); }, setError), []);
  useEffect(() => { load(); }, [load]);
  const corpCode = (id) => corps.find((c) => c.id === id)?.code || `#${id}`;

  const save = async () => {
    setError(null); setMsg(null);
    const body = { ...form };
    delete body.id;
    if (form.id && !form.url) delete body.url; // 비우면 기존 URL 유지
    if (body.ratePerMin === '') delete body.ratePerMin; // 빈 칸은 0(제한 없음)이 아니라 '바꾸지 않음'
    if (body.escalateMin === '') delete body.escalateMin;
    try {
      if (form.id) await patch(`/api/notify/channels/${form.id}`, body); else await post('/api/notify/channels', body);
      setForm(null); setMsg('저장했습니다.'); load();
    } catch (e) { setError(e); }
  };
  const test = async (c) => {
    setError(null); setMsg(null);
    try {
      const r = await post(`/api/notify/channels/${c.id}/test`);
      if (r.ok) setMsg(`${c.name}: 시험 발송 성공`); else setError({ message: `${c.name}: 시험 발송 실패 — ${r.error}` });
    } catch (e) { setError(e); }
  };
  const [daily, setDaily] = useState(null);
  const previewDaily = async (c) => {
    setError(null);
    try { setDaily({ name: c.name, text: (await get(`/api/notify/channels/${c.id}/daily-preview`)).text }); } catch (e) { setError(e); }
  };
  const remove = async (c) => {
    if (!window.confirm(`${c.name} 채널을 삭제할까요?`)) return;
    try { await del(`/api/notify/channels/${c.id}`); load(); } catch (e) { setError(e); }
  };

  return (
    <>
      <ErrorBox error={error} />
      {msg && <div className="ok">{msg}</div>}
      {form && (
        <Card title={form.id ? `채널 수정 — ${form.name}` : '새 알림 채널'}>
          <div className="form">
            <Field label="이름 *"><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="형식">
              <select value={form.format} onChange={(e) => setForm({ ...form, format: e.target.value })}>{FORMATS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select>
            </Field>
            <Field label={form.id ? '웹훅 URL(바꿀 때만 입력)' : '웹훅 URL * (https)'}>
              <input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder={form.id ? form.maskedUrl : 'https://'} />
            </Field>
          </div>
          <Field group label="보낼 이벤트(비우면 전부)">
            <div className="checks">{KINDS.map(([k, t]) => <label key={k}><input type="checkbox" checked={form.kinds.includes(k)} onChange={() => setForm({ ...form, kinds: toggleIn(form.kinds, k) })} />{t}</label>)}</div>
          </Field>
          <Field group label="보낼 때">
            <div className="checks">
              <label><input type="checkbox" checked={form.onOpen} onChange={() => setForm({ ...form, onOpen: !form.onOpen })} />발생</label>
              <label><input type="checkbox" checked={form.onClose} onChange={() => setForm({ ...form, onClose: !form.onClose })} />복구</label>
              <label><input type="checkbox" checked={form.enabled} onChange={() => setForm({ ...form, enabled: !form.enabled })} />사용</label>
            </div>
          </Field>
          <Field group label="묶기">
            <div className="checks">
              <label><input type="checkbox" checked={form.groupIncidents} onChange={() => setForm({ ...form, groupIncidents: !form.groupIncidents })} />사건 단위로 묶기 — 같은 데이터센터에서 10분 안에 이어진 이벤트는 첫 알림·확대(5·20·100건)·전부 복구만 보냄</label>
            </div>
          </Field>
          <Field label="분당 최대 발송(0 = 제한 없음)">
            <input type="number" min="0" max="600" value={form.ratePerMin} onChange={(e) => setForm({ ...form, ratePerMin: e.target.value === '' ? '' : Number(e.target.value) })} />
            <div className="muted small">넘치면 한도 안에서 앞 알림을 보내고 나머지는 한 건의 '알림 묶음' 으로 보냅니다.</div>
          </Field>
          <Field label="장비 태그 범위(비우면 전부)">
            <input value={form.tagFilter} onChange={(e) => setForm({ ...form, tagFilter: e.target.value })} placeholder="예: team:db -env:dev" />
            <div className="muted small">맞는 태그의 장비 이벤트만 보냅니다(팀별 채널). 태그 범위가 있으면 SLO·정책 요약은 보내지 않고, 사건으로 묶지 않고 이벤트마다 보냅니다.</div>
          </Field>
          <Field label="미확인 재알림(분, 0 = 끔)">
            <input type="number" min="0" max="10080" value={form.escalateMin} onChange={(e) => setForm({ ...form, escalateMin: e.target.value === '' ? '' : Number(e.target.value) })} />
            <div className="muted small">발생한 지 이 시간이 지나도록 아무도 ‘확인’ 하지 않은 열린 이벤트를 이 채널로 한 번 더 보냅니다(최근 24시간 이벤트만). 발생·복구를 끄면 재알림 전용 채널이 됩니다.</div>
          </Field>
          <Field label="아침 요약 시각(현지, 비우면 끔)">
            <input type="time" value={form.dailyAt} onChange={(e) => setForm({ ...form, dailyAt: e.target.value })} />
            <div className="muted small">하루 한 번 대상 법인의 진행 중 사건·열린 이벤트·지난 24시간·용량·오늘 일정·지금 당번을 수로만 보냅니다(장비 이름 없음). 이벤트 종류·태그 범위는 요약에 적용하지 않습니다.</div>
          </Field>
          <Field label="아침 요약 시간대(IANA)">
            <input value={form.dailyTz} placeholder="Asia/Seoul" onChange={(e) => setForm({ ...form, dailyTz: e.target.value })} />
          </Field>
          <Field group label="대상 법인">
            <div className="checks">
              <label><input type="checkbox" checked={form.targetAll} onChange={() => setForm({ ...form, targetAll: !form.targetAll })} />전 법인</label>
              {!form.targetAll && corps.map((c) => (
                <label key={c.id}><input type="checkbox" checked={form.targetCorpIds.includes(c.id)} onChange={() => setForm({ ...form, targetCorpIds: toggleIn(form.targetCorpIds, c.id) })} />{c.code}</label>
              ))}
            </div>
          </Field>
          <div className="actions" style={{ marginTop: 12 }}>
            <button className="primary" onClick={save} disabled={!form.name || (!form.id && !form.url)}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </Card>
      )}
      {daily && (
        <Card title={`아침 요약 미리보기 — ${daily.name}`} actions={<button onClick={() => setDaily(null)}>닫기</button>}>
          <pre className="daily-preview">{daily.text}</pre>
          <p className="muted small" style={{ marginBottom: 0 }}>지금 보낸다면 나갈 본문입니다(보내지 않았습니다). 포탈 주소를 정해 두었으면 아래에 링크 줄이 붙습니다.</p>
        </Card>
      )}
      <Card title={`알림 채널 ${rows.length}개`} actions={canEdit && !form && <button className="primary" onClick={() => setForm(EMPTY)}>새 채널</button>}>
        <p className="muted">장애·보고 끊김·임계 초과 이벤트가 열리고 닫힐 때 웹훅으로 보냅니다. 웹훅 URL 은 비밀이라 화면에는 주소 앞부분만 보입니다.</p>
        <Table
          rows={rows}
          columns={[
            { key: 'name', title: '채널' },
            { key: 'format', title: '형식', render: (c) => FORMATS.find(([k]) => k === c.format)?.[1] },
            { key: 'url', title: 'URL' },
            { key: 'kinds', title: '이벤트', sort: (c) => c.kinds.length, render: (c) => (c.kinds.length ? c.kinds.map((k) => KINDS.find(([x]) => x === k)?.[1]).join(', ') : '전부') },
            { key: 'phase', title: '단계', nosort: true, render: (c) => `${[c.onOpen && '발생', c.onClose && '복구', c.escalateMin && `미확인 ${c.escalateMin}분 재알림`, c.dailyAt && `아침 요약 ${c.dailyAt}${c.dailyTz !== 'Asia/Seoul' ? `(${c.dailyTz})` : ''}`].filter(Boolean).join('·')}${c.groupIncidents ? ' · 사건 묶기' : ''}${c.ratePerMin ? ` · 분당 ${c.ratePerMin}건` : ''}` },
            { key: 'tags', title: '태그 범위', sort: (c) => c.tagFilter || null, render: (c) => (c.tagFilter ? <code>{c.tagFilter}</code> : '—') },
            { key: 'target', title: '대상', sort: (c) => (c.targetAll ? '' : c.targetCorpIds.map(corpCode).join(',')), render: (c) => (c.targetAll ? '전 법인' : c.targetCorpIds.map(corpCode).join(', ')) },
            { key: 'enabled', title: '상태', render: (c) => (c.enabled ? <span className="badge good">사용</span> : <span className="badge">중지</span>) },
            { key: 'health', title: '전송', sort: (c) => ({ failing: 0, ok: 1, idle: 2 }[c.health?.state] ?? 3), render: (c) => <ChannelHealth h={c.health} /> },
            ...(canEdit ? [{
              key: 'act', title: '', nosort: true,
              render: (c) => (
                <div className="actions">
                  <button onClick={() => test(c)}>시험 발송</button>
                  <button onClick={() => previewDaily(c)}>요약 미리보기</button>
                  <button onClick={() => setForm({ ...c, maskedUrl: c.url, url: '' })}>수정</button>
                  <button className="danger" onClick={() => remove(c)}>삭제</button>
                </div>
              ),
            }] : []),
          ]}
        />
      </Card>
      <RoutePreview />
      <PortalSettings canEdit={canEdit} />
      <FlapSettings canEdit={canEdit} />
      <VcMaintSettings canEdit={canEdit} />
      <Card title="최근 발송" actions={<button onClick={load}>새로고침</button>}>
        <Table
          rows={outbox}
          limit={50}
          empty="아직 보낸 알림이 없습니다."
          columns={[
            { key: 'createdAt', title: '시각', render: (o) => fmtTime(o.createdAt) },
            { key: 'channel', title: '채널' },
            { key: 'status', title: '결과', render: (o) => <span className={`badge ${STATUS[o.status]?.[1] || ''}`}>{o.status === 'pending' && o.attempts ? '재시도 대기' : STATUS[o.status]?.[0] || o.status}</span> },
            { key: 'attempts', title: '시도' },
            { key: 'text', title: '내용' },
            { key: 'lastError', title: '오류' },
          ]}
        />
      </Card>
    </>
  );
}

/** 플래핑 억제(전사) — 같은 장비·같은 종류가 짧은 시간에 반복해 열리면 알림을 한 번만 보내고 멈춘다. 중앙 역할만 보이고, 바꾸기는 중앙 관리자. */
function FlapSettings({ canEdit }) {
  const [v, setV] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/settings/alerting').then(setV, () => setV(false)); }, []);
  if (!v) return null; // 중앙 역할이 아니면(403) 보이지 않는다
  const save = async () => {
    try { setV({ ...v, ...(await put('/api/settings/alerting', { flapCount: Number(form.flapCount), flapWindowMin: Number(form.flapWindowMin) })) }); setForm(null); setError(null); } catch (e) { setError(e); }
  };
  return (
    <Card title="플래핑 억제" actions={canEdit && !form && <button onClick={() => setForm({ flapCount: v.flapCount, flapWindowMin: v.flapWindowMin })}>수정</button>}>
      <ErrorBox error={error} />
      <p className="muted">
        같은 장비의 같은 이벤트가 짧은 시간에 여러 번 열렸다 닫히면(플래핑) 알림이 쏟아집니다. 정한 횟수에 이르면 ‘플래핑’ 알림을 한 번 보내고,
        잦아들 때까지 그 장비·종류의 발생·복구 알림을 멈춥니다. 이벤트 기록과 사건 묶기는 그대로이고, 오래 열린 채 확인되지 않으면 미확인 재알림은 갑니다.
      </p>
      {form ? (
        <div className="subform">
          <div className="form">
            <Field label="판정 횟수(0 = 끔, 3~20)"><input type="number" min="0" max="20" value={form.flapCount} onChange={(e) => setForm({ ...form, flapCount: e.target.value })} /></Field>
            <Field label="판정 시간(분, 10~1440)"><input type="number" min="10" max="1440" value={form.flapWindowMin} onChange={(e) => setForm({ ...form, flapWindowMin: e.target.value })} /></Field>
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={save}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </div>
      ) : (
        <p style={{ marginBottom: 0 }}>{v.flapCount ? <>지금: <b>{v.flapWindowMin}분 안에 {v.flapCount}번</b> 열리면 플래핑으로 봅니다.</> : <b>꺼짐</b>}</p>
      )}
    </Card>
  );
}

/** vCenter 유지보수 모드(전사) — 유지보수 모드인 ESXi 호스트 알림 무음, '오래됨' 기준 일수. 중앙 역할만 보이고, 바꾸기는 중앙 관리자. */
function VcMaintSettings({ canEdit }) {
  const [v, setV] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/settings/alerting').then(setV, () => setV(false)); }, []);
  if (!v) return null;
  const save = async () => {
    try { setV({ ...v, ...(await put('/api/settings/alerting', { vcMaintMute: form.vcMaintMute, maintLongDays: Number(form.maintLongDays) })) }); setForm(null); setError(null); } catch (e) { setError(e); }
  };
  return (
    <Card title="vCenter 유지보수 모드" actions={canEdit && !form && <button onClick={() => setForm({ vcMaintMute: v.vcMaintMute, maintLongDays: v.maintLongDays })}>수정</button>}>
      <ErrorBox error={error} />
      <p className="muted">
        vCenter 에서 유지보수 모드로 둔 ESXi 호스트는 패치·재부팅 중 ‘응답 없음’ 이 나는 것이 정상입니다. 무음을 켜 두면 그동안 그 호스트의 알림을 보내지 않습니다(이벤트는 남김 · 엣지 0.7.0 부터).
        정한 일수를 넘긴 호스트는 용량 화면과 아침 요약에 ‘오래됨’ 으로 보입니다 — 클러스터 여유에서 빠진 채 잊히지 않게.
      </p>
      {form ? (
        <div className="subform">
          <div className="form">
            <Field label="알림"><label className="inline-check"><input type="checkbox" checked={form.vcMaintMute} onChange={(e) => setForm({ ...form, vcMaintMute: e.target.checked })} /> 유지보수 모드 동안 무음</label></Field>
            <Field label="오래됨 기준(일, 1~90)"><input type="number" min="1" max="90" value={form.maintLongDays} onChange={(e) => setForm({ ...form, maintLongDays: e.target.value })} /></Field>
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={save}>저장</button>
            <button onClick={() => setForm(null)}>취소</button>
          </div>
        </div>
      ) : (
        <p style={{ marginBottom: 0 }}>지금: 무음 <b>{v.vcMaintMute ? '켬' : '끔'}</b> · <b>{v.maintLongDays}일</b> 넘으면 오래됨.</p>
      )}
    </Card>
  );
}

const DEVICE_KINDS = KINDS.filter(([k]) => !['slo', 'policy', 'agent'].includes(k));

/** 알림 경로 시험 — 장비·이벤트 종류를 고르면 지금 열릴 때 받을 채널과 못 받는 이유를 보여 준다(보내지 않음). */
function RoutePreview() {
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [dev, setDev] = useState(null);
  const [kind, setKind] = useState('down');
  const [phase, setPhase] = useState('open');
  const [r, setR] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);
  const run = useRef(0);
  useEffect(() => {
    const my = (seq.current += 1);
    if (q.trim().length < 2) { setFound([]); return undefined; }
    const h = setTimeout(() => get(`/api/search?q=${encodeURIComponent(q.trim())}`).then((x) => { if (my === seq.current) setFound(x.devices); }, () => {}), 200);
    return () => clearTimeout(h);
  }, [q]);
  useEffect(() => {
    if (!dev) { setR(null); return; }
    const my = (run.current += 1);
    setError(null);
    get(`/api/notify/route-preview?deviceId=${dev.id}&kind=${encodeURIComponent(kind)}&phase=${phase}`)
      .then((x) => { if (my === run.current) setR(x); }, (e) => { if (my === run.current) { setR(null); setError(e); } });
  }, [dev, kind, phase]);
  const receiving = r ? r.channels.filter((c) => c.receives) : [];
  return (
    <Card title="알림 경로 시험">
      <p className="muted" style={{ marginTop: 0 }}>장비와 이벤트 종류를 고르면, 지금 그 이벤트가 열리거나 닫힐 때 어느 채널이 받는지와 받지 않는 이유를 보여 줍니다. 실제로 보내지는 않습니다.</p>
      <div className="form">
        <Field label="장비">
          {dev ? (
            <span className="chip saved">{dev.name} <span className="muted">{dev.corpCode}</span>
              <button type="button" className="linkish" aria-label="장비 다시 고르기" onClick={() => { setDev(null); setQ(''); }}>×</button>
            </span>
          ) : <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="장비 이름·주소로 찾기 (2자 이상)" aria-label="장비 찾기" />}
        </Field>
        <Field label="이벤트 종류">
          <select value={kind} onChange={(e) => setKind(e.target.value)}>{DEVICE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </Field>
        <Field label="단계">
          <select value={phase} onChange={(e) => setPhase(e.target.value)}><option value="open">발생</option><option value="close">복구</option></select>
        </Field>
      </div>
      {!dev && found.length > 0 && (
        <div className="pick-results">
          {found.map((d) => (
            <button type="button" key={d.id} onClick={() => { setDev({ id: d.id, name: d.name, corpCode: d.corpCode }); setFound([]); }}>
              <b className="qs-m">{d.name}</b><span className="qs-s muted">{d.corpCode} · {d.dcCode} · {d.mgmtAddress}</span>
            </button>
          ))}
        </div>
      )}
      <ErrorBox error={error} />
      {r && (
        <div style={{ marginTop: 10 }}>
          <p style={{ margin: '0 0 8px' }}>
            {r.blocked === 'muted' && <><span className="badge">무음</span> 점검 중이라 기록만 하고 보내지 않습니다{r.mute.reason ? ` — ${r.mute.reason}` : ''}{r.mute.until ? ` (${fmtTime(r.mute.until)}까지)` : ''}.</>}
            {r.blocked === 'suppressed' && <><span className="badge">상위 장애</span> 상위 장비 {r.suppressedBy.deviceName} 가 장애 중이라 기록만 하고 보내지 않습니다.</>}
            {!r.blocked && (r.sendCount ? <><b>{r.sendCount}개 채널</b>이 받습니다: {receiving.map((c) => c.name).join(', ')}</> : <><span className="badge warn">받는 채널 없음</span> 이 이벤트는 어느 채널로도 가지 않습니다{r.channels.length ? '' : ' — 알림 채널이 아직 없습니다'}.</>)}
            {r.oncall && <span className="muted"> · 지금 당번 {r.oncall.username}{r.oncall.autoAssign ? '(새 사건이면 담당자로 지정)' : ''}</span>}
          </p>
          {r.channels.length > 0 && <Table
            rows={r.channels}
            columns={[
              { key: 'name', title: '채널', render: (c) => <>{c.name} <span className="muted small">{c.format}</span></> },
              { key: 'receives', title: '받음', sort: (c) => (c.receives ? 0 : 1), render: (c) => (c.receives ? <span className="badge good">받음</span> : <span className="badge">안 받음</span>) },
              { key: 'reason', title: '이유·참고', render: (c) => (c.receives
                ? [c.grouped ? '사건으로 묶일 수 있음(첫 알림·확대·복구만)' : '', c.escalateMin ? `확인 없으면 ${c.escalateMin}분 뒤 재알림` : '', c.ratePerMin ? `분당 ${c.ratePerMin}건 넘으면 묶음` : ''].filter(Boolean).join(' · ') || '—'
                : c.reason) },
            ]}
          />}
        </div>
      )}
    </Card>
  );
}

/** 포탈 주소(전사) — 알림 본문에 '포탈에서 보기' 링크를 붙인다. 비우면 링크 없음. 중앙 역할만 보이고, 바꾸기는 중앙 관리자. */
function PortalSettings({ canEdit }) {
  const [v, setV] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get('/api/settings/portal').then(setV, () => setV(false)); }, []);
  if (!v) return null; // 중앙 역할이 아니면(403) 보이지 않는다
  const save = async () => {
    try { setV(await put('/api/settings/portal', { baseUrl: form })); setForm(null); setError(null); } catch (e) { setError(e); }
  };
  let path = window.location.pathname;
  while (path.endsWith('/')) path = path.slice(0, -1);
  const here = `${window.location.origin}${path}`;
  return (
    <Card title="알림의 포탈 링크" actions={canEdit && form === null && <button onClick={() => setForm(v.baseUrl || '')}>수정</button>}>
      <ErrorBox error={error} />
      <p className="muted">
        알림을 받은 사람이 채팅에서 바로 그 이벤트의 대응 가이드·사건·SLO 화면으로 가도록, 알림 끝에 ‘포탈에서 보기’ 링크를 붙입니다.
        서버는 바깥에서 자기 주소를 알 수 없으므로 사람들이 여는 포탈 주소를 적어 주세요. 비우면 링크 없이 보냅니다.
      </p>
      {form !== null ? (
        <div className="subform">
          <div className="form">
            <Field label="포탈 주소(http·https, ? # 없이)"><input value={form} placeholder="https://dvc.example.com" maxLength={200} onChange={(e) => setForm(e.target.value)} /></Field>
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button className="primary" onClick={save}>저장</button>
            {!form && <button onClick={() => setForm(here)} title="지금 이 브라우저에서 연 주소">지금 주소 넣기</button>}
            <button onClick={() => { setForm(null); setError(null); }}>취소</button>
          </div>
        </div>
      ) : (
        <p style={{ marginBottom: 0, overflowWrap: 'anywhere' }}>{v.baseUrl ? <>지금: <b>{v.baseUrl}</b> — 예 {v.baseUrl}/#/corps/1/events/123</> : <b>정하지 않음(링크 없음)</b>}</p>
      )}
    </Card>
  );
}

/** 채널 전송 상태 — 최근 끝난 전송이 실패면 빨간 배지와 오류, 24시간 성공·실패 수. */
function ChannelHealth({ h }) {
  if (!h) return '—';
  const counts = `24시간 ${h.sent24h}건${h.failed24h ? ` · 실패 ${h.failed24h}` : ''}`;
  if (h.state === 'failing') {
    return (
      <span title={`${h.lastError}${h.lastSentAt ? `\n마지막 성공 ${fmtTime(h.lastSentAt)}` : '\n성공한 적 없음'}`}>
        <span className="badge bad">{h.retrying ? '재시도 중' : '실패 중'}</span> <span className="muted small">{h.lastError.slice(0, 40)}</span>
      </span>
    );
  }
  if (h.state === 'idle') return <span className="muted small">보낸 적 없음</span>;
  return <span className="muted small" title={`마지막 성공 ${fmtTime(h.lastSentAt)}`}>정상 · {counts}</span>;
}
