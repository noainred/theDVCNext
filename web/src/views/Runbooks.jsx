import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del, fmtTime, label } from '../api.js';
import Table from '../components/Table.jsx';
import { ErrorBox, Card, Field } from '../components/ui.jsx';

const KINDS = [['down', '장애'], ['stale', '보고 끊김'], ['breach:cpu', 'CPU 임계 초과'], ['breach:memory', '메모리 임계 초과'], ['breach:disk', '디스크 임계 초과'], ['breach:ready', 'CPU 준비율 임계 초과'], ['breach:latency', '디스크 지연 임계 초과'], ['hardware', '하드웨어 이상'], ['cert', '인증서 만료 임박'], ['forecast', '용량 가득 참 예고'], ['port', '스위치 포트 err-disabled'], ['port_errors', '스위치 포트 오류 증가'], ['check', '서비스 점검 실패'], ['log', '심각 로그(syslog)'], ['datastore', '데이터스토어 용량'], ['cluster', '클러스터 N+1 부족'], ['vcalarm', 'vCenter 경보'], ['appliance', 'vCenter 어플라이언스 상태'], ['bmclog', 'BMC 새 위험 기록']];
const TYPES = ['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other'];
const EMPTY = { kind: 'down', deviceType: '', tagFilter: '', title: '', steps: '' };

/**
 * 운영 가이드 관리 — corp 가 없으면 전사(전 법인) 가이드, 있으면 그 법인 가이드.
 * 쓰기는 서버가 판정한다(전사 = 중앙 관리자, 법인 = 그 법인 관리자). 목록의 canEdit 로 버튼을 연다.
 */
export default function Runbooks({ corp = null, canCreate }) {
  const [rows, setRows] = useState(null);
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(() => get('/api/runbooks').then((all) => setRows(all.filter((r) => (corp ? r.corpId === corp.id : r.corpId === null))), setError), [corp]);
  useEffect(() => { load(); }, [load]);
  const save = async () => {
    setError(null);
    const body = { kind: form.kind, deviceType: form.deviceType, tagFilter: form.tagFilter, title: form.title, steps: form.steps };
    try {
      if (form.id) await patch(`/api/runbooks/${form.id}`, body);
      else await post('/api/runbooks', { ...body, corpId: corp ? corp.id : null });
      setForm(null); load();
    } catch (e) { setError(e); }
  };
  const remove = async (r) => {
    if (!window.confirm(`'${r.title}' 가이드를 지울까요?`)) return;
    try { await del(`/api/runbooks/${r.id}`); load(); } catch (e) { setError(e); }
  };
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const title = corp ? '법인 대응 가이드' : '전사 대응 가이드';
  return (
    <Card title={rows ? `${title} ${rows.length}건` : title} actions={canCreate && !form && <button className="primary" onClick={() => setForm({ ...EMPTY })}>가이드 등록</button>}>
      <ErrorBox error={error} />
      <p className="muted" style={{ marginTop: 0 }}>
        이벤트가 나면 이벤트 화면의 대응 가이드에 기본 점검 순서와 함께 보입니다. {corp ? '이 법인 장비에만 적용됩니다.' : '전 법인에 적용됩니다.'} 종류·태그 범위를 비우면 그 이벤트 전부에 맞습니다.
      </p>
      {form && (
        <div className="subform">
          <div className="form">
            <Field label="이벤트"><select value={form.kind} onChange={set('kind')}>{KINDS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</select></Field>
            <Field label="장비 종류"><select value={form.deviceType} onChange={set('deviceType')}><option value="">전체</option>{TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}</select></Field>
            <Field label="태그 범위"><input value={form.tagFilter} onChange={set('tagFilter')} placeholder="비우면 전체 (예: env:prod)" maxLength={200} /></Field>
            <Field label="제목"><input value={form.title} onChange={set('title')} maxLength={120} /></Field>
          </div>
          <Field label="단계(한 줄에 하나)"><textarea rows={6} value={form.steps} onChange={set('steps')} placeholder={'담당자 호출\n콘솔 확인'} /></Field>
          <div className="actions" style={{ marginTop: 10 }}><button className="primary" onClick={save} disabled={!form.title.trim() || !form.steps.trim()}>{form.id ? '저장' : '등록'}</button><button onClick={() => setForm(null)}>취소</button></div>
        </div>
      )}
      {rows && (
        <Table
          rows={rows}
          empty="등록한 가이드가 없습니다 — 기본 점검 순서만 보입니다."
          columns={[
            { key: 'kindLabel', title: '이벤트' },
            { key: 'deviceType', title: '장비 종류', render: (r) => (r.deviceType ? label(r.deviceType) : '전체') },
            { key: 'tagFilter', title: '태그 범위', render: (r) => r.tagFilter || '—' },
            { key: 'title', title: '제목' },
            { key: 'steps', title: '단계', sort: (r) => r.steps.length, render: (r) => `${r.steps.length}단계` },
            { key: 'updatedAt', title: '수정', render: (r) => <span title={fmtTime(r.updatedAt)}>{r.updatedBy}</span> },
            { key: 'act', title: '', nosort: true, render: (r) => (r.canEdit ? <span className="actions" style={{ flexWrap: "nowrap" }}><button onClick={() => setForm({ id: r.id, kind: r.kind, deviceType: r.deviceType || '', tagFilter: r.tagFilter, title: r.title, steps: r.steps.join('\n') })}>수정</button><button onClick={() => remove(r)}>삭제</button></span> : null) },
          ]}
        />
      )}
    </Card>
  );
}
