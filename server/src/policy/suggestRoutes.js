// 정책 위반 수정 제안 API
//
//   GET  /api/corps/:corpId/fix-suggestions        조회 가능하면 누구나(중앙 포함) — canApply 로 적용 가능 여부를 알려 준다
//   POST /api/corps/:corpId/fix-suggestions/apply  { keys: [...] } — 그 법인 장비를 관리하는 사람만(중앙 역할만으로는 403)
//
// 적용은 그 시점에 다시 계산한 제안 중 고른 키만, 장비별로 합쳐 한 번에 바꾼다(전부 한 트랜잭션).
// enforce 정책에 새로 걸리게 되는 장비·이름이 겹치는 장비는 건너뛰고 이유를 돌려준다.
import express from 'express';
import { requireAuth, canManageDevices } from '../auth/access.js';
import { readCorpOr404, deviceOut } from '../routes/corps.js';
import { policiesForCorp } from './store.js';
import { evaluateDevice } from './engine.js';
import { suggestFixes, applyTo, FIELD_LABEL } from './suggest.js';
import { normalizeTags, tagsToCol } from '../tags.js';
import { audit } from '../audit.js';
import { now, tx } from '../db.js';
import { wrap, bad, forbidden } from '../validate.js';

const MAX_KEYS = 2000;

export function loadCorpDevices(db, corpId) {
  const hw = new Map();
  for (const h of db.prepare('SELECT device_id, data FROM device_hardware WHERE corp_id = ?').all(corpId)) {
    try { hw.set(h.device_id, JSON.parse(h.data)); } catch { /* 깨진 행은 근거로 쓰지 않는다 */ }
  }
  return db.prepare("SELECT * FROM devices WHERE corp_id = ? AND status != 'retired' ORDER BY name").all(corpId)
    .map((d) => ({ ...deviceOut(d), hardware: hw.get(d.id) || null }));
}

export function suggestRouter(db) {
  const r = express.Router();
  r.use(requireAuth);

  r.get('/corps/:corpId/fix-suggestions', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    const policies = policiesForCorp(db, c.id);
    const devices = loadCorpDevices(db, c.id);
    const suggestions = suggestFixes(devices, policies);
    const violating = devices.filter((d) => evaluateDevice(d, policies).length).length;
    const dcs = new Map(db.prepare('SELECT id, code FROM datacenters WHERE corp_id = ?').all(c.id).map((d) => [d.id, d.code]));
    res.json({
      canApply: canManageDevices(req.user, c.id),
      violatingDevices: violating,
      coveredDevices: new Set(suggestions.map((s) => s.deviceId)).size,
      suggestions: suggestions.map((s) => ({ ...s, fieldLabel: FIELD_LABEL[s.field], datacenterCode: dcs.get(s.datacenterId) || '' })),
    });
  }));

  r.post('/corps/:corpId/fix-suggestions/apply', wrap((req, res) => {
    const c = readCorpOr404(db, req.user, req.params.corpId);
    if (!canManageDevices(req.user, c.id)) throw forbidden('법인 소속 관리자·운영자만 이 법인의 장비를 고칠 수 있습니다.');
    const keys = req.body?.keys;
    if (!Array.isArray(keys) || !keys.length || keys.length > MAX_KEYS || keys.some((k) => typeof k !== 'string' || k.length > 400)) {
      throw bad(`keys 는 제안 키 문자열 배열(1~${MAX_KEYS}개)입니다.`);
    }
    const want = new Set(keys);
    const policies = policiesForCorp(db, c.id);
    const devices = loadCorpDevices(db, c.id);
    const current = suggestFixes(devices, policies);
    const chosen = current.filter((s) => want.has(s.key));
    const stale = keys.length - chosen.length;
    const byDevice = new Map();
    for (const s of chosen) {
      if (!byDevice.has(s.deviceId)) byDevice.set(s.deviceId, []);
      byDevice.get(s.deviceId).push(s);
    }
    const devById = new Map(devices.map((d) => [d.id, d]));
    const names = new Set(devices.map((d) => d.name));
    const applied = [];
    const skipped = [];
    const t = now();
    tx(db, () => {
      const upd = db.prepare(`UPDATE devices SET name = ?, mgmt_address = ?, vendor = ?, model = ?, serial = ?, owner = ?, tags = ?,
        updated_by = ?, updated_at = ? WHERE id = ? AND corp_id = ? AND updated_at = ?`);
      for (const [id, list] of byDevice) {
        const before = devById.get(id);
        let next = before;
        for (const s of list) next = applyTo(next, s);
        const tg = normalizeTags(next.tags);
        if (tg.error) { skipped.push({ deviceId: id, deviceName: before.name, reason: tg.error }); continue; }
        next = { ...next, tags: tg.tags };
        const blockBefore = new Set(evaluateDevice(before, policies).filter((v) => v.enforcement === 'enforce').map((v) => v.policyId));
        const newBlock = evaluateDevice(next, policies).filter((v) => v.enforcement === 'enforce' && !blockBefore.has(v.policyId));
        if (newBlock.length) { skipped.push({ deviceId: id, deviceName: before.name, reason: `적용하면 새로 위반: ${newBlock.map((v) => v.policyName).join(', ')}` }); continue; }
        if (next.name !== before.name) {
          if (names.has(next.name)) { skipped.push({ deviceId: id, deviceName: before.name, reason: '같은 이름의 장비가 이미 있습니다.' }); continue; }
          names.delete(before.name); names.add(next.name);
        }
        const info = upd.run(next.name, next.mgmtAddress, next.vendor, next.model, next.serial, next.owner, tagsToCol(next.tags),
          req.user.id, t, id, c.id, before.updatedAt);
        if (!info.changes) { skipped.push({ deviceId: id, deviceName: before.name, reason: '그사이 장비가 바뀌었습니다 — 다시 불러오세요.' }); continue; }
        const changes = list.map((s) => ({ field: s.field, value: s.value, source: s.source }));
        audit(db, req.user, 'device.fix_applied', { corpId: c.id, target: next.name, detail: { from: before.name, changes } });
        applied.push({ deviceId: id, deviceName: next.name, changes });
      }
    });
    res.json({ applied, skipped, stale });
  }));

  return r;
}
