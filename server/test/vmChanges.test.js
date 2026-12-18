// VM 변경 기록 — diffVms 판정(첫 목록·잘린 목록·못 읽은 값), 상한 요약, 엣지 수신 → 기록, VM 상세·목록 API·범위, 서비스 상세(빠진 VM 도 규칙으로), 사건 직전 변경.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { diffVms, recordVmChanges, pruneVmChanges, MAX_PER_SYNC, KEEP_DAYS } from '../src/vms/changes.js';
import { changesAround } from '../src/incident/changes.js';
import { parseQuestion } from '../src/ask/parse.js';

const DAY = 86400000;
const P = (o) => ({ name: 'a', power: 'on', host_name: 'h1', cpu: 2, mem_mb: 4096, ds_keys: 'ds-1', ...o });
const V = (o) => ({ key: 'k1', name: 'a', power: 'on', host: 'h1', cpu: 2, memMb: 4096, dsKeys: 'ds-1', ...o });

test('diffVms — 종류별 판정, 못 읽은 값은 바뀐 것 아님, 첫 목록·잘린 목록', () => {
  const prev = new Map([['k1', P()], ['k2', P({ name: 'b' })]]);
  assert.deepEqual(diffVms(prev, [V(), V({ key: 'k2', name: 'b' })]), []);
  const out = diffVms(prev, [V({ name: 'a2', power: 'off', host: 'h2', cpu: 4, memMb: 8192, dsKeys: 'ds-2 ds-1' }), V({ key: 'k3', name: 'c', host: 'h3' })]);
  assert.deepEqual(out.map((c) => [c.key, c.kind, c.before, c.after]), [
    ['k1', 'name', 'a', 'a2'], ['k1', 'power', 'on', 'off'], ['k1', 'host', 'h1', 'h2'], ['k1', 'cpu', '2', '4'], ['k1', 'mem', '4096', '8192'], ['k1', 'storage', 'ds-1', 'ds-1 ds-2'],
    ['k3', 'added', null, 'h3'], ['k2', 'removed', 'h1', null],
  ]);
  // 못 읽은 값(null)·순서만 다른 데이터스토어는 바뀐 것이 아니다
  assert.deepEqual(diffVms(new Map([['k1', P({ ds_keys: 'ds-2 ds-1' })]]), [V({ power: null, host: null, cpu: null, memMb: null, dsKeys: 'ds-1 ds-2' })]), []);
  assert.deepEqual(diffVms(new Map([['k1', P({ power: null, ds_keys: null })]]), [V({ power: 'off', dsKeys: 'ds-9' })]), []);
  // 첫 목록은 기준 — 아무것도 남기지 않음. 잘린 목록은 '빠짐' 을 남기지 않음.
  assert.deepEqual(diffVms(new Map(), [V()], { first: true }), []);
  assert.deepEqual(diffVms(prev, [V()], { truncated: true }), []);
});

test('recordVmChanges — 상한을 넘으면 한 줄로 요약 · 보관 기간', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, krDc1, tok } = s;
    const vc = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'vcenter', name: 'kr-vc-01' })).body.id;
    const many = Array.from({ length: MAX_PER_SYNC + 5 }, (_, i) => ({ key: `k${i}`, name: `vm-${i}`, kind: 'added', before: null, after: 'h' }));
    const at = Date.now();
    assert.equal(recordVmChanges(t.db, kr.id, vc, many, at, at - 3600000), MAX_PER_SYNC);
    const last = t.db.prepare('SELECT kind, name, after, since FROM vm_changes ORDER BY id DESC LIMIT 1').get();
    assert.deepEqual({ ...last }, { kind: 'many', name: '그 밖 6건', after: '6', since: at - 3600000 });
    t.db.prepare('UPDATE vm_changes SET at = ? WHERE id <= 10').run(at - (KEEP_DAYS + 1) * DAY);
    assert.equal(pruneVmChanges(t.db, at), 10);
  } finally { await t.close(); }
});

test('엣지 수신 → 기록 · VM 상세 · 목록 API(범위·필터) · 서비스 상세 · 사건 직전 변경', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    for (const [type, name] of [['vcenter', 'kr-vc-01'], ['esxi_host', 'kr-esx-01'], ['esxi_host', 'kr-esx-02']]) {
      await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name });
    }
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const push = (vms) => fetch(`${t.base}/api/agent/v1/vms`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ vcenter: 'kr-vc-01', vms }) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
    const base = [
      { key: 'v1', name: 'shop-web-01', power: 'on', host: 'kr-esx-01', cpu: 2, memMb: 4096 },
      { key: 'v2', name: 'shop-web-02', power: 'on', host: 'kr-esx-01', cpu: 2, memMb: 4096 },
      { key: 'v3', name: 'erp-db-01', power: 'on', host: 'kr-esx-02', cpu: 8, memMb: 32768 },
    ];
    assert.equal((await push(base)).body.changes, 0); // 첫 목록 = 기준
    const r = await push([{ ...base[0], host: 'kr-esx-02', cpu: 4 }, base[2], { key: 'v4', name: 'shop-web-03', power: 'on', host: 'kr-esx-01' }]);
    assert.equal(r.status, 200); assert.equal(r.body.changes, 4); // v1 호스트·vCPU, v4 새로 보임, v2 빠짐
    // 버린 줄이 있으면 '빠짐' 을 남기지 않는다
    assert.equal((await push([{ ...base[0], host: 'kr-esx-02', cpu: 4 }, base[2], { key: 'bad key!', name: 'x' }])).body.changes, 0);
    await push([{ ...base[0], host: 'kr-esx-02', cpu: 4 }, base[2], { key: 'v4', name: 'shop-web-03', power: 'on', host: 'kr-esx-01' }]); // v4 다시 보임

    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const vm = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}/vms/v1`)).body;
    assert.deepEqual(vm.changes.rows.map((c) => [c.kind, c.before, c.after]).sort(), [['cpu', '2', '4'], ['host', 'kr-esx-01', 'kr-esx-02']]);
    assert.equal(typeof vm.changes.rows[0].since, 'number');

    // 목록 API — 범위·종류·이름·기간
    const all = (await t.call(tok.krview, 'GET', '/api/vms/changes')).body;
    assert.deepEqual(all.counts, { added: 2, cpu: 1, host: 1, removed: 1 });
    assert.equal(all.total, 5); assert.equal(all.days, 7);
    assert.deepEqual((await t.call(tok.krview, 'GET', '/api/vms/changes?kind=removed')).body.rows.map((c) => c.name), ['shop-web-02']);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms/changes?q=erp')).body.total, 0);
    assert.equal((await t.call(tok.krview, 'GET', '/api/vms/changes?kind=bogus')).status, 400);
    assert.equal((await t.call(tok.usadmin, 'GET', '/api/vms/changes')).body.total, 0);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/vms/changes?corpId=${kr.id}`)).status, 404);
    assert.equal((await t.call(tok.cview, 'GET', '/api/vms/changes')).body.total, 5); // 중앙은 전 법인
    assert.equal((await t.call(tok.cview, 'GET', `/api/vms/changes?corpId=${us.id}`)).body.total, 0);

    // 서비스 상세 — 지금 목록에 없는 VM(빠짐)도 이름 규칙으로 이 서비스 것
    const svc = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'SHOP', vmPatterns: ['shop-*'] })).body.id;
    const d = (await t.call(tok.krview, 'GET', `/api/services/${svc}`)).body;
    assert.deepEqual(d.changes.counts, { added: 2, cpu: 1, host: 1, removed: 1 });
    assert.ok(d.changes.rows.some((c) => c.kind === 'removed' && c.name === 'shop-web-02'));
    const erp = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).body.id;
    assert.equal((await t.call(tok.krview, 'GET', `/api/services/${erp}`)).body.changes.total, 0);

    // 질문 칸 — 'VM 변경'·'옮긴 VM'·'지워진 VM'·이름 조각, 범위 밖 법인은 안 보임
    const ask = async (tk, q) => (await t.call(tk, 'POST', '/api/ask', { q })).body;
    let a = await ask(tok.krview, '옮긴 VM');
    assert.deepEqual([a.topic, a.total, a.rows[0].name, a.rows[0].corpCode], ['vmchanges', 1, 'shop-web-01', 'KR']);
    assert.equal((await ask(tok.krview, 'VM 변경')).total, 5);
    assert.deepEqual((await ask(tok.krview, '지워진 VM')).rows.map((x) => x.name), ['shop-web-02']);
    a = await ask(tok.krview, 'web-03 VM 변경 기록');
    assert.deepEqual(a.rows.map((x) => [x.name, x.kind]), [['shop-web-03', 'added'], ['shop-web-03', 'added']]);
    assert.equal((await ask(tok.usadmin, 'VM 변경')).total, 0);
    assert.match((await ask(tok.krview, '지워진 VM 몇 개')).text, /VM 변경은 1건/);

    // 사건 직전 변경 — 영향 호스트로 옮겨 온 VM · 새로 보인 VM
    const esx2 = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-esx-02'").get().id;
    const esx1 = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-esx-01'").get().id;
    const ch = changesAround(t.db, { corp_id: kr.id, datacenter_id: krDc1.id, opened_at: Date.now() }, new Set([esx2]), Date.now());
    const vmLines = ch.filter((c) => c.source === 'vm').map((c) => [c.deviceId, c.title, c.affected]);
    assert.deepEqual(vmLines.slice(0, 1), [[esx2, 'VM 옮겨 옴', true]]);
    assert.ok(vmLines.some(([id, title]) => id === esx1 && title === 'VM 목록에서 빠짐'));
    assert.ok(vmLines.some(([id, title]) => id === esx1 && title === 'VM 새로 보임'));
  } finally { await t.close(); }
});

test('질문 해석 — VM 변경 주제', () => {
  const p = (q) => { const x = parseQuestion(q); return [x.topic, x.vmChangeKind, x.names]; };
  assert.deepEqual(p('VM 변경'), ['vmchanges', null, []]);
  assert.deepEqual(p('어제 옮긴 VM'), ['vmchanges', 'host', []]);
  assert.deepEqual(p('vMotion 된 것'), ['vmchanges', 'host', []]);
  assert.deepEqual(p('최근 30일 새로 생긴 가상 머신'), ['vmchanges', 'added', []]);
  assert.deepEqual(p('삭제된 VM'), ['vmchanges', 'removed', []]);
  assert.deepEqual(p('shop VM 변경 기록'), ['vmchanges', null, ['shop']]);
  // 기존 해석은 그대로 — 전원·점검 항목은 VM 목록, VM 이 없으면 구성 변경
  assert.equal(parseQuestion('꺼진 VM').topic, 'vms');
  assert.equal(parseQuestion('스냅숏 오래된 VM').topic, 'vms');
  assert.equal(parseQuestion('최근 30일 구성 변경').topic, 'changes');
  assert.ok(parseQuestion('어제 옮긴 VM').since !== null);
});
