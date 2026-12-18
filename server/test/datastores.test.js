// 데이터스토어별 용량 — 엣지 파싱·정제·이벤트(한 곳만 가득 참·접근 불가·기준 정책·끔)·vCenter 장비만·범위.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { parseObjects, summarize } from '../../edge/vcenter.js';
import { sanitizeDatastores, datastoreCondition, datastoreDetail, usedPct } from '../src/datastore/datastores.js';

const GIB = 1073741824;
const prop = (k, v) => `<propSet><name>${k}</name><val xsi:type="xsd:string">${v}</val></propSet>`;

test('엣지 파싱 — 데이터스토어마다 용량·남은 양·접근 가능', () => {
  const ds = (ref, name, cap, free, acc = 'true') => `<objects><obj type="Datastore">${ref}</obj>${prop('name', name)}${prop('summary.type', 'VMFS')}${prop('summary.capacity', cap * GIB)}${prop('summary.freeSpace', free * GIB)}${prop('summary.uncommitted', 50 * GIB)}${prop('summary.accessible', acc)}${prop('summary.maintenanceMode', 'normal')}</objects>`;
  const s = summarize(parseObjects(`<x>${ds('datastore-1', 'big', 10000, 9000)}${ds('datastore-2', 'small', 100, 3)}${ds('datastore-3', 'gone', 100, 50, 'false')}</x>`));
  assert.equal(s.disk, 10.9); // 합계(접근 가능한 것만)로는 10.9% — 작은 곳 97% 가 가려진다
  assert.deepEqual(s.datastoreList.map((d) => [d.name, d.capacityGb, d.freeGb, d.accessible]), [['big', 10000, 9000, true], ['small', 100, 3, true], ['gone', 100, 50, false]]);
  // 이름을 읽지 않는 옛 수집이면 목록 없음
  assert.equal(summarize(parseObjects(`<objects><obj type="Datastore">d</obj>${prop('summary.capacity', 1)}${prop('summary.freeSpace', 1)}</objects>`)).datastoreList, null);
});

test('정제·조건', () => {
  assert.equal(sanitizeDatastores(undefined), null);
  const items = sanitizeDatastores([
    { key: 'ds-1', name: 'a', capacityGb: 100, freeGb: 5, accessible: true, extra: 1 },
    { key: 'ds-1', name: 'dup' }, { key: 'bad key' }, null,
    { key: 'ds-2', name: 'b', capacityGb: '100', freeGb: '', accessible: 'yes' },
    { key: 'ds-3', name: 'c', capacityGb: 100, freeGb: 20, accessible: false, maintenance: 'inMaintenance' },
    { key: 'ds-4', name: 'd', capacityGb: 100, freeGb: 10, accessible: false },
  ]);
  assert.deepEqual(items.map((d) => d.key), ['ds-1', 'ds-2', 'ds-3', 'ds-4']);
  assert.equal(items[0].usedPct, 95); assert.equal(items[0].extra, undefined);
  assert.deepEqual([items[1].freeGb, items[1].usedPct, items[1].accessible], [null, null, null]); // 못 읽은 값은 0 이 아니다
  const c = datastoreCondition(items, 85);
  assert.deepEqual([c.over.map((d) => d.key), c.inaccessible.map((d) => d.key), c.max], [['ds-1'], ['ds-4'], 95]); // 유지보수 중 접근 불가는 뺀다
  assert.equal(datastoreDetail(c), '접근 불가: d · a 95%');
  assert.deepEqual(datastoreCondition(items, 0).over, []); // 0 = 끔(접근 불가는 그대로 본다)
  assert.equal(usedPct(100, 120), null); // 남은 양이 용량보다 크면 믿지 않는다
});

test('보고 → 이벤트·장비 상세·현황 목록·범위', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, tok, krDc1 } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'kr-srv-01' });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const report = (devices) => fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices }) }).then((r) => r.json());
    const dsList = (smallFree, extra = []) => [
      { key: 'datastore-1', name: 'ds-big', type: 'VMFS', capacityGb: 10000, freeGb: 9000, uncommittedGb: 0, accessible: true },
      { key: 'datastore-2', name: 'ds-small', type: 'NFS', capacityGb: 100, freeGb: smallFree, uncommittedGb: 80, accessible: true }, ...extra,
    ];
    const open = () => t.db.prepare("SELECT * FROM events WHERE kind = 'datastore' AND ended_at IS NULL").all();

    await report([{ name: 'kr-vc-01', state: 'up', disk: 10, datastores: dsList(3) }, { name: 'kr-srv-01', state: 'up', datastores: dsList(1) }]);
    let ev = open();
    assert.equal(ev.length, 1); assert.equal(ev[0].device_id, vc); // 서버에 실려 온 목록은 버린다
    assert.deepEqual([ev[0].value, ev[0].threshold, ev[0].detail, ev[0].incident_id], [97, 85, 'ds-small 97%', null]); // 용량은 사건에 넣지 않는다
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM datastores').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM datastore_daily').get().n, 2);

    // 장비 상세 — 사용률 높은 순, 프로비저닝 %
    const d = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${vc}`)).body;
    assert.deepEqual(d.datastores.map((x) => [x.name, x.usedPct, x.provisionedPct]), [['ds-small', 97, 177], ['ds-big', 10, 10]]);
    // 현황 목록 — 범위
    let hot = (await t.call(tok.krview, 'GET', '/api/datastores/hot')).body;
    assert.deepEqual([hot.total, hot.all, hot.rows[0].name, hot.rows[0].corpCode], [1, 2, 'ds-small', 'KR']);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/datastores/hot')).body.total, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/datastores/hot?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.admin, 'GET', '/api/datastores/hot?pct=0')).status, 400);

    // 값 갱신(최신값) → 정리되면 닫힘
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(8) }]);
    assert.equal(open()[0].value, 92);
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(30) }]);
    assert.equal(open().length, 0);
    // 목록이 없는 보고는 판단하지 않는다
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(1) }]);
    await report([{ name: 'kr-vc-01', state: 'up' }]);
    assert.equal(open().length, 1);
    // 접근 불가만 남아도 열린 채 — 값은 최신값(넘은 곳이 없으면 null)
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(50, [{ key: 'datastore-9', name: 'ds-nfs', capacityGb: 0, freeGb: 0, accessible: false }]) }]);
    assert.equal(open().length, 1); assert.equal(open()[0].value, null);
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(50) }]);
    assert.equal(open().length, 0);
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(50, [{ key: 'datastore-9', name: 'ds-nfs', capacityGb: 0, freeGb: 0, accessible: false }]) }]);
    assert.equal(open().length, 1); assert.equal(open()[0].value, null); assert.ok(open()[0].incident_id); // 접근 불가는 장애라 사건에 넣는다
    assert.equal(open()[0].detail, '접근 불가: ds-nfs');
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(50) }]);
    assert.equal(open().length, 0);
    // 정책으로 기준 바꾸기(0 = 끔) — 범위 검사
    assert.equal((await t.call(tok.admin, 'POST', '/api/policies', { name: 'ds', type: 'monitoring', rules: { thresholds: { datastore: 101 } }, targetAll: true })).status, 400);
    const pol = await t.call(tok.admin, 'POST', '/api/policies', { name: 'ds', type: 'monitoring', rules: { thresholds: { datastore: 0 } }, targetAll: true });
    assert.equal(pol.status, 201);
    await report([{ name: 'kr-vc-01', state: 'up', datastores: dsList(1) }]);
    assert.equal(open().length, 0);
    // 대응 가이드 기본 점검 순서
    const evId = t.db.prepare("SELECT id FROM events WHERE kind = 'datastore' ORDER BY id LIMIT 1").get().id;
    const g = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/events/${evId}/guide`)).body;
    assert.match(g.builtin[0].title, /데이터스토어/);
  } finally { await t.close(); }
});
