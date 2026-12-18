// 서비스 크기 추이 — 5분 판정 때 그날 줄을 덮어씀(늦게 온 이전 판정은 무시) · 날짜순 · 첫 줄 대비 변화 · 400일 보관 · 범위 404.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { refreshServiceStates, pruneServiceHistory } from '../src/service/history.js';
import { serviceTrend, kstDay } from '../src/service/trend.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
// KST 정오로 고정 — 날짜 경계가 실행 시각에 따라 갈리지 않게
const NOON = Math.floor((Date.now() + 9 * HOUR) / DAY) * DAY - 9 * HOUR + 12 * HOUR;

test('서비스 크기 추이', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const vms = (list) => fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms: list }) }).then((r) => r.status);
    const vm = (name, o = {}) => ({ key: `k-${name}`, name, power: 'on', host: 'esx-a', cpu: 4, memMb: 8192, ...o });
    assert.equal(await vms([vm('erp-web-01'), vm('erp-web-02', { power: 'off' })]), 200);
    const id = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).body.id;

    await refreshServiceStates(t.db, NOON - 2 * DAY);
    assert.equal(await vms([vm('erp-web-01'), vm('erp-web-02'), vm('erp-app-01', { cpu: 8, memMb: 16384 })]), 200);
    await refreshServiceStates(t.db, NOON);
    await refreshServiceStates(t.db, NOON - HOUR); // 같은 날 늦게 온 이전 판정 — 덮어쓰지 않음
    const rows = t.db.prepare('SELECT day, vms, vms_on, vcpu_on, mem_gb_on, hosts FROM service_daily WHERE service_id = ? ORDER BY day').all(id).map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { day: kstDay(NOON - 2 * DAY), vms: 2, vms_on: 1, vcpu_on: 4, mem_gb_on: 8, hosts: 1 },
      { day: kstDay(NOON), vms: 3, vms_on: 3, vcpu_on: 16, mem_gb_on: 32, hosts: 1 },
    ]);

    const tr = serviceTrend(t.db, id, NOON, 30);
    assert.deepEqual(tr.points.map((p) => [p.day, p.vmsOn]), [[kstDay(NOON - 2 * DAY), 1], [kstDay(NOON), 3]]); // 기록 없는 날은 빠짐
    assert.equal(tr.points[1].t, Date.parse(`${kstDay(NOON)}T00:00:00+09:00`));
    assert.deepEqual(tr.change, { vms: 1, vmsOn: 2, vcpuOn: 12, memGbOn: 24, devices: 0, hosts: 0 });
    assert.equal(serviceTrend(t.db, id, NOON + 40 * DAY, 30).points.length, 0); // 기간 밖
    assert.equal(serviceTrend(t.db, id, NOON + 40 * DAY, 30).change, null);

    // API — days 기본 90 · 범위 404
    const api = (await t.call(tok.krview, 'GET', `/api/services/${id}/trend?days=365`)).body;
    assert.equal(api.days, 365); assert.equal(api.points.length, 2);
    assert.equal((await t.call(tok.krview, 'GET', `/api/services/${id}/trend?days=7`)).body.days, 90);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${id}/trend`)).status, 404);

    // 보관 400일 — 오래된 줄은 지움
    t.db.prepare("INSERT INTO service_daily (service_id, day, corp_id, vms, vms_on, vcpu_on, mem_gb_on, devices, hosts, updated_at) VALUES (?, '2000-01-01', ?, 1, 1, 1, 1, 0, 1, 0)").run(id, kr.id);
    pruneServiceHistory(t.db, NOON);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM service_daily WHERE day = '2000-01-01'").get().n, 0);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM service_daily').get().n, 2);
  } finally { await t.close(); }
});
