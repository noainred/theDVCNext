// 구성 변경 이력 · 버전 분포 API — 조회 범위 법인만(범위 밖 404).
import express from 'express';
import { requireAuth } from '../auth/access.js';
import { readCorpOr404 } from '../routes/corps.js';
import { CONFIG_FIELDS, changesFor } from './inventory.js';

export { changesFor };
import { wrap, intId } from '../validate.js';

// 버전 분포를 볼 항목 — 같은 모델 안에서 값이 여러 개면 '표준에서 벗어남' 후보
export const DRIFT_FIELDS = Object.freeze(['esxiVersion', 'esxiBuild', 'vcVersion', 'storageVersion', 'netVersion', 'bios', 'bmcFirmware']);

/** 순수 함수 — [{ deviceId, name, type, data }] → 항목·모델별 값 분포(값이 2개 이상인 묶음이 앞). */
export function versionSpread(rows) {
  const groups = new Map();
  for (const r of rows) {
    const model = r.data.model || '(모델 모름)';
    for (const f of DRIFT_FIELDS) {
      const v = r.data[f];
      if (v == null) continue;
      // ESXi·vCenter 버전은 모델과 무관하게 장비 종류 단위로, 펌웨어·BIOS 는 모델 단위로 묶는다.
      const scope = f.startsWith('esxi') || f.startsWith('vc') ? r.type : model;
      const key = `${f}|${scope}`;
      if (!groups.has(key)) groups.set(key, { field: f, fieldLabel: CONFIG_FIELDS[f], scope, values: new Map() });
      const g = groups.get(key);
      if (!g.values.has(v)) g.values.set(v, []);
      g.values.get(v).push({ id: r.deviceId, name: r.name });
    }
  }
  return [...groups.values()].map((g) => {
    const values = [...g.values].map(([value, devs]) => ({ value, count: devs.length, devices: devs.slice(0, 20) }))
      .sort((a, b) => b.count - a.count || String(b.value).localeCompare(String(a.value), undefined, { numeric: true }));
    return { field: g.field, fieldLabel: g.fieldLabel, scope: g.scope, total: values.reduce((a, v) => a + v.count, 0), drift: values.length > 1, values };
  }).sort((a, b) => Number(b.drift) - Number(a.drift) || a.field.localeCompare(b.field) || String(a.scope).localeCompare(String(b.scope)));
}

export function inventoryRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/corps/:corpId/changes', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const deviceId = req.query.deviceId ? intId(req.query.deviceId, 'deviceId') : null;
    res.json({ days, items: changesFor(db, c.id, { days, deviceId }) });
  }));

  r.get('/corps/:corpId/versions', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const rows = db.prepare(
      `SELECT g.device_id, g.data, d.name, d.type FROM device_config g JOIN devices d ON d.id = g.device_id
        WHERE g.corp_id = ? AND d.status != 'retired'`,
    ).all(c.id).flatMap((x) => {
      try { return [{ deviceId: x.device_id, name: x.name, type: x.type, data: JSON.parse(x.data) }]; } catch { return []; }
    });
    res.json(versionSpread(rows));
  }));
  return r;
}
