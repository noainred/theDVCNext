// 알림 채널 건강 — 웹훅이 계속 실패하면 알림이 아무에게도 가지 않는데, 그 사실은 알림으로 알릴 수 없다.
// 그래서 채널 목록·현황 화면에 '전송 실패 중' 을 드러낸다.
//   failing : 가장 최근 끝난 전송(보냄·실패·재시도 대기)이 실패 쪽 — 마지막 성공보다 뒤에 실패가 있음
//   ok      : 가장 최근 끝난 전송이 성공
//   idle    : 아직 보낸 적 없음(또는 기록이 정리됨)
const DAY = 86400000;

export function channelHealth(db, channelId, at = Date.now()) {
  const lastSent = db.prepare("SELECT id, sent_at FROM notify_outbox WHERE channel_id = ? AND status = 'sent' ORDER BY id DESC LIMIT 1").get(channelId);
  const lastFail = db.prepare("SELECT id, created_at, last_error, status FROM notify_outbox WHERE channel_id = ? AND (status = 'failed' OR (status = 'pending' AND attempts > 0)) ORDER BY id DESC LIMIT 1").get(channelId);
  const sent24h = db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND status = 'sent' AND created_at >= ?").get(channelId, at - DAY).n;
  const failed24h = db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND status = 'failed' AND created_at >= ?").get(channelId, at - DAY).n;
  const pending = db.prepare("SELECT COUNT(*) AS n FROM notify_outbox WHERE channel_id = ? AND status = 'pending'").get(channelId).n;
  const failing = !!lastFail && (!lastSent || lastFail.id > lastSent.id);
  return {
    state: failing ? 'failing' : lastSent ? 'ok' : 'idle',
    lastSentAt: lastSent?.sent_at ?? null,
    lastFailedAt: lastFail?.created_at ?? null,
    lastError: failing ? String(lastFail.last_error || '').slice(0, 200) : '',
    retrying: failing && lastFail.status === 'pending',
    sent24h, failed24h, pending,
  };
}

/** 사용 중인 채널 중 실패 중인 것 — 현황 경고용. */
export function failingChannels(db, at = Date.now()) {
  return db.prepare('SELECT id, name FROM notify_channels WHERE enabled = 1 ORDER BY name').all()
    .map((c) => ({ id: c.id, name: c.name, ...channelHealth(db, c.id, at) }))
    .filter((c) => c.state === 'failing')
    .map((c) => ({ id: c.id, name: c.name, lastFailedAt: c.lastFailedAt, lastSentAt: c.lastSentAt, lastError: c.lastError, retrying: c.retrying }));
}
