// 정책 위반 알림 — 10분마다 장비별 위반 정책 묶음을 지난 상태와 비교해, 새로 위반한 장비·해소된 장비를 법인별로 한 건씩 알린다.
//   알림 종류 'policy'(채널 종류 필터로 고른다). 장비마다 따로 보내지 않는다 — 정책을 새로 배포하면 한꺼번에 위반이 생길 수 있어서.
//   법인을 처음 볼 때는 기준만 적고 알리지 않는다(배포 직후 기존 위반이 모두 '새 위반' 으로 쏟아지지 않게).
import { listPolicies, policiesForCorp } from './store.js';
import { evaluateDevice } from './engine.js';
import { deviceOut } from '../routes/corps.js';
import { enqueuePolicy } from '../notify/notify.js';
import { tx } from '../db.js';

const SHOW = 5;

/** 순수 — 지난 상태(Map deviceId → '1,3')와 이번 위반(Map deviceId → { name, ids, names })으로 새 위반·해소를 고른다. */
export function diffViolations(prev, cur) {
  const added = []; const resolved = [];
  for (const [id, v] of cur) {
    const before = new Set((prev.get(id) || '').split(',').filter(Boolean).map(Number));
    const fresh = v.ids.filter((x) => !before.has(x));
    if (fresh.length) added.push({ deviceId: id, name: v.name, policyIds: fresh, policyNames: v.names.filter((_, i) => !before.has(v.ids[i])) });
  }
  for (const id of prev.keys()) if (!cur.has(id)) resolved.push(id);
  return { added, resolved };
}

/** 알림 한 건 요약 — 정책별 장비(앞 SHOW 대). */
export function summarize(corpCode, added) {
  const byPolicy = new Map();
  for (const a of added) a.policyNames.forEach((n) => { if (!byPolicy.has(n)) byPolicy.set(n, []); byPolicy.get(n).push(a.name); });
  const parts = [...byPolicy].map(([n, devs]) => `${n}: ${devs.slice(0, SHOW).join(', ')}${devs.length > SHOW ? ` 외 ${devs.length - SHOW}` : ''}`);
  return { corpCode, deviceCount: added.length, policies: [...byPolicy].map(([name, devs]) => ({ name, count: devs.length })), text: parts.join(' · ') };
}

export function refreshViolationAlerts(db, at = Date.now()) {
  const all = listPolicies(db);
  const corps = db.prepare("SELECT id, code FROM corporations WHERE status = 'active'").all();
  let queued = 0;
  for (const c of corps) {
    const policies = policiesForCorp(db, c.id, all);
    const cur = new Map();
    for (const d of db.prepare("SELECT * FROM devices WHERE corp_id = ? AND status != 'retired'").all(c.id)) {
      const v = evaluateDevice(deviceOut(d), policies);
      if (!v.length) continue;
      const seen = new Map();
      for (const x of v) if (!seen.has(x.policyId)) seen.set(x.policyId, x.policyName);
      const ids = [...seen.keys()].sort((a, b) => a - b);
      cur.set(d.id, { name: d.name, ids, names: ids.map((id) => seen.get(id)) });
    }
    const initialized = !!db.prepare('SELECT 1 FROM violation_corps WHERE corp_id = ?').get(c.id);
    const prev = new Map(db.prepare('SELECT device_id, policy_ids FROM violation_states WHERE corp_id = ?').all(c.id).map((r) => [r.device_id, r.policy_ids]));
    const { added, resolved } = diffViolations(prev, cur);
    tx(db, () => {
      db.prepare('DELETE FROM violation_states WHERE corp_id = ?').run(c.id);
      const ins = db.prepare('INSERT INTO violation_states (device_id, corp_id, policy_ids, since) VALUES (?, ?, ?, ?)');
      for (const [id, v] of cur) ins.run(id, c.id, v.ids.join(','), at);
      if (!initialized) db.prepare('INSERT INTO violation_corps (corp_id, initialized_at) VALUES (?, ?)').run(c.id, at);
      if (!initialized) return;
      if (added.length) queued += enqueuePolicy(db, c.id, 'open', { ...summarize(c.code, added), total: cur.size }, at);
      if (resolved.length) queued += enqueuePolicy(db, c.id, 'close', { corpCode: c.code, deviceCount: resolved.length, total: cur.size, policies: [], text: '' }, at);
    });
  }
  return queued;
}
