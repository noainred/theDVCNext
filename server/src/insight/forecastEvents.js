// 용량 가득 참 예고 이벤트(kind 'forecast') — 인사이트의 용량 예측(30일 하루 평균 직선)이 '며칠 안에 100%' 를 가리키면 연다.
//
//   기준: 감시 설정 thresholds.fullDays(일, 기본 7, 0 = 끔). 디스크·메모리·(vCenter 는) 데이터스토어·클러스터 N+1 중 하나라도 남은 날수 ≤ fullDays 이면 열고(값 = 가장 짧은 날수),
//   모든 지표가 fullDays × 1.5 + 1 일을 넘거나 예측이 사라지면(추세가 꺾였거나 증가가 멈춤) 닫는다 — 10분마다 다시 맞추는 직선이라 경계에서 깜빡이지 않게 여유를 둔다.
//   마지막 하루 평균이 2일보다 오래된 장비(보고가 끊긴 장비)는 새로 열지 않는다 — 옛 추세를 오늘까지 늘린 값이라서.
//   인증서처럼 며칠씩 열려 있는 예고성 이벤트라 사건(장애 묶음)에 넣지 않고 지속 시간·플래핑도 적용하지 않는다. 점검 시간이면 무음.
import { monitoringFor } from '../policy/engine.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { colToTags } from '../tags.js';
import { mutedMap } from '../monitor/downtime.js';
import { enqueueEvents } from '../notify/notify.js';

export const DEFAULT_FULL_DAYS = 7;
export const STALE_FIT_DAYS = 2;
const LABEL = { disk: '디스크', memory: '메모리' };

export const fullDaysOf = (thresholds) => (thresholds?.fullDays == null ? DEFAULT_FULL_DAYS : thresholds.fullDays);
export const closeAfterDays = (fullDays) => fullDays * 1.5 + 1;

/** 이벤트 내용 — 가까운 것부터. 예: '디스크 약 5.2일 뒤 가득 참(지금 81%, 하루 +3.6%p)' · 클러스터는 '클러스터 x 1대 장애 시 메모리 약 n일 뒤 100%(…)' */
export function forecastDetail(items) {
  return items.map((f) => {
    if (f.metric.startsWith('cl:')) return `클러스터 ${f.metric.slice(3)} 1대 장애 시 ${f.resource === 'cpu' ? 'CPU' : '메모리'} 약 ${f.daysToFull}일 뒤 100%(지금 ${f.current}%, 하루 +${f.slopePerDay}%p)`;
    return `${LABEL[f.metric] || (f.metric.startsWith('ds:') ? `데이터스토어 ${f.metric.slice(3)}` : f.metric)} 약 ${f.daysToFull}일 뒤 가득 참(지금 ${f.current}%, 하루 +${f.slopePerDay}%p)`;
  }).join(' · ').slice(0, 200);
}

/**
 * 순수 함수 — 장비 한 대의 예측과 열린 이벤트 여부로 할 일을 정한다.
 * fcs: [{ metric, daysToFull, current, slopePerDay, lastDay }] · today: 오늘(일 단위 epoch)
 * @returns {{ open?: { value, detail }, close?: true, update?: { value, detail } } | null}
 */
export function planForecast(fcs, isOpen, fullDays, today) {
  if (fullDays === 0) return isOpen ? { close: true } : null;
  const known = fcs.filter((f) => typeof f.daysToFull === 'number').sort((a, b) => a.daysToFull - b.daysToFull);
  if (!isOpen) {
    const soon = known.filter((f) => f.daysToFull <= fullDays && f.lastDay != null && f.lastDay >= today - STALE_FIT_DAYS);
    return soon.length ? { open: { value: soon[0].daysToFull, detail: forecastDetail(soon) } } : null;
  }
  const keep = known.filter((f) => f.daysToFull <= closeAfterDays(fullDays));
  if (!keep.length) return { close: true };
  return { update: { value: keep[0].daysToFull, detail: forecastDetail(keep) } };
}

/**
 * 법인 하나의 예측(computeCorp 의 forecasts)을 이벤트에 반영한다 — 호출 쪽 트랜잭션 안에서.
 * @returns {{ opened, closed, updated, queued }}
 */
export function applyForecastEvents(db, corpId, forecasts, at = Date.now(), all = listPolicies(db)) {
  const resolve = monitoringFor(policiesForCorp(db, corpId, all));
  const devs = new Map(db.prepare('SELECT id, tags FROM devices WHERE corp_id = ?').all(corpId).map((d) => [d.id, colToTags(d.tags)]));
  const open = new Map(db.prepare("SELECT id, device_id, muted FROM events WHERE corp_id = ? AND kind = 'forecast' AND ended_at IS NULL").all(corpId).map((r) => [r.device_id, r]));
  const byDev = new Map();
  for (const f of forecasts) {
    if (!byDev.has(f.deviceId)) byDev.set(f.deviceId, []);
    byDev.get(f.deviceId).push(f);
  }
  const today = at / 86400000;
  const muted = mutedMap(db, corpId, at);
  const ins = db.prepare("INSERT INTO events (corp_id, device_id, kind, started_at, value, threshold, detail, muted, flapping) VALUES (?, ?, 'forecast', ?, ?, ?, ?, ?, 0)");
  const end = db.prepare('UPDATE events SET ended_at = ? WHERE id = ?');
  const upd = db.prepare('UPDATE events SET value = ?, detail = ? WHERE id = ?');
  const changes = [];
  let opened = 0; let closed = 0; let updated = 0;
  for (const deviceId of new Set([...byDev.keys(), ...open.keys()])) {
    const cur = open.get(deviceId);
    if (!devs.has(deviceId)) continue; // 지워진 장비 — 이벤트는 장비와 함께 정리된다
    const fullDays = fullDaysOf(resolve(devs.get(deviceId)).thresholds);
    const plan = planForecast(byDev.get(deviceId) || [], !!cur, fullDays, today);
    if (!plan) continue;
    if (plan.open) {
      const m = muted.has(deviceId);
      const id = Number(ins.run(corpId, deviceId, at, plan.open.value, fullDays, plan.open.detail, m ? 1 : 0).lastInsertRowid);
      changes.push({ eventId: id, phase: 'open', muted: m, incident: null });
      opened += 1;
    } else if (plan.close) {
      end.run(at, cur.id);
      changes.push({ eventId: cur.id, phase: 'close', muted: muted.has(deviceId) || !!cur.muted, incidentClosed: false });
      closed += 1;
    } else if (plan.update) {
      upd.run(plan.update.value, plan.update.detail, cur.id);
      updated += 1;
    }
  }
  const queued = enqueueEvents(db, changes.filter((c) => !c.muted), at);
  return { opened, closed, updated, queued };
}
