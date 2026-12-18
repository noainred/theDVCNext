// 서비스 — 글롭 판정(정규식 없이 선형) · 역할 · 미지정 VM 묶기 · 소속 순서(직접 지정 → 긴 패턴) · 살펴볼 것 · 권한(404/403) · 미리보기.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';
import { cleanPattern, compileGlob, globMatch, roleStem, roleLabel, candidateOf, suggestGroups, usageNow } from '../src/service/services.js';
import { slugOf } from '../src/service/routes.js';
import { servicesForDevices, impactText } from '../src/service/impact.js';
import { buildPayload } from '../src/notify/notify.js';
import { parseQuestion } from '../src/ask/parse.js';

const m = (p, name) => globMatch(compileGlob(p), name.toLowerCase());

test('글롭 · 역할 · 후보 · 키', () => {
  assert.equal(m('erp-*', 'ERP-web-01'), true);
  assert.equal(m('erp-*', 'xerp-web'), false);
  assert.equal(m('*-db-*', 'kr-erp-db-01'), true);
  assert.equal(m('a*b*c', 'abc'), true);
  assert.equal(m('a*b*c', 'acb'), false);
  assert.equal(m('ab*ba', 'aba'), false); // 앞·뒤 조각이 겹치면 안 맞음
  assert.equal(m('web01', 'web01'), true);
  assert.equal(m('web01', 'web011'), false);
  assert.equal(m('*web*', 'kr-web-1'), true);
  // 긴 이름 · 별 많은 패턴도 선형
  const long = 'a'.repeat(20000);
  const t0 = performance.now();
  for (let i = 0; i < 200; i += 1) m('a*a*a*a*a*a*a*a*b', long);
  assert.ok(performance.now() - t0 < 500);

  assert.equal(cleanPattern('*'), null);
  assert.equal(cleanPattern('a*'), null);
  assert.equal(cleanPattern('  erp-*  '), 'erp-*');
  assert.equal(cleanPattern('erp\n*'), null);
  assert.equal(cleanPattern('x'.repeat(101)), null);

  assert.equal(roleStem('kr-erp-web-01'), 'kr-erp-web');
  assert.equal(roleStem('web01'), 'web');
  assert.equal(roleStem('db'), 'db');
  assert.equal(roleStem('01'), '01');
  assert.equal(roleStem('erp-web-01a'), 'erp-web-01a');
  assert.equal(roleLabel('kr-erp-web'), 'web');
  assert.deepEqual(candidateOf('kr-erp-web-01'), { pattern: 'kr-erp-*', suggestKey: 'erp' });
  assert.equal(candidateOf('web01'), null);
  // 미지정 묶음 — 역할이 하나뿐이고 앞 낱말이 위치 코드(숫자 포함)면 마지막 낱말을 서비스로
  const corpCode = new Map([[1, 'KR']]);
  const g = (names) => suggestGroups(names.map((name) => ({ name, corp_id: 1 })), corpCode).groups.map((x) => [x.pattern, x.suggestKey, x.count]);
  assert.deepEqual(g(['us-iad1-dev-01', 'us-iad1-dev-02']), [['us-iad1-dev-*', 'dev', 2]]);
  assert.deepEqual(g(['hr-web-01', 'hr-web-02']), [['hr-*', 'hr', 2]]);
  assert.deepEqual(g(['kr-icn1-ops-mon-01', 'kr-icn1-ops-log-01', 'solo-01']), [['kr-icn1-ops-*', 'ops', 2]]); // 한 대뿐인 묶음은 후보 아님

  assert.equal(slugOf('ERP 시스템'), 'erp');
  assert.equal(slugOf('인사'), '');
  assert.equal(slugOf('Shop Front!'), 'shop-front');
});

test('질문 해석 — 서비스 주제', () => {
  let p = parseQuestion('문제 있는 서비스');
  assert.deepEqual([p.topic, p.svcStatus, p.names, p.unknown], ['services', ['bad', 'warn'], [], []]);
  p = parseQuestion('ERP 서비스 상태');
  assert.deepEqual([p.topic, p.svcStatus, p.names], ['services', null, ['erp']]);
  p = parseQuestion('장애 난 서비스 몇 개?');
  assert.deepEqual([p.topic, p.svcStatus, p.count, p.states], ['services', ['bad'], true, []]);
  p = parseQuestion('정상 services');
  assert.deepEqual([p.topic, p.svcStatus], ['services', ['ok']]);
  // '서비스 점검' 은 HTTP 점검, service:키 는 태그, VM 낱말이 있으면 VM
  assert.equal(parseQuestion('서비스 점검 실패').topic, 'checks');
  p = parseQuestion('service:erp 장애 장비');
  assert.deepEqual([p.topic, p.tags], ['devices', ['service:erp']]);
  assert.equal(parseQuestion('erp 서비스 꺼진 VM').topic, 'vms');
});

test('API — 소속 · 역할 쏠림 · 저장소 · 미지정 묶음 · 직접 지정 · 권한', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    const mk = async (type, name, extra = {}) => (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type, name, ...extra })).body.id;
    await mk('vcenter', 'kr-vc-01');
    await mk('esxi_host', 'esx-a');
    await mk('esxi_host', 'esx-b');
    const dbDev = await mk('server', 'erp-db-p1', { tags: ['service:erp', 'role:db'] });
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const post = (path, body) => fetch(`${t.base}/api/agent/v1/${path}`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    const host = (name) => ({ name, connection: 'connected', maintenance: false, cores: 16, cpuTotal: 40000, cpuUsed: 10000, memTotalMb: 131072, memUsedMb: 65536 });
    assert.equal(await post('report', { collectedAt: Date.now(), devices: [
      { name: 'kr-vc-01', state: 'up', clusters: [{ key: 'domain-c1', name: 'prod', ha: true, hosts: [host('esx-a'), host('esx-b')] }],
        datastores: [{ key: 'ds-1', name: 'vsan-01', type: 'vsan', capacityGb: 1000, freeGb: 80, accessible: true }, { key: 'ds-2', name: 'nfs-01', type: 'NFS', capacityGb: 1000, freeGb: 600, accessible: true }] },
      { name: 'esx-a', state: 'up', cpu: 30, memory: 50 },
      { name: 'esx-b', state: 'up', cpu: 20, memory: 40 },
      { name: 'erp-db-p1', state: 'up', cpu: 10, hardware: { health: 'warning', components: [{ kind: 'drive', name: 'Disk 0', health: 'warning' }] } },
    ] }), 200);
    const vm = (name, h, o = {}) => ({ key: `k-${name}`, name, power: 'on', host: h, cpu: 2, memMb: 4096, ...o });
    assert.equal(await post('vms', { vcenter: 'kr-vc-01', vms: [
      vm('erp-web-01', 'esx-a', { datastores: ['ds-1'] }), vm('erp-web-02', 'esx-a', { datastores: ['ds-1', 'ds-2', 'bad key!'] }),
      vm('erp-app-01', 'esx-a'), vm('erp-app-02', 'esx-b'), vm('erp-batch-01', 'esx-b', { power: 'off' }),
      vm('hr-web-01', 'esx-b'), vm('hr-web-02', 'esx-b'), vm('lonely', 'esx-b'),
    ] }), 200);

    // 권한 — 법인 조회자·중앙 관리자(소속 없음)는 403, 다른 법인은 404
    assert.equal((await t.call(tok.krview, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).status, 403);
    assert.equal((await t.call(tok.admin, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).status, 403);
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['erp-*'] })).status, 404);
    assert.equal((await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: '인사', vmPatterns: ['hr-*'] })).status, 400); // 키를 못 만듦
    assert.equal((await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', vmPatterns: ['*'] })).status, 400);

    // 미리보기 — 저장 전, 조회자도
    let p = (await t.call(tok.krview, 'POST', '/api/services/preview', { corpId: kr.id, key: 'erp', vmPatterns: ['erp-*'] })).body;
    assert.deepEqual([p.vms, p.taken, p.devices], [5, 0, 1]);

    const erp = (await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'ERP', tier: 1, owner: '김운영', vmPatterns: ['erp-*'] }));
    assert.equal(erp.status, 201);
    let d = (await t.call(tok.cview, 'GET', `/api/services/${erp.body.id}`)).body;
    assert.equal(d.canWrite, false);
    const svc = d.service;
    assert.equal(svc.key, 'erp');
    assert.equal(svc.status, 'bad');
    assert.deepEqual(svc.counts, { vms: 5, vmsOn: 4, devices: 1, hosts: 2, pinned: 0 });
    assert.deepEqual(svc.roles.map((r) => [r.label, r.kind, r.vms.length + r.devices.length]), [['app', 'vm', 2], ['batch', 'vm', 1], ['web', 'vm', 2], ['db', 'device', 1]]);
    assert.ok(svc.insights.some((x) => x.level === 'bad' && /erp-web 의 켜진 VM 2대가 모두 esx-a/.test(x.text)));
    assert.ok(!svc.insights.some((x) => /erp-app 의 켜진/.test(x.text))); // 두 호스트에 나뉨
    assert.ok(svc.insights.some((x) => x.level === 'info' && /역할 'batch' 의 VM 1대가 모두 꺼져/.test(x.text)));
    assert.ok(svc.insights.some((x) => x.level === 'warn' && /데이터스토어 vsan-01 92% 사용 — 이 서비스 VM 2대/.test(x.text)));
    assert.ok(svc.insights.some((x) => x.level === 'warn' && /erp-db-p1 하드웨어 경고/.test(x.text)));
    assert.deepEqual(svc.hosts.map((h) => [h.name, h.count, h.on, h.cluster, h.cpu, h.concentrated]), [['esx-a', 3, 3, 'prod', 30, ['erp-web']], ['esx-b', 2, 1, 'prod', 20, []]]);
    assert.deepEqual(svc.datastores.map((x) => [x.name, x.usedPct, x.count, x.tone]), [['vsan-01', 92, 2, 'warn'], ['nfs-01', 40, 1, 'ok']]);
    assert.equal(svc.dsKnown, true);
    // 계층 칸(#182) — 호스트 정상 2대 · 배치 쏠림(erp-web) · 데이터스토어 주의 1/2 · 물리 서버 하드웨어 경고 · 태그 없는 층은 null
    const L = svc.layers;
    assert.equal(L.vm.n, 5);
    assert.deepEqual([L.host.tone, L.host.text], ['ok', '2대']);
    assert.deepEqual([L.place.tone, L.place.text, L.place.names], ['bad', '쏠림 1', ['erp-web']]);
    assert.deepEqual([L.ds.tone, L.ds.text, L.ds.names], ['warn', '주의 1 / 2', ['vsan-01']]);
    assert.deepEqual([L.server.tone, L.server.text, L.server.names], ['warn', '주의 1 / 1', ['erp-db-p1']]);
    assert.deepEqual([L.storage, L.network, L.other, L.deps], [null, null, null, null]);
    assert.equal(svc.roles.find((r) => r.kind === 'device').devices[0].id, dbDev);

    // 가상화 화면 'VM 색: 서비스' — VM 칸마다 서비스 id, 이 vCenter 의 서비스 목록(id 순·대수)
    const vcId = t.db.prepare("SELECT id FROM devices WHERE name = 'kr-vc-01'").get().id;
    const vv = (await t.call(tok.krview, 'GET', `/api/compute/vcenters/${vcId}`)).body;
    assert.deepEqual(vv.services.map((x) => [x.name, x.count]), [['ERP', 5]]);
    const cells = vv.clusters.flatMap((c) => c.hosts.flatMap((h) => h.vms));
    assert.deepEqual(cells.filter((v) => v.svc === erp.body.id).map((v) => v.name).sort(), ['erp-app-01', 'erp-app-02', 'erp-batch-01', 'erp-web-01', 'erp-web-02']);
    assert.equal(cells.find((v) => v.name === 'lonely').svc, null);

    // 영향 서비스 — ESXi 위 VM · vCenter · service 태그 장비. 장비 상세·알림 본문
    const esxA = t.db.prepare("SELECT id FROM devices WHERE name = 'esx-a'").get().id;
    assert.deepEqual(servicesForDevices(t.db, kr.id, [esxA]).map((x) => x.name), ['ERP']);
    assert.deepEqual(servicesForDevices(t.db, kr.id, [vcId]).map((x) => x.name), ['ERP']);
    assert.deepEqual(servicesForDevices(t.db, kr.id, [dbDev]).map((x) => x.name), ['ERP']);
    assert.deepEqual((await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${esxA}`)).body.services.map((x) => x.key), ['erp']);
    const pay = buildPayload('json', 'open', { id: 1, kind: 'down', corpCode: 'KR', deviceName: 'esx-a', services: impactText(servicesForDevices(t.db, kr.id, [esxA])), serviceList: [{ id: 1, name: 'ERP' }] });
    assert.match(pay.text, /영향 서비스 ERP/); assert.equal(pay.event.services[0].name, 'ERP');
    assert.doesNotMatch(buildPayload('slack', 'close', { id: 1, kind: 'down', corpCode: 'KR', deviceName: 'esx-a', services: 'ERP' }).text, /영향 서비스/);
    assert.equal(impactText([1, 2, 3, 4, 5, 6].map((i) => ({ name: `s${i}` }))), 's1, s2, s3, s4 외 2');

    // 더 긴 패턴이 이긴다 · 미리보기의 '다른 서비스가 가져감'
    assert.equal((await t.call(tok.kradmin, 'POST', '/api/services', { corpId: kr.id, name: 'Batch', key: 'erp-batch', vmPatterns: ['erp-batch-*'] })).status, 201);
    p = (await t.call(tok.krop, 'POST', '/api/services/preview', { corpId: kr.id, id: erp.body.id, vmPatterns: ['erp-*'] })).body;
    assert.deepEqual([p.vms, p.taken, p.takenSample], [4, 1, ['erp-batch-01']]);

    // 직접 지정 — 없는 이름은 400, 지정은 패턴보다 먼저
    assert.equal((await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'], pinNames: ['nope'] })).status, 400);
    const hr = await t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name: 'HR', vmPatterns: ['hr-*'], pinNames: ['lonely', 'erp-app-02'] });
    assert.equal(hr.status, 201);
    d = (await t.call(tok.krview, 'GET', `/api/services/${hr.body.id}`)).body;
    assert.deepEqual([d.service.counts.vms, d.service.counts.pinned, d.pins.map((x) => x.name)], [4, 2, ['erp-app-02', 'lonely']]);

    // 목록 — 나쁜 순, 미지정 묶음
    let list = (await t.call(tok.krview, 'GET', `/api/services?corpId=${kr.id}`)).body;
    assert.deepEqual(list.services.map((x) => [x.name, x.status]), [['ERP', 'bad'], ['HR', 'bad'], ['Batch', 'ok']]); // HR 은 hr-web 둘이 esx-b 에 몰림
    assert.deepEqual([list.totals.vms, list.totals.vmsAssigned, list.unassigned.count], [8, 8, 0]);
    assert.equal(list.writableCorps.length, 0);
    assert.equal(list.services[0].roles, undefined); // 목록에는 무거운 칸 없음
    // HR 을 지우면 hr-web 둘이 '서비스 미지정' 후보 hr-* 로, lonely 는 낱말 하나라 후보 없음
    assert.equal((await t.call(tok.krview, 'DELETE', `/api/services/${hr.body.id}`)).status, 403);
    assert.equal((await t.call(tok.krop, 'DELETE', `/api/services/${hr.body.id}`)).status, 200);
    list = (await t.call(tok.krop, 'GET', `/api/services?corpId=${kr.id}`)).body;
    assert.deepEqual(list.unassigned.groups.map((g) => [g.pattern, g.count, g.suggestKey]), [['hr-*', 2, 'hr']]);
    assert.deepEqual([list.unassigned.count, list.unassigned.loose], [3, 1]);
    assert.deepEqual(list.writableCorps.map((c) => c.id), [kr.id]);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM service_pins').get().n, 0);
    // 색인은 서비스가 바뀌면(수·고친 시각) 다시 만든다 — HR 을 지웠으니 esx-b 의 영향 서비스에서 빠짐
    const esxB = t.db.prepare("SELECT id FROM devices WHERE name = 'esx-b'").get().id;
    assert.deepEqual(servicesForDevices(t.db, kr.id, [esxB]).map((x) => x.name), ['ERP', 'Batch']); // 등급(핵심) 먼저

    // 키 중복 409 · 다른 법인 404 · 범위 목록
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${erp.body.id}`, { key: 'erp-batch' })).status, 409);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/${erp.body.id}`)).status, 404);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services?corpId=${kr.id}`)).status, 404);
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/services')).body.services, []);
    // 빠른 찾기 — 이름·키·담당 부분 일치, 범위 밖 법인은 안 보임
    let hits = (await t.call(tok.krview, 'GET', '/api/search?q=erp')).body.services;
    assert.equal(hits[0].key, 'erp'); // 키·이름 앞부분 일치가 먼저
    assert.ok(hits.every((x) => x.corpCode === 'KR'));
    assert.deepEqual((await t.call(tok.krview, 'GET', `/api/search?q=${encodeURIComponent('김운')}`)).body.services.map((x) => x.key), ['erp']);
    assert.deepEqual((await t.call(tok.usadmin, 'GET', '/api/search?q=erp')).body.services, []);
    // 질문 — 서비스 주제
    let a = (await t.call(tok.krview, 'POST', '/api/ask', { q: '문제 있는 서비스' })).body;
    assert.equal(a.topic, 'services');
    assert.ok(a.rows.length && a.rows.every((x) => x.status !== 'ok' && !x.roles));
    assert.ok(a.rows.some((x) => x.key === 'erp'));
    a = (await t.call(tok.krview, 'POST', '/api/ask', { q: 'ERP 서비스' })).body;
    assert.ok(a.rows.length && a.rows.every((x) => /erp/i.test(`${x.name} ${x.key}`)));
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/ask', { q: '서비스' })).body.total, 0);
    assert.equal((await t.call(tok.usadmin, 'POST', '/api/services/preview', { corpId: us.id, id: erp.body.id, vmPatterns: ['erp-*'] })).status, 404);
    assert.ok(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'service.%'").get().n >= 4);
  } finally { await t.close(); }
});

test('의존 관계 — 고르기 검사(같은 법인·자기·고리) · 상위 문제가 하위로 번짐 · 간접 영향', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const { kr, us, tok, krDc1 } = s;
    const mk = (name, extra = {}) => t.call(tok.krop, 'POST', '/api/services', { corpId: kr.id, name, vmPatterns: [`${name.toLowerCase()}-*`], ...extra });
    const erp = (await mk('ERP')).body.id;
    const shop = (await mk('SHOP', { dependsOn: [erp] })).body.id;
    const web = (await mk('WEB', { dependsOn: [shop] })).body.id;
    const usSvc = (await t.call(tok.usadmin, 'POST', '/api/services', { corpId: us.id, name: 'US', vmPatterns: ['us-*'] })).body.id;
    // 검사 — 다른 법인 · 없는 id · 자기 자신 · 고리(ERP → WEB → SHOP → ERP)
    assert.equal((await mk('X', { dependsOn: [usSvc] })).status, 400);
    assert.equal((await mk('Y', { dependsOn: [99999] })).status, 400);
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${erp}`, { dependsOn: [erp] })).status, 400);
    const cyc = await t.call(tok.krop, 'PATCH', `/api/services/${erp}`, { dependsOn: [web] });
    assert.equal(cyc.status, 400); assert.match(cyc.body.message, /고리.*WEB/);
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${erp}`, { dependsOn: 'x' })).status, 400);
    // 이름 목록 — 범위 밖 404
    assert.deepEqual((await t.call(tok.krview, 'GET', `/api/services/names?corpId=${kr.id}`)).body.services.map((x) => x.name).sort(), ['ERP', 'SHOP', 'WEB']);
    assert.equal((await t.call(tok.usadmin, 'GET', `/api/services/names?corpId=${kr.id}`)).status, 404);

    // ERP 를 문제로 — ERP 태그 장비 장애
    const dev = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/devices`, { datacenterId: krDc1.id, type: 'server', name: 'erp-db', tags: ['service:erp'] })).body.id;
    const token = (await t.call(tok.admin, 'POST', `/api/corps/${kr.id}/agents`, { name: 'e1' })).body.token;
    const r = await fetch(`${t.base}/api/agent/v1/report`, { method: 'POST', headers: { authorization: `Agent ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ collectedAt: Date.now(), devices: [{ name: 'erp-db', state: 'down' }] }) });
    assert.equal(r.status, 200);
    let list = (await t.call(tok.krview, 'GET', `/api/services?corpId=${kr.id}`)).body.services;
    const by = Object.fromEntries(list.map((x) => [x.name, x]));
    assert.deepEqual([by.ERP.status, by.SHOP.status, by.WEB.status], ['bad', 'warn', 'warn']);
    assert.match(by.SHOP.topInsight.text, /^상위 서비스 ERP 문제 — erp-db 장애/);
    assert.match(by.WEB.topInsight.text, /^상위 서비스 ERP\(SHOP 를 거쳐\) 문제/);
    assert.deepEqual(by.SHOP.dependsOn.map((x) => [x.name, x.status]), [['ERP', 'bad']]);
    assert.deepEqual(by.SHOP.usedBy.map((x) => x.name), ['WEB']);
    // 계층 칸 '상위 서비스'(#182) — 상위가 문제면 주의, 자기 판정이 정상인 중간(SHOP)은 원인으로 세지 않음, 상위 없으면 null
    assert.deepEqual([by.SHOP.layers.deps.tone, by.SHOP.layers.deps.text, by.SHOP.layers.deps.names], ['warn', '상위 문제 1', ['ERP']]);
    assert.deepEqual([by.WEB.layers.deps.tone, by.WEB.layers.deps.names], ['warn', ['ERP']]);
    assert.equal(by.ERP.layers.deps, null);
    assert.deepEqual([by.ERP.layers.server.tone, by.ERP.layers.server.text], ['bad', '문제 1 / 1']);
    // 상세(한 서비스만)도 같은 판정
    const d = (await t.call(tok.krview, 'GET', `/api/services/${web}`)).body.service;
    assert.equal(d.status, 'warn');
    assert.deepEqual(d.dependsOn.map((x) => [x.name, x.status]), [['SHOP', 'warn']]);
    // 질문 '문제 있는 서비스' 에도 번진 주의가 들어감
    assert.equal((await t.call(tok.krview, 'POST', '/api/ask', { q: '주의 서비스' })).body.total, 2);
    // 장비 상세 — 직접 ERP, 간접 SHOP·WEB(via ERP)
    const svcs = (await t.call(tok.krview, 'GET', `/api/corps/${kr.id}/devices/${dev}`)).body.services;
    assert.deepEqual(svcs.map((x) => [x.name, x.via || null]), [['ERP', null], ['SHOP', 'ERP'], ['WEB', 'ERP']]);
    const { impactText } = await import('../src/service/impact.js');
    assert.equal(impactText(svcs), 'ERP, SHOP(간접), WEB(간접)');
    // 의존 풀기 — PATCH dependsOn [] · 상위 서비스를 지우면 관계도 지워짐
    assert.equal((await t.call(tok.krop, 'PATCH', `/api/services/${web}`, { dependsOn: [] })).status, 200);
    assert.equal((await t.call(tok.krop, 'DELETE', `/api/services/${erp}`)).status, 200);
    list = (await t.call(tok.krview, 'GET', `/api/services?corpId=${kr.id}`)).body.services;
    assert.ok(list.every((x) => x.dependsOn.length === 0 && x.usedBy.length === 0));
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM service_deps').get().n, 0);
  } finally { await t.close(); }
});

test('layerOf — 가장 나쁜 색, 문제·주의 수 / 전체, 이름은 나쁜 것 먼저 5개, 빈 층 null, 모두 꺼짐은 off', async () => {
  const { layerOf } = await import('../src/service/services.js');
  assert.equal(layerOf([]), null);
  assert.deepEqual(layerOf([{ name: 'a', tone: 'ok' }, { name: 'b', tone: 'off' }]), { tone: 'ok', n: 2, bad: 0, warn: 0, text: '2대', names: [] });
  assert.deepEqual(layerOf([{ name: 'a', tone: 'off' }], '곳').tone, 'off');
  const x = layerOf([{ name: 'w', tone: 'warn' }, { name: 'b', tone: 'bad' }, ...Array.from({ length: 6 }, (_, i) => ({ name: `z${i}`, tone: 'warn' }))]);
  assert.deepEqual([x.tone, x.text, x.names], ['bad', '문제 1 · 주의 7 / 8', ['b', 'w', 'z0', 'z1', 'z2']]);
  assert.equal(layerOf([{ name: 'q', tone: 'weird' }]).tone, 'off');
});

test('usageNow — 켜진 VM 마지막 표본을 vCPU·설정 메모리로 가중, 못 읽은 값은 분자·분모에서 뺌', () => {
  const on = [
    { cpu: 2, memMb: 4096, cpuPct: 90, memPct: 50 },
    { cpu: 6, memMb: 12288, cpuPct: 10, memPct: 25 },
    { cpu: 4, memMb: 8192, cpuPct: null, memPct: null }, // 표본 없음 — 0 으로 치지 않는다
    { cpu: null, memMb: 0, cpuPct: 80, memPct: 80 }, // 크기를 못 읽음
  ];
  assert.deepEqual(usageNow(on), { cpuUsePct: 30, memUsePct: 31.3, usageSampled: 2 }); // (2×90+6×10)/8 = 30 · (4096×50+12288×25)/16384 = 31.25
  assert.deepEqual(usageNow([{ cpu: 2, memMb: 1024, cpuPct: null, memPct: null }]), { cpuUsePct: null, memUsePct: null, usageSampled: 0 });
  assert.deepEqual(usageNow([]), { cpuUsePct: null, memUsePct: null, usageSampled: 0 });
});
