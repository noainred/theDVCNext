// 서버 교체 계획 — 보증 만료·EOL 이 다가오는(또는 이미 지난) 물리 서버(ESXi 호스트 · 서버 장비)를 분기별로 묶고,
// 무엇이 걸려 있는지(서비스 · 켜진 VM)와 ESXi 클러스터에서 한 번에 몇 대까지 뺄 수 있는지를 보여 준다(조회만, 저장 없음).
//
//   기한: 보증 끝(유효 보증일 — compute.js serversView 가 warranty.js 로 고른 값)과 EOL 중 이른 날.
//         둘 다 모르면 계획에 넣지 않고 unknown 으로 센다(모르는 것을 '문제 없음' 으로 치지 않는다).
//   묶음: 오늘(KST) 앞 = 'past'(이미 지남), 그 뒤는 달력 분기. 범위 = 오늘부터 months 개월 뒤 그날이 든 분기 끝까지
//         (마지막 분기가 잘려 숫자가 적게 보이지 않게).
//   서비스: impact.js servicesForDevices(직접 + 의존으로 번진 간접) — 장비 상세·알림과 같은 판정.
//   클러스터: 같은 묶음에서 끝나는 일하는 호스트를 큰 것(메모리→CPU)부터 하나씩 더 빼 보며, whatif.js clusterAfter
//     ('호스트를 빼면?' 과 같은 기준 — 지금 사용량, 남는 호스트 TIGHT_PCT 이하)가 ok 인 가장 큰 대수 = 한 번에 뺄 수 있는 대수.
//     큰 것부터 빼는 것은 가장 나쁜 경우를 보려는 것이다(어떤 조합이든 그 대수는 뺄 수 있다).
import { serversView } from './compute.js';
import { clusterAfter } from './whatif.js';
import { servicesForDevices } from '../service/impact.js';
import { TIGHT_PCT } from '../cluster/clusters.js';
import { kstDay } from '../util/dailyTrend.js';

export const REFRESH_MONTHS = [6, 12, 24];
const DAY = 86400000;
const MODELS_TOP = 8;

const ymdOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const dayDiff = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);

/** 오늘(YYYY-MM-DD)에서 months 개월 뒤 같은 날(달 끝을 넘으면 그 달 마지막 날). */
export function addMonths(ymd, months) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = y * 12 + (m - 1) + months;
  const ny = Math.floor(t / 12); const nm = (t % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** 그날이 든 분기의 마지막 날. */
export function quarterEnd(ymd) {
  const y = Number(ymd.slice(0, 4)); const m = (Math.floor((Number(ymd.slice(5, 7)) - 1) / 3) + 1) * 3;
  return `${y}-${String(m).padStart(2, '0')}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/** 기한 묶음 키 — 오늘 앞이면 'past', 아니면 '2027-Q1'. */
export function bucketOf(ymd, today) {
  if (ymd < today) return 'past';
  const q = Math.floor((Number(ymd.slice(5, 7)) - 1) / 3) + 1;
  return `${ymd.slice(0, 4)}-Q${q}`;
}

function bucketMeta(key) {
  if (key === 'past') return { key, label: '이미 지남', range: '' };
  const [y, q] = key.split('-Q').map(Number);
  return { key, label: `${y}년 ${q}분기`, range: `${q * 3 - 2}~${q * 3}월` };
}

/** 서버 한 대의 기한 — 보증·EOL 중 이른 날. 둘 다 모르면 null. */
export function dueOf(s) {
  const c = [];
  if (ymdOk(s.warrantyUntil)) c.push({ kind: 'warranty', ymd: s.warrantyUntil });
  if (ymdOk(s.eolDate)) c.push({ kind: 'eol', ymd: s.eolDate });
  if (!c.length) return null;
  c.sort((a, b) => (a.ymd === b.ymd ? (a.kind === 'eol' ? -1 : 1) : a.ymd < b.ymd ? -1 : 1));
  return c[0];
}

/**
 * 한 클러스터에서 dueNames(이 묶음에서 끝나는 호스트)를 한 번에 몇 대까지 뺄 수 있나.
 * 반환 { due, dueWorking, batch, status, all, rounds } — status: all(한 번에 다) · some(batch 대씩) · none(한 대도 못 뺌)
 *   · unknown(값을 못 읽음) · out(끝나는 호스트가 이미 모두 유지보수·연결 끊김). all = 끝나는 일하는 호스트를 한꺼번에 뺐을 때.
 */
export function batchOf(hosts, dueNames) {
  const working = hosts.filter((h) => h.connection === 'connected' && !h.maintenance);
  const cand = working.filter((h) => dueNames.has(h.name))
    .sort((a, b) => (b.memTotalMb || 0) - (a.memTotalMb || 0) || (b.cpuTotal || 0) - (a.cpuTotal || 0) || a.name.localeCompare(b.name));
  const due = hosts.filter((h) => dueNames.has(h.name)).length;
  if (!cand.length) return { due, dueWorking: 0, batch: null, status: 'out', all: null, rounds: null };
  const all = clusterAfter(hosts, new Set(cand.map((h) => h.name)));
  const one = clusterAfter(hosts, new Set([cand[0].name]));
  if (one.status === 'unknown') return { due, dueWorking: cand.length, batch: null, status: 'unknown', all, rounds: null };
  let batch = 0;
  for (let k = 1; k <= cand.length; k++) {
    if (clusterAfter(hosts, new Set(cand.slice(0, k).map((h) => h.name))).status !== 'ok') break;
    batch = k;
  }
  const status = batch === cand.length ? 'all' : batch === 0 ? 'none' : 'some';
  return { due, dueWorking: cand.length, batch, status, all, rounds: batch > 0 ? Math.ceil(cand.length / batch) : null };
}

/**
 * 교체 계획. corps = 볼 수 있는 법인들, months = 6|12|24.
 * 반환 { months, today, until, tightPct, buckets: [{ key, label, range, servers, clusters, models, esxi, server }], services, totals }
 */
export function refreshPlan(db, corps, { months = 12, datacenterId = null } = {}, at = Date.now()) {
  const today = kstDay(at);
  const until = quarterEnd(addMonths(today, months));
  const view = serversView(db, corps, at, { datacenterId });
  const rows = [];
  let unknown = 0;
  for (const dc of view.datacenters) {
    for (const s of dc.servers) {
      const due = dueOf(s);
      if (!due) { unknown += 1; continue; }
      if (due.ymd > until) continue;
      rows.push({ s, dc, due });
    }
  }
  // 켜진 VM — 그 호스트에 놓인 것(마지막 VM 목록)
  const vmCount = new Map();
  const esxiIds = rows.filter((r) => r.s.type === 'esxi_host').map((r) => r.s.id);
  if (esxiIds.length) {
    for (const v of db.prepare(`SELECT host_id, COUNT(*) AS n, SUM(power = 'on') AS on_n FROM vms
        WHERE host_id IN (SELECT value FROM json_each(?)) GROUP BY host_id`).all(JSON.stringify(esxiIds))) vmCount.set(v.host_id, { n: v.n, on: v.on_n || 0 });
  }
  // 클러스터 — 법인·vCenter·이름으로
  const clusters = new Map();
  if (esxiIds.length) {
    for (const c of db.prepare(`SELECT c.corp_id, c.vcenter_id, v.name AS vcenter_name, c.name, c.ha, c.hosts_json FROM clusters c JOIN devices v ON v.id = c.vcenter_id
        WHERE v.status != 'retired' AND c.corp_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(corps.map((x) => x.id)))) {
      let hosts = [];
      try { hosts = (JSON.parse(c.hosts_json) || []).filter((h) => h && typeof h.name === 'string'); } catch { hosts = []; }
      clusters.set(`${c.vcenter_id}|${c.name}`, { corpId: c.corp_id, vcenterId: c.vcenter_id, vcenter: c.vcenter_name, cluster: c.name, ha: c.ha === null ? null : c.ha === 1, hosts });
    }
  }

  const buckets = new Map();
  const svcs = new Map();
  for (const { s, dc, due } of rows.sort((a, b) => (a.due.ymd === b.due.ymd ? a.s.name.localeCompare(b.s.name) : a.due.ymd < b.due.ymd ? -1 : 1))) {
    const key = bucketOf(due.ymd, today);
    if (!buckets.has(key)) buckets.set(key, { ...bucketMeta(key), servers: [], esxi: 0, server: 0, dueHosts: new Map(), models: new Map() });
    const b = buckets.get(key);
    const services = servicesForDevices(db, s.corpId, [s.id], at).map((x) => ({ id: x.id, name: x.name, key: x.key, tier: x.tier, ...(x.via ? { via: x.via } : {}) }));
    const vm = s.type === 'esxi_host' ? vmCount.get(s.id) || { n: 0, on: 0 } : null;
    b.servers.push({
      id: s.id, corpId: s.corpId, corpCode: s.corpCode, datacenterId: s.datacenterId, datacenterCode: dc.code, name: s.name, type: s.type,
      vendor: s.vendor || '', model: s.model || '', role: s.role, state: s.state, hwIssue: s.hwIssue,
      due: { ...due, days: dayDiff(today, due.ymd) }, warrantyUntil: s.warrantyUntil, eolDate: s.eolDate,
      services, vms: vm ? vm.n : null, vmsOn: vm ? vm.on : null,
    });
    b[s.type === 'esxi_host' ? 'esxi' : 'server'] += 1;
    const mk = `${s.vendor || ''}|${s.model || ''}`;
    b.models.set(mk, { vendor: s.vendor || '', model: s.model || '', n: (b.models.get(mk)?.n || 0) + 1 });
    if (s.type === 'esxi_host' && s.role?.cluster) {
      const ck = `${s.role.vcenterId}|${s.role.cluster}`;
      if (!b.dueHosts.has(ck)) b.dueHosts.set(ck, new Set());
      b.dueHosts.get(ck).add(s.name);
    }
    for (const x of services) {
      if (x.via) continue; // 서비스 표는 직접 걸린 것만(간접은 서버 줄 칩에서)
      if (!svcs.has(x.id)) svcs.set(x.id, { id: x.id, name: x.name, key: x.key, tier: x.tier, corpCode: s.corpCode, servers: 0, first: due.ymd, firstDays: dayDiff(today, due.ymd), buckets: {} });
      const v = svcs.get(x.id);
      v.servers += 1;
      v.buckets[key] = (v.buckets[key] || 0) + 1;
    }
  }

  const out = [...buckets.values()].sort((a, b) => (a.key === 'past' ? -1 : b.key === 'past' ? 1 : a.key.localeCompare(b.key))).map((b) => {
    const cls = [];
    for (const [ck, names] of b.dueHosts) {
      const c = clusters.get(ck);
      if (!c) continue;
      const r = batchOf(c.hosts, names);
      cls.push({ vcenterId: c.vcenterId, vcenter: c.vcenter, cluster: c.cluster, ha: c.ha, hosts: c.hosts.length, names: [...names].sort(), ...r });
    }
    const RANK = { none: 0, unknown: 1, some: 2, out: 3, all: 4 };
    cls.sort((a, c) => RANK[a.status] - RANK[c.status] || c.dueWorking - a.dueWorking || a.cluster.localeCompare(c.cluster));
    const models = [...b.models.values()].sort((a, c) => c.n - a.n || `${a.vendor} ${a.model}`.localeCompare(`${c.vendor} ${c.model}`));
    return {
      key: b.key, label: b.label, range: b.range, servers: b.servers, esxi: b.esxi, server: b.server, clusters: cls,
      models: models.slice(0, MODELS_TOP), modelsMore: Math.max(0, models.length - MODELS_TOP),
      services: new Set(b.servers.flatMap((x) => x.services.filter((y) => !y.via).map((y) => y.id))).size,
    };
  });
  const services = [...svcs.values()].sort((a, b) => a.tier - b.tier || (a.first === b.first ? a.name.localeCompare(b.name) : a.first < b.first ? -1 : 1));
  const past = out.find((b) => b.key === 'past');
  return {
    months, today, until, tightPct: TIGHT_PCT, buckets: out, services,
    totals: {
      servers: rows.length, past: past ? past.servers.length : 0, upcoming: rows.length - (past ? past.servers.length : 0),
      esxi: rows.filter((r) => r.s.type === 'esxi_host').length, server: rows.filter((r) => r.s.type !== 'esxi_host').length,
      services: services.length, unknown, all: view.counts.all,
      blocked: out.reduce((a, b) => a + b.clusters.filter((c) => c.status === 'none').length, 0),
    },
  };
}
