// 정책 위반 수정 제안 — 외부 전송 없이 포탈 안의 근거만으로 '이렇게 고치면 된다' 를 만든다(규칙·통계).
//
// 근거
//   관측값   : 엣지가 올린 Redfish 시스템 정보(제조사·모델·시리얼)
//   이웃 장비 : 같은 이름 앞부분 + 같은 데이터센터 + 같은 종류 → 같은 데이터센터 + 같은 종류 → 같은 종류 순으로
//              값이 있는 장비 2대 이상 중 60% 이상이 같은 값일 때만(최빈값). 동률이면 제안하지 않는다.
//   이름 변환 : 대소문자·구분자(_ 공백 → -)·정규식 앞머리 글자를 바꿔 본 후보 중 규칙에 맞고 법인 안에서 겹치지 않는 첫 이름
//
// 제안은 적용되지 않는다 — 장비를 관리하는 사람(법인 관리자·운영자)이 골라 승인해야 적용된다(routes 의 apply).
// 적용 시점에 다시 계산해 같은 키(장비·항목·값)가 아직 유효한 것만 바꾼다(그사이 바뀐 장비는 건너뜀).
import { evaluateDevice } from './engine.js';
import { tagKey } from '../tags.js';

export const FIELD_LABEL = { name: '이름', mgmtAddress: '관리 주소', vendor: '제조사', model: '모델', serial: '시리얼', owner: '담당자', tag: '태그' };
const MIN_SUPPORT = 2;
const MIN_SHARE = 0.6;
const MAX_NAME = 128;
// 장비마다 하나뿐인 값 — 이웃에서 빌려 오면 안 된다.
const UNIQUE_FIELDS = new Set(['serial', 'mgmtAddress']);
// Redfish 관측값으로 채울 수 있는 항목
const OBSERVED = { vendor: 'manufacturer', model: 'model', serial: 'serial' };

/** 이름 앞부분 — 끝의 숫자·구분자를 걷어 낸 것(kr-esx-r12-3 → kr-esx-r12). 너무 짧으면 null. */
export function namePrefix(name) {
  const p = String(name || '').toLowerCase().replace(/[-_.\s]*\d+[-_.\s]*$/, '').replace(/[-_.\s]+$/, '');
  return p.length >= 3 && p !== String(name || '').toLowerCase() ? p : null;
}

/** 값 목록 → 최빈값(지지 수·비율 조건을 넘을 때만) */
export function modeOf(values) {
  if (values.length < MIN_SUPPORT) return null;
  const n = new Map();
  for (const v of values) n.set(v, (n.get(v) || 0) + 1);
  const sorted = [...n.entries()].sort((a, b) => b[1] - a[1]);
  const [value, count] = sorted[0];
  if (sorted[1] && sorted[1][1] === count) return null;
  if (count < MIN_SUPPORT || count / values.length < MIN_SHARE) return null;
  return { value, count, total: values.length, share: count / values.length };
}

const TIERS = [
  { label: '이름이 비슷한 같은 데이터센터·종류 장비', test: (d, o, pre) => pre && o.datacenterId === d.datacenterId && o.type === d.type && namePrefix(o.name) === pre },
  { label: '같은 데이터센터·종류 장비', test: (d, o) => o.datacenterId === d.datacenterId && o.type === d.type },
  { label: '같은 종류 장비', test: (d, o) => o.type === d.type },
];

/** 이웃에게서 값 추정 — pick(o) 가 값을 주는 장비들 중 가장 가까운 묶음의 최빈값 */
function fromPeers(d, devices, pick) {
  const pre = namePrefix(d.name);
  for (let i = 0; i < TIERS.length; i += 1) {
    const vals = devices.filter((o) => o.id !== d.id && TIERS[i].test(d, o, pre)).map(pick).filter((v) => v !== null && v !== undefined && v !== '');
    const m = modeOf(vals);
    if (m) {
      const confidence = i === 0 && m.share >= 0.8 ? 'high' : i <= 1 && m.share >= 0.8 ? 'medium' : 'low';
      return { value: m.value, confidence, source: `${TIERS[i].label} ${m.total}대 중 ${m.count}대`, tier: i };
    }
  }
  return null;
}

/** 정규식 앞머리의 고정 글자(^KR- → 'KR-'). 특수 문자를 만나면 멈춘다. */
export function literalPrefix(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('^')) return '';
  let out = '';
  for (let i = 1; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\' && pattern[i + 1] === '-') { out += '-'; i += 1; continue; }
    if (!/[A-Za-z0-9_-]/.test(ch)) break;
    // 다음 글자가 반복자면 이 글자는 고정이 아니다.
    if (/[*+?{]/.test(pattern[i + 1] || '')) break;
    out += ch;
  }
  return out;
}

/** 이름 후보 — 규칙에 맞는 것만, 원래 이름에 가까운 순 */
export function nameCandidates(name, pattern) {
  let re;
  try { re = new RegExp(pattern); } catch { return []; }
  const base = String(name || '').trim();
  const dash = base.replace(/[_\s]+/g, '-');
  const forms = [base, dash].flatMap((s) => [s, s.toUpperCase(), s.toLowerCase()]);
  const pre = literalPrefix(pattern);
  const withPre = [];
  const swapped = []; // 다른 앞머리(us- 등)를 규칙의 앞머리로 바꾼 것 — 마지막 수단
  if (pre) {
    for (const f of forms) {
      if (f.toLowerCase().startsWith(pre.toLowerCase())) withPre.push(pre + f.slice(pre.length));
      else { withPre.push(pre + f); swapped.push(pre + f.replace(/^[A-Za-z]{2,3}[-_]/, '')); }
    }
  }
  const seen = new Set();
  const out = [];
  for (const c of [forms, withPre, swapped].flatMap((g) => g.flatMap((x) => [x, x.toUpperCase()]))) {
    if (!c || c === base || c.length > MAX_NAME || seen.has(c)) continue;
    seen.add(c);
    if (re.test(c)) out.push(c);
  }
  return out;
}

const keyOf = (s) => `${s.deviceId}|${s.field}|${s.value}`;

/**
 * 법인 장비 목록 → 수정 제안 목록. devices 는 deviceOut 모양(+ hardware: Redfish data 또는 null).
 * 한 장비·항목에 제안은 하나. 위반을 고치는 데 필요한 항목만 제안한다.
 */
export function suggestFixes(devices, policies) {
  const names = new Set(devices.map((d) => d.name));
  const taken = new Set();
  const out = [];
  for (const d of devices) {
    const violations = evaluateDevice(d, policies);
    if (!violations.length) continue;
    const done = new Set();
    for (const v of violations) {
      const p = policies.find((x) => x.id === v.policyId);
      if (!p) continue;
      const rules = p.rules || {};
      const push = (s) => {
        const id = `${s.field}|${s.field === 'tag' ? tagKey(s.value) : ''}`;
        if (done.has(id)) return;
        done.add(id);
        out.push({ key: keyOf({ deviceId: d.id, ...s }), deviceId: d.id, deviceName: d.name, deviceType: d.type, datacenterId: d.datacenterId,
          policyId: p.id, policyName: p.name, enforcement: p.enforcement, warning: null, ...s });
      };
      if (p.type === 'naming') {
        const cand = nameCandidates(d.name, rules.pattern).find((c) => !names.has(c) && !taken.has(c));
        if (!cand) continue;
        taken.add(cand);
        push({
          field: 'name', current: d.name, value: cand, confidence: 'medium', source: '이름 규칙에 맞게 글자 모양만 바꿈',
          warning: d.type === 'esxi_host' ? 'ESXi 호스트는 vCenter 의 호스트 이름으로 맞춰 수집합니다 — vCenter 이름도 같이 바꾸지 않으면 수집이 끊깁니다.' : '엣지는 다음 설정 동기화 때 새 이름으로 보고합니다.',
        });
      } else if (p.type === 'required_fields') {
        for (const f of rules.fields || []) {
          if (String(d[f] ?? '').trim()) continue;
          const obsKey = OBSERVED[f];
          const obs = obsKey && d.hardware ? String(d.hardware[obsKey] ?? '').trim() : '';
          if (obs) { push({ field: f, current: '', value: obs.slice(0, 100), confidence: 'high', source: 'Redfish 관측값' }); continue; }
          if (UNIQUE_FIELDS.has(f)) continue;
          const g = fromPeers(d, devices, (o) => String(o[f] ?? '').trim() || null);
          if (g) push({ field: f, current: '', value: g.value, confidence: g.confidence, source: g.source });
        }
        const keys = new Set((d.tags || []).map(tagKey));
        for (const k of rules.tagKeys || []) {
          if (keys.has(k)) continue;
          const g = fromPeers(d, devices, (o) => (o.tags || []).find((t) => tagKey(t) === k) || null);
          if (g) push({ field: 'tag', current: '', value: g.value, confidence: g.confidence, source: g.source });
        }
      }
    }
  }
  return out;
}

/** 제안 하나를 장비에 반영한 새 장비 값(deviceOut 모양) */
export function applyTo(d, s) {
  if (s.field === 'tag') {
    const k = tagKey(s.value);
    if ((d.tags || []).some((t) => tagKey(t) === k)) return d;
    return { ...d, tags: [...(d.tags || []), s.value].sort() };
  }
  return { ...d, [s.field]: s.value };
}
