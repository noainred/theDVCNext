// 서비스 영향 — 장비(ESXi 호스트 · vCenter · service 태그 장비)가 어느 서비스에 걸려 있는지.
// 알림 본문('영향 서비스 ERP, SHOP')·사건 상세·장비 상세가 쓴다. 판정은 services.js membership 하나.
//
// 알림은 엣지 보고 트랜잭션 안에서 만들어지므로 매번 법인 VM 전체를 다시 훑지 않게 법인별로 색인을 들고 있다.
// 색인은 '바뀌었는지' 서명이 같으면 다시 쓴다: VM 목록 수신 시각(vm_sync) · 서비스 수·고친 시각 · 장비 고친 시각(태그·이름·새 호스트).
// 서명이 같아도 60초가 지나면 다시 만든다(서명이 못 잡는 변화 — 예: 장비 소속 법인 이관 — 의 안전판).
import { membership } from './services.js';

const MAX_AGE_MS = 60000;
const caches = new WeakMap(); // db → Map(corpId → { sig, at, byDevice, names })

function signature(db, corpId) {
  const v = db.prepare('SELECT MAX(reported_at) AS m FROM vm_sync WHERE corp_id = ?').get(corpId).m;
  const sc = db.prepare('SELECT COUNT(*) AS n FROM services WHERE corp_id = ?').get(corpId).n;
  const su = db.prepare('SELECT MAX(updated_at) AS m FROM services WHERE corp_id = ?').get(corpId).m;
  const d = db.prepare('SELECT MAX(updated_at) AS m FROM devices WHERE corp_id = ?').get(corpId).m;
  return { sig: `${v}|${sc}|${su}|${d}`, services: sc };
}

/** 법인 하나의 색인: 장비 id → 서비스 id 집합. 서비스가 없는 법인은 빈 색인(VM 을 훑지 않음). */
export function impactIndex(db, corpId, at = Date.now()) {
  if (!caches.has(db)) caches.set(db, new Map());
  const cache = caches.get(db);
  const { sig, services } = signature(db, corpId);
  const cur = cache.get(corpId);
  if (cur && cur.sig === sig && at - cur.at < MAX_AGE_MS) return cur;
  const byDevice = new Map();
  const names = new Map();
  const put = (deviceId, sid) => {
    if (!deviceId || sid === null || sid === undefined) return;
    if (!byDevice.has(deviceId)) byDevice.set(deviceId, new Set());
    byDevice.get(deviceId).add(sid);
  };
  if (services > 0) {
    const m = membership(db, [corpId]);
    for (const s of m.services.values()) names.set(s.id, { id: s.id, name: s.name, key: s.key, tier: s.tier });
    for (const v of m.vms) {
      if (v.sid === null) continue;
      put(v.host_id, v.sid); // VM 이 놓인 ESXi 호스트
      put(v.vcenter_id, v.sid); // VM 을 관리하는 vCenter
    }
    for (const d of m.devices) for (const sid of d.sids) put(d.id, sid);
  }
  const out = { sig, at, byDevice, names };
  cache.set(corpId, out);
  return out;
}

/** 장비들이 걸린 서비스 — 등급(핵심 먼저) · 이름 순. */
export function servicesForDevices(db, corpId, deviceIds, at = Date.now()) {
  const idx = impactIndex(db, corpId, at);
  const sids = new Set();
  for (const id of deviceIds) for (const sid of idx.byDevice.get(id) || []) sids.add(sid);
  return [...sids].map((sid) => idx.names.get(sid)).filter(Boolean).sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
}

/** 알림 한 줄용 — 이름 최대 n개 + '외 N'. 없으면 ''. */
export function impactText(list, n = 4) {
  if (!list.length) return '';
  const head = list.slice(0, n).map((s) => s.name).join(', ');
  return list.length > n ? `${head} 외 ${list.length - n}` : head;
}
