// TLS 인증서 현황 — 엣지가 관리 주소로 읽어 온 서버 인증서의 만료일(device_tls).
//   남은 날수는 저장값이 아니라 읽는 시각으로 다시 계산한다(점검은 6시간에 한 번이지만 날짜는 계속 줄어든다).
import express from 'express';
import { requireAuth, readableCorpIds } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { policiesForCorp, listPolicies } from '../policy/store.js';
import { monitoringFor } from '../policy/engine.js';
import { DEFAULT_CERT_DAYS } from '../edge/events.js';
import { colToTags } from '../tags.js';
import { now } from '../db.js';
import { wrap } from '../validate.js';
import { tlsOut, certState } from './tls.js';

export { tlsOut, certState };

const warnOf = (mon) => (mon.thresholds?.certDays == null ? DEFAULT_CERT_DAYS : mon.thresholds.certDays);

function corpCerts(db, corpId, at, policies) {
  const resolve = monitoringFor(policies);
  const rows = db.prepare(
    `SELECT t.*, d.name, d.type, d.tags, d.mgmt_address, dc.code AS dc_code
       FROM device_tls t JOIN devices d ON d.id = t.device_id JOIN datacenters dc ON dc.id = d.datacenter_id
      WHERE t.corp_id = ? AND d.status != 'retired'`,
  ).all(corpId);
  return rows.map((r) => {
    const t = tlsOut(r, at);
    const warnDays = warnOf(resolve(colToTags(r.tags)));
    return {
      deviceId: r.device_id, name: r.name, type: r.type, dc: r.dc_code, mgmtAddress: r.mgmt_address, warnDays, state: certState(t, warnDays),
      daysLeft: t?.daysLeft ?? null, notAfter: t?.notAfter ?? null, subject: t?.subject || '', issuer: t?.issuer || '', selfSigned: !!t?.selfSigned,
      trusted: !!t?.trusted, authError: t?.authError || '', error: t?.error || (t ? '' : '저장값을 읽지 못함'), checkedAt: r.observed_at,
    };
  });
}

const ORDER = { expired: 0, expiring: 1, error: 2, ok: 3 };

export function certsRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  /** 법인 인증서 목록 — 만료·임박 먼저, 남은 날수 오름차순. */
  r.get('/corps/:corpId/certs', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const list = corpCerts(db, c.id, now(), policiesForCorp(db, c.id))
      .sort((a, b) => ORDER[a.state] - ORDER[b.state] || (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9) || a.name.localeCompare(b.name));
    const counts = { expired: 0, expiring: 0, error: 0, ok: 0 };
    for (const x of list) counts[x.state] += 1;
    res.json({ counts, items: list });
  }));

  /** 조회 범위 법인별 요약 — 현황 화면용. */
  r.get('/certs/summary', wrap((req, res) => {
    const ids = readableCorpIds(req.user);
    const corps = db.prepare('SELECT id, code, name FROM corporations ORDER BY code').all().filter((c) => ids === null || ids.includes(c.id));
    const all = listPolicies(db);
    const at = now();
    const out = corps.map((c) => {
      const counts = { expired: 0, expiring: 0, error: 0, ok: 0 };
      for (const x of corpCerts(db, c.id, at, policiesForCorp(db, c.id, all))) counts[x.state] += 1;
      return { corpId: c.id, code: c.code, name: c.name, ...counts };
    }).filter((x) => x.expired + x.expiring + x.error + x.ok > 0);
    res.json(out);
  }));
  return r;
}
