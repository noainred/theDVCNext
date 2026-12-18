// 사건 회고(포스트모템) 초안 — 외부 전송 없이 사건 데이터로 마크다운 템플릿을 채운다.
//   개요(기간·영향·담당) · 요약 · 지표(첫 확인까지·전체 복구까지) · 원인 후보(추정) · 직전 변경 · 시간순 기록(이벤트·확인·복구·조치) · 조치 기록 · 후속 조치(빈 칸).
// 사람이 다듬어 쓰는 초안이다 — 원인을 단정하는 문장을 만들지 않는다. 시각은 요청한 IANA 시간대(기본 Asia/Seoul)로 적는다.
import { analyzeIncident } from './incidents.js';
import { KIND_LABEL } from '../edge/events.js';
import { incidentTimeline } from './timeline.js';

const MAX_TIMELINE = 200;
const CONF_KO = { high: '높음', medium: '보통', low: '낮음' };
const TYPE_KO = { vcenter: 'vCenter', esxi_host: 'ESXi', server: '서버', storage: '스토리지', network: '네트워크', san_switch: 'SAN 스위치', other: '기타' };

const dur = (ms) => {
  if (ms == null) return '—';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}시간 ${m % 60}분` : `${Math.floor(h / 24)}일 ${h % 24}시간`;
};
// 마크다운 표·목록을 깨는 문자만 막는다(줄바꿈·파이프).
const md = (s, max = 300) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').slice(0, max);

export function postmortemMarkdown(db, inc, { tz = 'Asia/Seoul', at = Date.now() } = {}) {
  const fmt = new Intl.DateTimeFormat('ko-KR', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const t = (ms) => (ms == null ? '—' : fmt.format(new Date(ms)));
  const a = analyzeIncident(db, inc);
  const corp = db.prepare('SELECT code, name FROM corporations WHERE id = ?').get(inc.corp_id);
  const assignee = inc.assignee_id ? db.prepare('SELECT username FROM users WHERE id = ?').get(inc.assignee_id)?.username : null;
  const evs = db.prepare(`SELECT e.*, d.name AS device_name, u.username AS acked_name FROM events e JOIN devices d ON d.id = e.device_id
    LEFT JOIN users u ON u.id = e.acked_by WHERE e.incident_id = ? ORDER BY e.started_at, e.id`).all(inc.id);
  const notes = evs.length ? db.prepare(`SELECT * FROM event_notes WHERE corp_id = ? AND event_id IN (SELECT value FROM json_each(?)) ORDER BY created_at`)
    .all(inc.corp_id, JSON.stringify(evs.map((e) => e.id))) : [];
  const start = evs.length ? Math.min(inc.opened_at, evs[0].started_at) : inc.opened_at;
  const acks = evs.map((e) => e.acked_at).filter((x) => x != null);
  const firstAck = acks.length ? Math.min(...acks) : null;
  const end = inc.closed_at;
  const lines = [];
  const L = (s = '') => lines.push(s);

  L(`# 사건 #${inc.id} 회고 (초안)`);
  L();
  L(`> 사건 데이터로 자동 작성한 초안입니다. 원인 후보는 규칙·통계로 만든 **추정**이니, 확인한 사실로 고쳐 쓰세요. 시각: ${tz}.`);
  L();
  L('## 개요');
  L();
  L(`- 법인 · 데이터센터: ${md(corp?.code)} ${md(corp?.name)} · ${a.datacenter ? `${md(a.datacenter.code)} ${md(a.datacenter.name)}` : '—'}`);
  L(`- 기간: ${t(start)} ~ ${end ? t(end) : '진행 중'} (${end ? dur(end - start) : `지금까지 ${dur(at - start)}`})`);
  L(`- 영향: 장비 ${a.devices.length}대 · 이벤트 ${evs.length}건 (${Object.entries(a.byKind).map(([k, n]) => `${KIND_LABEL[k] || k} ${n}`).join(', ') || '—'})`);
  L(`- 담당자: ${md(assignee) || '—'}`);
  L();
  L('## 요약');
  L();
  L(md(a.summary));
  L();
  L('## 대응 지표');
  L();
  L('| 항목 | 값 |');
  L('|---|---|');
  L(`| 첫 확인까지(MTTA) | ${firstAck ? dur(firstAck - start) : '확인 없음'} |`);
  L(`| 전체 복구까지(MTTR) | ${end ? dur(end - start) : '진행 중'} |`);
  L(`| 확인된 이벤트 | ${acks.length}/${evs.length} |`);
  L(`| 무음(점검 시간) 이벤트 | ${evs.filter((e) => e.muted).length} |`);
  L();
  L('## 원인 후보 (추정)');
  L();
  if (!a.hypotheses.length) L('- 없음');
  a.hypotheses.forEach((h, i) => {
    L(`${i + 1}. **${md(h.title)}** — 확신 ${CONF_KO[h.confidence] || h.confidence}`);
    for (const ev of h.evidence) L(`   - ${md(ev)}`);
  });
  L();
  if (a.recentChanges?.length) {
    L('## 사건 직전 변경');
    L();
    L('| 시각 | 장비 | 변경 | 누가 |');
    L('|---|---|---|---|');
    for (const c of a.recentChanges) L(`| ${t(c.ts)} | ${md(c.deviceName)}${c.affected ? ' (영향)' : ''} | ${md(c.title)}${c.detail ? ` · ${md(c.detail)}` : ''} | ${md(c.user) || '관측'} |`);
    L();
  }
  L('## 시간순 기록');
  L();
  const tl = [];
  for (const e of evs) {
    const what = `${md(e.device_name)} ${KIND_LABEL[e.kind] || e.kind}`;
    tl.push([e.started_at, `${what} 발생${e.detail ? ` — ${md(e.detail)}` : ''}${e.muted ? ' (무음)' : ''}${e.suppressed_by ? ' (상위 장비 장애로 알림 억제)' : ''}`]);
    if (e.acked_at != null) tl.push([e.acked_at, `${what} 확인 — ${md(e.acked_name) || '?'}`]);
    if (e.ended_at != null) tl.push([e.ended_at, `${what} 복구 (${dur(e.ended_at - e.started_at)})`]);
  }
  for (const n of notes) tl.push([n.created_at, `조치 기록 — ${md(n.username)}: ${md(n.text)}`]);
  // 사건 메모·담당자 지정은 사건 타임라인과 같은 판정으로 가져온다.
  for (const it of incidentTimeline(db, inc).items) {
    if (it.type === 'note') tl.push([it.ts, `사건 메모 — ${md(it.user)}: ${md(it.detail, 1000)}`]);
    else if (it.type === 'action') tl.push([it.ts, `${md(it.title)}${it.user ? ` — ${md(it.user)}` : ''}`]);
  }
  tl.sort((x, y) => x[0] - y[0]);
  L('| 시각 | 내용 |');
  L('|---|---|');
  for (const [ts, text] of tl.slice(0, MAX_TIMELINE)) L(`| ${t(ts)} | ${text} |`);
  if (tl.length > MAX_TIMELINE) L(`| … | 이하 ${tl.length - MAX_TIMELINE}건 생략 |`);
  L();
  L('## 영향 장비');
  L();
  for (const d of a.devices.slice(0, 50)) L(`- ${md(d.name)} (${TYPE_KO[d.type] || d.type}) — ${d.kinds.map((k) => KIND_LABEL[k] || k).join(', ')}`);
  if (a.devices.length > 50) L(`- … 외 ${a.devices.length - 50}대`);
  L();
  L('## 확인된 원인');
  L();
  L('- (작성)');
  L();
  L('## 잘된 점 · 아쉬운 점');
  L();
  L('- (작성)');
  L();
  L('## 후속 조치');
  L();
  L('- [ ] (작업 · 담당 · 기한)');
  L();
  return lines.join('\n');
}
