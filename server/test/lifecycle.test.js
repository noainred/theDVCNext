// 장비 수명 주기 — 보증 만료·EOL 날짜 검증·저장·지우기, CSV 왕복, 운영 일정 항목·요약.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, seed } from './_helpers.js';

const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

test('장비 수명 주기', async () => {
  const t = await startServer(); const s = await seed(t);
  try {
    const base = `/api/corps/${s.kr.id}/devices`;
    for (const bad of ['2026-02-30', '2026/01/01', 20260101, '1980-01-01']) {
      assert.equal((await t.call(s.tok.kradmin, 'POST', base, { datacenterId: s.krDc1.id, type: 'server', name: 'x', warrantyUntil: bad })).status, 400, String(bad));
    }
    const now = Date.now();
    const a = (await t.call(s.tok.kradmin, 'POST', base, { datacenterId: s.krDc1.id, type: 'server', name: 'lc-a', warrantyUntil: ymd(now + 5 * DAY), eolDate: ymd(now - 10 * DAY) })).body;
    assert.equal(a.warrantyUntil, ymd(now + 5 * DAY));
    const b = (await t.call(s.tok.kradmin, 'POST', base, { datacenterId: s.krDc1.id, type: 'server', name: 'lc-b', warrantyUntil: ymd(now - 1 * DAY) })).body;
    await t.call(s.tok.kradmin, 'POST', base, { datacenterId: s.krDc1.id, type: 'server', name: 'lc-c' });
    // 부분 수정은 유지, '' 는 지우기
    let r = await t.call(s.tok.krop, 'PATCH', `${base}/${a.id}`, { owner: '팀' });
    assert.equal(r.body.warrantyUntil, ymd(now + 5 * DAY));
    r = await t.call(s.tok.krop, 'PATCH', `${base}/${b.id}`, { eolDate: ymd(now + 100 * DAY) });
    assert.equal(r.body.eolDate, ymd(now + 100 * DAY));

    const cal = (await t.call(s.tok.krview, 'GET', `/api/corps/${s.kr.id}/calendar?days=14`)).body;
    const lc = cal.items.filter((x) => x.type === 'lifecycle');
    assert.deepEqual(lc.map((x) => x.title), ['보증 만료 — lc-a']);
    assert.equal(new Date(lc[0].at).getUTCHours(), 12);
    assert.deepEqual(cal.lifecycle, { warrantyExpired: 1, warrantySoon: 1, warrantyUnknown: 1, eolPassed: 1, eolSoon: 1 });

    // 질문: 보증 → 보증만(곧·지남), EOL → EOL 만, 둘 다 없으면 둘 다
    const ask = async (q) => (await t.call(s.tok.krview, 'POST', '/api/ask', { q })).body;
    let a1 = await ask('보증 만료 임박 장비');
    assert.equal(a1.topic, 'lifecycle');
    assert.deepEqual(a1.rows.map((x) => x.name), ['lc-b', 'lc-a']); // 지남(-1) → 5일
    a1 = await ask('EOL 지난 장비');
    assert.deepEqual(a1.rows.map((x) => x.name), ['lc-a', 'lc-b']); // -10일 → 100일
    a1 = await ask('kr 수명 주기 몇 대?');
    assert.equal(a1.total, 2);
    // CSV 왕복 — 한글 머리글도
    const imp = await t.call(s.tok.krop, 'POST', `${base}/import`, { csv: `데이터센터,종류,이름,보증 만료,EOL\nICN1,server,lc-d,2027-03-31,2029-12-31\n` });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const d = (await t.call(s.tok.krview, 'GET', base)).body.find((x) => x.name === 'lc-d');
    assert.equal(d.warrantyUntil, '2027-03-31'); assert.equal(d.eolDate, '2029-12-31');
    const xl = await t.call(s.tok.krop, 'POST', `${base}/import`, { csv: 'datacenter,name,type,warrantyUntil\nICN1,lc-e,server,46477\n' }); // Excel 일련번호
    assert.equal(xl.status, 200, JSON.stringify(xl.body));
    assert.equal((await t.call(s.tok.krview, 'GET', base)).body.find((x) => x.name === 'lc-e').warrantyUntil, '2027-03-31');
    const bad = await t.call(s.tok.krop, 'POST', `${base}/import`, { csv: 'datacenter,name,warrantyUntil\nICN1,lc-d,31/03/2027\n' });
    assert.equal(bad.status, 422);
    r = await t.call(s.tok.krop, 'PATCH', `${base}/${d.id}`, { warrantyUntil: '' });
    assert.equal(r.body.warrantyUntil, '');
  } finally { await t.close(); }
});
