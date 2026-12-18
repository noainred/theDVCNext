// 사건(incident) — 이벤트를 '같은 법인 · 같은 데이터센터 · 짧은 간격(CORRELATION_WINDOW)' 으로 묶는다.
//   알림은 사건 단위로 보낼 수 있고(첫 이벤트 · 확대 · 전부 복구), 화면은 사건마다 요약과 원인 후보를 보여 준다.
//   원인 후보는 외부 전송 없이 규칙·통계로 만든 '추정' 이다(근거를 함께 싣는다).
import { autoAssignee } from '../oncall/rotation.js';
import { changesAround } from './changes.js';

export const CORRELATION_WINDOW_MS = 10 * 60000;
export const GROWTH_MILESTONES = [5, 20, 100, 500];

/** 새로 열린 이벤트를 사건에 붙인다(트랜잭션 안에서). → { incidentId, first, count } */
export function assignIncident(db, eventId, corpId, deviceId, at) {
  const dc = db.prepare('SELECT datacenter_id FROM devices WHERE id = ?').get(deviceId)?.datacenter_id ?? null;
  let inc = db.prepare(`SELECT id, event_count FROM incidents WHERE corp_id = ? AND datacenter_id IS ? AND closed_at IS NULL AND last_event_at >= ?
    ORDER BY last_event_at DESC LIMIT 1`).get(corpId, dc, at - CORRELATION_WINDOW_MS);
  if (inc) {
    db.prepare('UPDATE incidents SET last_event_at = MAX(last_event_at, ?), event_count = event_count + 1 WHERE id = ?').run(at, inc.id);
  } else {
    // 당번 자동 지정 — 순번이 '자동 지정' 이고 지금 당번이 유효한 후보일 때만. 실패해도 사건은 연다.
    let assignee = null;
    try { assignee = autoAssignee(db, corpId, at); } catch { assignee = null; }
    const r = db.prepare('INSERT INTO incidents (corp_id, datacenter_id, opened_at, last_event_at, event_count, assignee_id, assigned_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(corpId, dc, at, at, assignee, assignee ? at : null);
    inc = { id: Number(r.lastInsertRowid), event_count: 0 };
  }
  db.prepare('UPDATE events SET incident_id = ? WHERE id = ?').run(inc.id, eventId);
  return { incidentId: inc.id, first: inc.event_count === 0, count: inc.event_count + 1 };
}

/** 이벤트가 닫힌 뒤 — 사건의 이벤트가 모두 닫혔으면 사건을 닫는다. → 닫았으면 true */
export function closeIncidentIfDone(db, incidentId, at) {
  if (!incidentId) return false;
  const open = db.prepare('SELECT 1 FROM events WHERE incident_id = ? AND ended_at IS NULL LIMIT 1').get(incidentId);
  if (open) return false;
  return db.prepare('UPDATE incidents SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(at, incidentId).changes > 0;
}

const KIND_KO = { down: '장애', stale: '보고 끊김', 'breach:cpu': 'CPU 임계', 'breach:memory': '메모리 임계', 'breach:disk': '디스크 임계', 'breach:ready': 'CPU 준비율 임계', 'breach:latency': '디스크 지연 임계', hardware: '하드웨어', cert: '인증서 만료', forecast: '용량 예고', port: '포트 err-disabled', port_errors: '포트 오류', check: '서비스 점검', log: '심각 로그', datastore: '데이터스토어', cluster: '클러스터 N+1', vcalarm: 'vCenter 경보', appliance: 'vCenter 어플라이언스', bmclog: 'BMC 새 위험 기록' };
const TYPE_KO = { vcenter: 'vCenter', esxi_host: 'ESXi', server: '서버', storage: '스토리지', network: '네트워크', san_switch: 'SAN 스위치', other: '기타' };
const UPSTREAM = new Set(['network', 'san_switch', 'storage', 'vcenter']);
const fmtDur = (ms) => (ms < 60000 ? '1분 미만' : ms < 3600000 ? `${Math.round(ms / 60000)}분` : `${Math.round(ms / 360000) / 10}시간`);
const subnet24 = (addr) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}(?::\d+)?$/.exec(String(addr || '').trim()); return m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : null; };

/** 사건 분석 — 요약 문장 · 원인 후보(근거·확신도) · 영향 장비. 순수 계산(DB 읽기만). */
export function analyzeIncident(db, inc) {
  const events = db.prepare(`SELECT e.*, d.name AS device_name, d.type AS device_type, d.tags, d.mgmt_address FROM events e JOIN devices d ON d.id = e.device_id
    WHERE e.incident_id = ? ORDER BY e.started_at, e.id`).all(inc.id);
  const dc = inc.datacenter_id ? db.prepare('SELECT code, name FROM datacenters WHERE id = ?').get(inc.datacenter_id) : null;
  const devices = new Map();
  for (const e of events) {
    if (!devices.has(e.device_id)) devices.set(e.device_id, { id: e.device_id, name: e.device_name, type: e.device_type, tags: e.tags ? e.tags.split(' ') : [], addr: e.mgmt_address, kinds: new Set(), firstAt: e.started_at });
    devices.get(e.device_id).kinds.add(e.kind);
  }
  const devs = [...devices.values()];
  const byKind = {};
  for (const e of events) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  const end = inc.closed_at || Date.now();
  const kindText = Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${KIND_KO[k] || k} ${n}`).join(', ');
  const typeCount = {};
  for (const d of devs) typeCount[d.type] = (typeCount[d.type] || 0) + 1;
  const first = events[0];
  const summary = events.length
    ? `${dc ? `${dc.code}에서 ` : ''}${fmtDur(Math.max(inc.last_event_at - inc.opened_at, 0))} 동안 장비 ${devs.length}대에 이벤트 ${events.length}건(${kindText}). `
      + `처음: ${first.device_name} ${KIND_KO[first.kind] || first.kind}. 영향 종류: ${Object.entries(typeCount).map(([t, n]) => `${TYPE_KO[t] || t} ${n}`).join(', ')}. `
      + (inc.closed_at ? `모두 복구됨(전체 ${fmtDur(end - inc.opened_at)}).` : `열린 이벤트 ${events.filter((e) => e.ended_at === null).length}건.`)
    : '이벤트가 없습니다.';

  const hyps = [];
  const total = devs.length;
  // 1) 보고 끊김이 대부분 — 엣지·회선 문제
  if ((byKind.stale || 0) >= Math.max(2, events.length * 0.6)) {
    hyps.push({ title: '엣지 또는 엣지↔중앙 회선 문제', confidence: total >= 3 ? 'high' : 'medium',
      evidence: [`이벤트 ${events.length}건 중 보고 끊김 ${byKind.stale}건`, '장비 자체 장애보다 수집 경로가 끊겼을 가능성이 큼 — 엣지 상태(운영 탭)를 먼저 확인'] });
  }
  // 1-1) 등록된 의존 관계 — 상위 장비가 장애인 동안 열린 하위 장비 이벤트(알림 억제됨)
  const sup = events.filter((e) => e.suppressed_by);
  if (sup.length) {
    const roots = new Map();
    for (const e of sup) roots.set(e.suppressed_by, (roots.get(e.suppressed_by) || new Set()).add(e.device_id));
    const [rootId, kids] = [...roots].sort((a, b) => b[1].size - a[1].size)[0];
    const root = db.prepare('SELECT e.kind, d.name, d.type FROM events e JOIN devices d ON d.id = e.device_id WHERE e.id = ?').get(rootId);
    if (root) {
      hyps.push({ title: `상위 장비 장애: ${root.name}(${TYPE_KO[root.type] || root.type})`, confidence: 'high',
        evidence: [`등록된 의존 관계상 ${root.name} 아래 장비 ${kids.size}대가 ${root.name} ${KIND_KO[root.kind] || root.kind} 동안 이어서 이상 — 하위 장비 알림은 억제됨`,
          `${root.name}을(를) 먼저 복구하면 하위 장비도 함께 회복될 가능성이 큼`] });
    }
  }
  // 2) 먼저 죽은 상위 장비(네트워크·SAN·스토리지·vCenter) 뒤로 다른 장비가 따라 죽음 — 연쇄
  const downs = events.filter((e) => e.kind === 'down');
  if (downs.length >= 2 && UPSTREAM.has(downs[0].device_type)) {
    const after = new Set(downs.slice(1).map((e) => e.device_id)).size;
    hyps.push({ title: `선행 장애: ${downs[0].device_name}(${TYPE_KO[downs[0].device_type]})`, confidence: after >= 3 ? 'high' : 'medium',
      evidence: [`가장 먼저 장애가 난 장비가 다른 장비들이 의존하는 ${TYPE_KO[downs[0].device_type]}`, `그 뒤 ${fmtDur(downs[downs.length - 1].started_at - downs[0].started_at)} 안에 장비 ${after}대가 이어서 장애`] });
  }
  // 3) 공통 태그 — 영향 장비 대부분이 가졌고 데이터센터 전체 대비 몰려 있는 태그(랙·클러스터·스위치 등)
  if (total >= 3) {
    const all = db.prepare('SELECT tags FROM devices WHERE corp_id = ? AND (datacenter_id IS ? OR ? IS NULL)').all(inc.corp_id, inc.datacenter_id, inc.datacenter_id);
    const base = new Map();
    for (const r of all) for (const t of (r.tags ? r.tags.split(' ') : [])) base.set(t, (base.get(t) || 0) + 1);
    const hit = new Map();
    for (const d of devs) for (const t of d.tags) hit.set(t, (hit.get(t) || 0) + 1);
    let best = null;
    for (const [t, n] of hit) {
      const cov = n / total;
      const lift = cov / ((base.get(t) || n) / Math.max(all.length, 1));
      if (cov >= 0.8 && lift >= 1.5 && (!best || cov * lift > best.score)) best = { tag: t, n, cov, lift, score: cov * lift, inDc: base.get(t) || n };
    }
    if (best) {
      hyps.push({ title: `공통 요소 장애: 태그 ${best.tag}`, confidence: best.cov >= 0.95 && best.lift >= 3 ? 'high' : 'medium',
        evidence: [`영향 장비 ${total}대 중 ${best.n}대(${Math.round(best.cov * 100)}%)가 ${best.tag}`, `데이터센터 전체에서 ${best.tag} 장비는 ${best.inDc}/${all.length}대 — 평소 비율보다 ${best.lift.toFixed(1)}배 몰림`, '그 태그가 가리키는 랙·클러스터의 공통 스위치·전원·스토리지를 먼저 확인'] });
    }
  }
  // 4) 같은 관리망 대역
  if (downs.length >= 3) {
    const nets = new Map();
    for (const e of downs) { const n = subnet24(e.mgmt_address); if (n) nets.set(n, (nets.get(n) || 0) + 1); }
    const top = [...nets].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 3 && top[1] / downs.length >= 0.8) {
      hyps.push({ title: `관리망 ${top[0]} 네트워크 문제`, confidence: 'medium', evidence: [`장애 장비 ${downs.length}대 중 ${top[1]}대가 같은 /24 대역`, '해당 대역의 L2/L3 스위치·게이트웨이 상태 확인'] });
    }
  }
  // 5) 하드웨어 — 전원·냉각
  const hw = events.filter((e) => e.kind === 'hardware');
  if (hw.length) {
    const psu = hw.filter((e) => /전원공급장치/.test(e.detail)).length;
    const cool = hw.filter((e) => /팬|온도/.test(e.detail)).length;
    if (psu >= 2) hyps.push({ title: '전원 계통(PDU·UPS) 문제', confidence: 'medium', evidence: [`장비 ${psu}대에서 전원공급장치 이상이 함께 발생`, '같은 PDU·UPS 계통이면 공통 원인일 가능성'] });
    if (cool >= 2) hyps.push({ title: '냉각(공조) 문제', confidence: 'medium', evidence: [`장비 ${cool}대에서 팬·온도 이상이 함께 발생`, '해당 구역 공조·핫스팟 확인'] });
    if (hw.length === 1 && !psu && !cool) hyps.push({ title: `개별 하드웨어 이상: ${hw[0].device_name}`, confidence: 'medium', evidence: [hw[0].detail] });
  }
  // 6) 여러 장비가 같은 지표 임계 초과 — 부하
  for (const m of ['cpu', 'memory', 'disk']) {
    const n = new Set(events.filter((e) => e.kind === `breach:${m}`).map((e) => e.device_id)).size;
    if (n >= 3) hyps.push({ title: `${KIND_KO[`breach:${m}`]} 동시 초과 — 공통 부하`, confidence: 'low', evidence: [`장비 ${n}대가 비슷한 시각에 같은 지표 임계 초과`, m === 'disk' ? '공유 스토리지·로그 급증 확인' : '배치 작업·트래픽 급증·VM 몰림 확인'] });
  }
  // 7) 변경 직후 — 영향 장비의 구성(펌웨어·OS 등 엣지가 관측한 것)이 사건 직전 2시간 안에 바뀌었으면.
  //    포탈 등록 정보 수정(담당자·태그 등)은 장비 동작을 바꾸지 않으므로 목록에만 보이고 원인 후보로 삼지 않는다.
  const ref = events.length ? Math.min(inc.opened_at, events[0].started_at) : inc.opened_at;
  const recentChanges = events.length ? changesAround(db, inc, new Set(devs.map((d) => d.id)), ref) : [];
  const before = recentChanges.filter((c) => c.affected && c.source === 'config' && c.ts <= ref);
  if (before.length) {
    const c = before[0]; // 영향 장비 중 가장 최근 변경
    const gap = ref - c.ts;
    const firstDev = first && c.deviceId === first.device_id;
    hyps.push({ title: `변경 직후 장애: ${c.deviceName} ${c.title}`, confidence: gap <= 30 * 60000 && firstDev ? 'high' : 'medium',
      evidence: [`사건 ${fmtDur(gap)} 전 ${c.deviceName} — ${c.title}${c.detail ? `(${c.detail})` : ''}${c.user ? ` · ${c.user}` : ''}`,
        firstDev ? '그 장비가 사건에서 가장 먼저 이상을 보임' : `영향 장비 중 사건 전 2시간 안에 바뀐 장비 ${new Set(before.map((x) => x.deviceId)).size}대`,
        '변경 내용을 되돌렸을 때 회복되는지, 변경 기록·작업 계획을 먼저 확인'] });
  }
  if (!hyps.length && total === 1) {
    hyps.push({ title: `단일 장비 문제: ${first.device_name}`, confidence: 'low', evidence: ['같은 시간대에 함께 영향을 받은 장비가 없음'] });
  } else if (!hyps.length && total > 1) {
    hyps.push({ title: '동시 발생 — 뚜렷한 공통 원인 없음', confidence: 'low',
      evidence: [`장비 ${total}대에서 ${CORRELATION_WINDOW_MS / 60000}분 안에 이어 발생했지만 장비 종류·태그·관리망 대역에 공통점이 약함`, '우연히 겹친 개별 문제일 수 있음 — 장비별로 확인'] });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  hyps.sort((a, b) => rank[a.confidence] - rank[b.confidence]);
  return {
    summary,
    datacenter: dc ? { id: inc.datacenter_id, code: dc.code, name: dc.name } : null,
    hypotheses: hyps,
    byKind,
    devices: devs.map((d) => ({ id: d.id, name: d.name, type: d.type, kinds: [...d.kinds], firstAt: d.firstAt })),
    recentChanges,
    events,
  };
}
