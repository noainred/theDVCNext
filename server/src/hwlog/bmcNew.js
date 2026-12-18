// BMC 새 위험 기록 — 엣지가 보내는 BMC 하드웨어 기록(엣지 0.12.0+, LogServices 첫 쪽의 경고·위험 최대 10개)에서
// '처음 보는 위험 기록' 을 가려 이벤트 'bmclog' 로 알린다. 전체 상태(health)는 정상인데 BMC 가 위험을 남긴 경우
// (잠깐 끊겼다 돌아온 전원 입력, 하드웨어가 바로잡은 CPU·메모리 오류, 지나간 온도 초과 등)를 놓치지 않으려는 것이다.
// 전체 상태가 경고·위험이면 하드웨어 이벤트가 같은 기록을 원인 한 줄로 싣고 있으므로 새로 열지 않는다(events.js).
//
// 기록에는 엣지가 보내는 고유 id 가 없다(벤더마다 Id 규칙이 달라 보내지 않음) — BMC 시각·MessageId·글로 서명을 만든다.
//  - 서명을 적기 시작하지 않은 장비(bmc_log_track 줄 없음 — 처음 기록을 받는 장비, 이 기능이 생기기 전부터 기록을 받던 장비, 7일 넘게 못 받은 장비)는
//    기준선: 지금 보이는 것을 '본 것' 으로만 적고 알리지 않는다(올린 직후 최근 7일 위험 기록이 한꺼번에 알림으로 나가지 않게).
//  - 그 뒤 새로 보인 위험 기록 중 BMC 시각을 알고, 받은 때로부터 7일 안인 것만 알림 대상(alert=1).
//    시각 모름·7일 넘은 기록은 첫 쪽 정렬이 바뀌어 다시 보인 옛 기록일 수 있어 알리지 않는다.
//  - BMC 시계가 앞서 있어 시각이 받은 시각으로 잘린 기록(sanitizeHwLogs)은 보고마다 시각이 바뀌므로 시각을 빼고 서명하고 알리지 않는다
//    — 시계를 따라잡아 실제 시각이 보이는 보고에서 새 기록으로 한 번 알린다.
//  - 알림 대상은 처음 본 지 24시간 동안 '새 기록' 이다. 이벤트는 그동안 열려 있고, 모두 지나면 닫힌다.
//  - 마지막으로 본 지 7일 지난 서명은 지운다. BMC 가 계속 보여 주는 기록은 남아 있어 다시 알리지 않는다. 기록 목록을 7일 못 받은 장비는 추적 줄도 지운다.
//  - 장비마다 서명은 MAX_SEEN_PER_DEVICE 개까지(시각이 보고마다 바뀌는 이상한 BMC 가 표를 키우지 못하게) — 넘으면 새 서명은 적지 않는다.

export const BMC_NEW_MS = 24 * 3600000;
export const BMC_ALERT_MAX_AGE_MS = 7 * 86400000;
export const BMC_SEEN_KEEP_MS = 7 * 86400000;
export const MAX_SEEN_PER_DEVICE = 200;

/** 서명 — 정제된 기록 한 줄(sanitizeHwLogs 결과). 잘린 시각이면 시각을 뺀다. */
export function logSig(l, receivedAt = Infinity) {
  const at = typeof l.at === 'number' && l.at < receivedAt ? String(l.at) : '?';
  return `${at}|${l.msgId || ''}|${l.severity}|${String(l.message || '').slice(0, 200)}`;
}

/**
 * 보고 반영 — 호출 쪽 트랜잭션 안에서, device_hardware 를 갱신하기 '전에' 부른다(늦게 온 옛 보고를 가리려고 직전 관측 시각을 본다).
 * logs 가 배열이 아니면(옛 엣지·못 읽음) 아무것도 하지 않는다. 늦게 온 옛 보고도 건너뛴다.
 */
export function bmcSeenWriter(db) {
  const prevQ = db.prepare('SELECT observed_at FROM device_hardware WHERE device_id = ?');
  const trackQ = db.prepare('SELECT 1 FROM bmc_log_track WHERE device_id = ?');
  const track = db.prepare('INSERT INTO bmc_log_track (device_id, since, last_at) VALUES (?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)');
  const touch = db.prepare('UPDATE bmc_log_seen SET last_seen_at = MAX(last_seen_at, ?) WHERE device_id = ? AND sig = ?');
  const countQ = db.prepare('SELECT COUNT(*) AS n FROM bmc_log_seen WHERE device_id = ?');
  const ins = db.prepare('INSERT INTO bmc_log_seen (device_id, sig, severity, at, message, first_seen_at, last_seen_at, alert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  let added = 0;
  const write = (deviceId, logs, observedAt, receivedAt) => {
    if (!Array.isArray(logs)) return;
    const prev = prevQ.get(deviceId);
    if (prev && prev.observed_at > observedAt) return;
    const baseline = !trackQ.get(deviceId);
    track.run(deviceId, observedAt, observedAt);
    let n = null;
    const seen = new Set();
    for (const l of logs) {
      if (!l || (l.severity !== 'warning' && l.severity !== 'critical')) continue;
      const sig = logSig(l, receivedAt);
      if (seen.has(sig)) continue;
      seen.add(sig);
      if (touch.run(observedAt, deviceId, sig).changes) continue;
      if (n === null) n = countQ.get(deviceId).n;
      if (n >= MAX_SEEN_PER_DEVICE) continue;
      const timed = typeof l.at === 'number' && l.at < receivedAt;
      const alert = !baseline && l.severity === 'critical' && timed && l.at >= observedAt - BMC_ALERT_MAX_AGE_MS ? 1 : 0;
      ins.run(deviceId, sig, l.severity, timed ? l.at : null, String(l.message || '').slice(0, 200), observedAt, observedAt, alert);
      n += 1;
      added += 1;
    }
  };
  write.count = () => added;
  return write;
}

/** 장비 하나의 새 위험 기록(처음 본 지 24시간 안, 알림 대상) — { count, latest: { at, message } | null }. 새것(BMC 시각)부터. */
export function bmcNewOf(db, deviceId, at = Date.now()) {
  const rows = db.prepare('SELECT at, message, first_seen_at FROM bmc_log_seen WHERE device_id = ? AND alert = 1 AND first_seen_at >= ? ORDER BY at DESC')
    .all(deviceId, at - BMC_NEW_MS);
  return { count: rows.length, latest: rows[0] ? { at: rows[0].at, message: rows[0].message, firstSeenAt: rows[0].first_seen_at } : null };
}

/** 법인 하나의 '새 기록 판정이 필요한 장비' — 이번 보고에 하드웨어가 있거나 bmclog 이벤트가 열려 있는 장비. (deviceId, hardware) → 값 | undefined */
export function bmcNewJudge(db, corpId, at) {
  const open = new Set(db.prepare("SELECT device_id FROM events WHERE corp_id = ? AND kind = 'bmclog' AND ended_at IS NULL").all(corpId).map((r) => r.device_id));
  return (deviceId, hardware) => (hardware || open.has(deviceId) ? bmcNewOf(db, deviceId, at) : undefined);
}

/** 서버 화면용 — 지금 '새 기록' 인 서명들. */
export function bmcNewSigs(db, deviceId, at = Date.now()) {
  return new Set(db.prepare('SELECT sig FROM bmc_log_seen WHERE device_id = ? AND alert = 1 AND first_seen_at >= ?').all(deviceId, at - BMC_NEW_MS).map((r) => r.sig));
}

const kst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
/** 이벤트 내용 한 줄(200자 안). */
export function bmcNewDetail(bn) {
  const l = bn.latest;
  if (!l) return `BMC 위험 기록 ${bn.count}건`;
  const more = bn.count > 1 ? ` 외 ${bn.count - 1}건` : '';
  return `BMC 위험 기록(${l.at !== null ? `BMC 시각 ${kst(l.at)}` : '시각 모름'}): ${String(l.message || '(내용 없음)').slice(0, 140)}${more}`;
}

/** 마지막으로 본 지 7일 지난 서명·추적 정리 — 한 번에 5,000건씩. 지운 서명 수를 돌려준다. */
export function pruneBmcSeen(db, at = Date.now()) {
  db.prepare('DELETE FROM bmc_log_track WHERE device_id IN (SELECT device_id FROM bmc_log_track WHERE last_at < ? LIMIT 5000)').run(at - BMC_SEEN_KEEP_MS);
  return db.prepare('DELETE FROM bmc_log_seen WHERE rowid IN (SELECT rowid FROM bmc_log_seen WHERE last_seen_at < ? LIMIT 5000)').run(at - BMC_SEEN_KEEP_MS).changes;
}
