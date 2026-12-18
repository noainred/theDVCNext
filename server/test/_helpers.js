import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialAdmin } from '../src/bootstrap.js';

export const ADMIN_PW = 'AdminPass123';

/** 메모리 DB 로 서버를 띄우고 요청 도우미를 돌려준다. */
export async function startServer() {
  const db = openDb(':memory:');
  ensureInitialAdmin(db, { INIT_ADMIN_PASSWORD: ADMIN_PW }, () => {});
  const app = createApp(db);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(token, method, url, body) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, body: json };
  }
  async function login(username, password) {
    const r = await call(null, 'POST', '/api/auth/login', { username, password });
    if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }
  const close = () => new Promise((resolve) => server.close(resolve));
  return { db, base, call, login, close };
}

/**
 * 표준 시나리오: 법인 KR·US, 각 법인 데이터센터, 사용자
 *   kradmin(KR corp_admin) · krop(KR corp_operator) · krview(KR corp_viewer) · usadmin(US corp_admin) · cview(central_viewer)
 */
export async function seed(t) {
  const admin = await t.login('admin', ADMIN_PW);
  const kr = (await t.call(admin, 'POST', '/api/corps', { code: 'KR', name: '한국 법인', country: 'KR', region: 'APAC' })).body;
  const us = (await t.call(admin, 'POST', '/api/corps', { code: 'US', name: '미국 법인', country: 'US', region: 'AMER' })).body;
  const pw = 'UserPass1234';
  const mk = (username, globalRole, memberships) => t.call(admin, 'POST', '/api/users', { username, password: pw, globalRole, memberships });
  await mk('kradmin', 'none', [{ corpId: kr.id, role: 'corp_admin' }]);
  await mk('krop', 'none', [{ corpId: kr.id, role: 'corp_operator' }]);
  await mk('krview', 'none', [{ corpId: kr.id, role: 'corp_viewer' }]);
  await mk('usadmin', 'none', [{ corpId: us.id, role: 'corp_admin' }]);
  await mk('cview', 'central_viewer', []);
  const tok = {
    admin,
    kradmin: await t.login('kradmin', pw),
    krop: await t.login('krop', pw),
    krview: await t.login('krview', pw),
    usadmin: await t.login('usadmin', pw),
    cview: await t.login('cview', pw),
  };
  const krDc1 = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/datacenters`, { code: 'ICN1', name: '인천 1센터' })).body;
  const krDc2 = (await t.call(tok.kradmin, 'POST', `/api/corps/${kr.id}/datacenters`, { code: 'PUS1', name: '부산 1센터' })).body;
  const usDc1 = (await t.call(tok.usadmin, 'POST', `/api/corps/${us.id}/datacenters`, { code: 'IAD1', name: 'Virginia 1' })).body;
  return { kr, us, tok, pw, krDc1, krDc2, usDc1 };
}
