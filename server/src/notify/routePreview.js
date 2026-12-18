// 알림 경로 미리보기 — '이 장비에 이 이벤트가 지금 열리면 누가 받나?' 를 실제로 보내지 않고 답한다.
//
//   채널 판정은 발송과 같은 channelMismatch 를 쓴다(판정 코어 하나). 그 앞단의 무음(점검 시간·운영 상태 점검)과
//   상위 장비 장애 억제, 당번 자동 지정도 함께 보여 준다. 플래핑·속도 제한·사건 묶기는 그때의 이력에 따라 달라지므로
//   '묶일 수 있음' 정도만 알린다(정확히 재현하지 않는다).
import { channelMismatch, EVENT_KINDS } from './notify.js';
import { mutedMap } from '../monitor/downtime.js';
import { ancestors, CHILD_KINDS, ROOT_KINDS } from '../dependency/dependency.js';
import { currentOnCall } from '../oncall/rotation.js';
import { colToTags } from '../tags.js';
import { KIND_LABEL } from '../edge/events.js';

/** 장비 이벤트 종류만(법인 요약·SLO·엣지 알림은 장비 단위가 아니라 뺀다). */
export const DEVICE_EVENT_KINDS = Object.freeze(EVENT_KINDS.filter((k) => !['slo', 'policy', 'agent', 'group'].includes(k)));
const NOT_GROUPED = new Set(['cert', 'forecast', 'datastore', 'cluster']); // 사건에 넣지 않는 예고성 이벤트(데이터스토어는 접근 불가로 열린 것만 사건에 넣는다 — 미리보기는 용량 기준)

/** device: devices 행(+ corp_code) */
export function routePreview(db, device, kind, phase, at = Date.now()) {
  const tags = colToTags(device.tags);
  const mute = mutedMap(db, device.corp_id, at).get(device.id) || null;
  let suppressedBy = null;
  if (phase === 'open' && CHILD_KINDS.has(kind)) {
    const rootQ = db.prepare(`SELECT e.id, d.id AS device_id, d.name FROM events e JOIN devices d ON d.id = e.device_id
      WHERE e.device_id = ? AND e.ended_at IS NULL AND e.kind IN (${ROOT_KINDS.map(() => '?').join(',')}) ORDER BY e.started_at LIMIT 1`);
    for (const up of ancestors(db, device.id)) {
      const r = rootQ.get(up, ...ROOT_KINDS);
      if (r) { suppressedBy = { deviceId: r.device_id, deviceName: r.name }; break; }
    }
  }
  const channels = db.prepare('SELECT * FROM notify_channels ORDER BY name').all().map((c) => {
    const reason = c.enabled ? channelMismatch(db, c, device.corp_id, kind, phase, tags) : '채널이 꺼져 있음';
    return {
      id: c.id, name: c.name, format: c.format, enabled: !!c.enabled, receives: reason === null, reason,
      grouped: !!c.group_incidents && !c.tag_filter && !NOT_GROUPED.has(kind), ratePerMin: c.rate_per_min ?? 0, escalateMin: phase === 'open' ? c.escalate_min ?? 0 : 0,
    };
  });
  const blocked = mute ? 'muted' : suppressedBy ? 'suppressed' : null;
  const oc = phase === 'open' && !NOT_GROUPED.has(kind) ? currentOnCall(db, device.corp_id, at) : null;
  return {
    device: { id: device.id, name: device.name, corpId: device.corp_id, corpCode: device.corp_code, tags },
    kind, kindLabel: KIND_LABEL[kind] || kind, phase,
    mute: mute ? { until: mute.until, reason: mute.reason || '' } : null,
    suppressedBy,
    oncall: oc && oc.valid ? { username: oc.user.username, autoAssign: oc.autoAssign } : null,
    channels,
    sendCount: blocked ? 0 : channels.filter((c) => c.receives).length,
    blocked,
  };
}
