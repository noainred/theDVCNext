// 정책 엔진 — 중앙이 내린 정책을 법인 장비에 적용·평가한다. 순수 함수(DB 의존 없음).
//
// 정책 종류(type)
//   naming          : rules = { pattern: '^KR-[A-Z0-9-]+$', deviceTypes?: [...] }  장비 이름 규칙
//   required_fields : rules = { fields: ['serial','model',...], tagKeys?: ['env',...], deviceTypes?: [...] } 필수 입력 항목·필수 태그 키
//   monitoring      : rules = { pollIntervalSec, thresholds: { cpu, memory, disk, ready(%), latency(ms), certDays(일), fullDays(일), datastore(%), clusterN1(%), portErrors(건/수집 1회) }, forMinutes?, tagFilter? }  법인에 배포하는 감시 설정
//                     forMinutes: 조건이 그만큼 이어져야 이벤트를 연다(깜빡임 억제). tagFilter: 그 태그 장비에만 적용(임계치·지속 시간만 — 주기는 법인 단위)
//
// enforcement
//   enforce : 등록·수정 시 위반이면 거부(422)
//   audit   : 등록은 허용하고 준수 현황에 위반으로만 집계
//
// 적용 대상: target_all=1 이면 전 법인, 아니면 policy_targets 의 법인.

import { parseTagFilter, matchTags } from '../tags.js';

export const POLICY_TYPES = Object.freeze(['naming', 'required_fields', 'monitoring']);
export const ENFORCEMENTS = Object.freeze(['enforce', 'audit']);
export const DEVICE_TYPES = Object.freeze(['vcenter', 'esxi_host', 'server', 'storage', 'network', 'san_switch', 'other']);
export const DEVICE_FIELDS = Object.freeze(['mgmtAddress', 'vendor', 'model', 'serial', 'owner']);

const MAX_PATTERN = 200;
const MAX_NAME = 128;
// 반복자(+ * {n,})가 들어 있는 그룹에 다시 반복자가 붙는 형태 · 선택(|)이 든 그룹에 반복자가 붙는 형태.
const NESTED_QUANTIFIER = /\([^()]*(?:[+*]|\{\d+,\d*\}|\|)[^()]*\)\s*(?:[+*]|\{\d+,\d*\})/;
const BACKREF = /\\[1-9]/;
const TAG_KEY_RE = /^[a-z0-9][a-z0-9_.\-/]{0,63}$/;

/** 정책 rules 검증·정규화. 문제가 있으면 { error } */
export function normalizeRules(type, rules) {
  const r = rules && typeof rules === 'object' && !Array.isArray(rules) ? rules : {};
  const deviceTypes = Array.isArray(r.deviceTypes) ? r.deviceTypes.filter((t) => DEVICE_TYPES.includes(t)) : [];
  if (type === 'naming') {
    if (typeof r.pattern !== 'string' || !r.pattern || r.pattern.length > MAX_PATTERN) {
      return { error: `이름 규칙(pattern)은 1~${MAX_PATTERN}자 정규식이어야 합니다.` };
    }
    try { new RegExp(r.pattern); } catch { return { error: '이름 규칙 정규식이 올바르지 않습니다.' }; }
    // 중첩 반복((a+)+ · (a*)* · (a|a)+ 류)은 지수 역추적(ReDoS)을 일으킬 수 있어 받지 않는다.
    if (NESTED_QUANTIFIER.test(r.pattern) || BACKREF.test(r.pattern)) {
      return { error: '반복이 중첩된 정규식이나 역참조는 쓸 수 없습니다(성능 보호).' };
    }
    return { rules: { pattern: r.pattern, deviceTypes } };
  }
  if (type === 'required_fields') {
    const fields = Array.isArray(r.fields) ? [...new Set(r.fields.filter((f) => DEVICE_FIELDS.includes(f)))] : [];
    const rawKeys = Array.isArray(r.tagKeys) ? r.tagKeys : typeof r.tagKeys === 'string' ? r.tagKeys.split(/[\s,;]+/) : [];
    const tagKeys = [...new Set(rawKeys.filter((k) => typeof k === 'string').map((k) => k.trim().toLowerCase()).filter(Boolean))];
    if (tagKeys.length > 20 || tagKeys.some((k) => !TAG_KEY_RE.test(k))) return { error: '필수 태그 키는 영문 소문자·숫자·_ . - / 로 20개까지입니다.' };
    if (!fields.length && !tagKeys.length) return { error: `필수 항목(fields)이나 필수 태그 키(tagKeys)를 하나 이상 지정하세요: ${DEVICE_FIELDS.join(', ')}` };
    return { rules: { fields, tagKeys, deviceTypes } };
  }
  if (type === 'monitoring') {
    const out = {};
    const iv = Number(r.pollIntervalSec);
    if (r.pollIntervalSec !== undefined && r.pollIntervalSec !== null && r.pollIntervalSec !== '') {
      if (!Number.isInteger(iv) || iv < 30 || iv > 86400) return { error: '수집 주기(pollIntervalSec)는 30~86400초 정수입니다.' };
      out.pollIntervalSec = iv;
    }
    if (r.forMinutes !== undefined && r.forMinutes !== null && r.forMinutes !== '') {
      const fm = Number(r.forMinutes);
      if (!Number.isInteger(fm) || fm < 0 || fm > 1440) return { error: '지속 시간(forMinutes)은 0~1440분 정수입니다.' };
      out.forMinutes = fm;
    }
    if (r.tagFilter !== undefined && r.tagFilter !== null && String(r.tagFilter).trim() !== '') {
      if (typeof r.tagFilter !== 'string' || r.tagFilter.length > 200) return { error: '태그 범위(tagFilter)는 200자 이하 문자열입니다.' };
      const tf = parseTagFilter(r.tagFilter.trim());
      if (tf.error) return { error: `태그 범위: ${tf.error}` };
      if (!tf.terms.length) return { error: '태그 범위가 비어 있습니다.' };
      if (out.pollIntervalSec !== undefined) return { error: '수집 주기는 법인 단위라 태그 범위 정책에는 둘 수 없습니다(임계치·지속 시간만).' };
      out.tagFilter = r.tagFilter.trim().replace(/\s+/g, ' ');
    }
    const th = r.thresholds && typeof r.thresholds === 'object' ? r.thresholds : {};
    const thresholds = {};
    // cpu·memory·disk·ready 는 %(0 초과 100 이하), latency 는 디스크 지연 ms(0 초과 100000 이하)
    for (const k of ['cpu', 'memory', 'disk', 'ready', 'latency']) {
      if (th[k] === undefined || th[k] === null || th[k] === '') continue;
      const v = Number(th[k]);
      const hi = k === 'latency' ? 100000 : 100;
      if (!Number.isFinite(v) || v <= 0 || v > hi) return { error: k === 'latency' ? '디스크 지연 임계치는 0 초과 100000 이하(ms)입니다.' : `임계치 ${k} 는 0 초과 100 이하(%)입니다.` };
      thresholds[k] = v;
    }
    // 인증서 만료 경고 날수 — 0~365 정수, 0 이면 인증서 이벤트를 열지 않는다(지정하지 않으면 30일).
    if (th.certDays !== undefined && th.certDays !== null && th.certDays !== '') {
      const v = Number(th.certDays);
      if (!Number.isInteger(v) || v < 0 || v > 365) return { error: '인증서 만료 경고(certDays)는 0~365일 정수입니다(0 = 끔).' };
      thresholds.certDays = v;
    }
    // 용량 가득 참 예고 — 예측상 디스크·메모리가 이 날수 안에 100% 가 되면 이벤트. 0~90 정수, 0 = 끔(지정하지 않으면 7일).
    if (th.fullDays !== undefined && th.fullDays !== null && th.fullDays !== '') {
      const v = Number(th.fullDays);
      if (!Number.isInteger(v) || v < 0 || v > 90) return { error: '용량 가득 참 예고(fullDays)는 0~90일 정수입니다(0 = 끔).' };
      thresholds.fullDays = v;
    }
    // 데이터스토어 사용률 경고(%) — 0~100 정수, 0 = 끔(지정하지 않으면 85).
    if (th.datastore !== undefined && th.datastore !== null && th.datastore !== '') {
      const v = Number(th.datastore);
      if (!Number.isInteger(v) || v < 0 || v > 100) return { error: '데이터스토어 사용률 경고(datastore)는 0~100 정수(%)입니다(0 = 끔).' };
      thresholds.datastore = v;
    }
    // 클러스터 N+1 메모리 경고(%) — 호스트 1대 장애 시 메모리 사용률. 0~200 정수, 0 = 끔(지정하지 않으면 100).
    if (th.clusterN1 !== undefined && th.clusterN1 !== null && th.clusterN1 !== '') {
      const v = Number(th.clusterN1);
      if (!Number.isInteger(v) || v < 0 || v > 200) return { error: '클러스터 N+1 경고(clusterN1)는 0~200 정수(%)입니다(0 = 끔).' };
      thresholds.clusterN1 = v;
    }
    // 스위치 포트 오류 증가(직전 수집 이후 합계) — 1~1e9 정수. 지정하지 않으면 오류 증가로는 이벤트를 열지 않는다.
    if (th.portErrors !== undefined && th.portErrors !== null && th.portErrors !== '') {
      const v = Number(th.portErrors);
      if (!Number.isInteger(v) || v < 1 || v > 1e9) return { error: '포트 오류 임계치(portErrors)는 1 이상 정수(건/수집 1회)입니다.' };
      thresholds.portErrors = v;
    }
    if (Object.keys(thresholds).length) out.thresholds = thresholds;
    if (out.pollIntervalSec === undefined && !out.thresholds && out.forMinutes === undefined) return { error: '수집 주기·임계치·지속 시간 중 하나 이상 지정하세요.' };
    return { rules: out };
  }
  return { error: `알 수 없는 정책 종류입니다: ${POLICY_TYPES.join(', ')}` };
}

const appliesToType = (rules, deviceType) => !rules.deviceTypes?.length || rules.deviceTypes.includes(deviceType);

const regexCache = new Map();
function compiled(pattern) {
  let re = regexCache.get(pattern);
  if (re === undefined) {
    try { re = new RegExp(pattern); } catch { re = null; }
    if (regexCache.size > 500) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

/** 장비 1대를 정책 목록에 비춰 위반 목록을 돌려준다. */
export function evaluateDevice(device, policies) {
  const violations = [];
  for (const p of policies) {
    if (!p.enabled) continue;
    const rules = p.rules || {};
    if (!appliesToType(rules, device.type)) continue;
    if (p.type === 'naming') {
      const name = String(device.name || '').slice(0, MAX_NAME);
      const re = compiled(rules.pattern);
      const ok = !!re && re.test(name);
      if (!ok) violations.push({ policyId: p.id, policyName: p.name, enforcement: p.enforcement, message: `이름이 규칙(${rules.pattern})에 맞지 않습니다.` });
    } else if (p.type === 'required_fields') {
      const missing = (rules.fields || []).filter((f) => !String(device[f] ?? '').trim());
      const keys = new Set((device.tags || []).map((t) => (t.includes(':') ? t.slice(0, t.indexOf(':')) : t)));
      const missingTags = (rules.tagKeys || []).filter((k) => !keys.has(k));
      const parts = [];
      if (missing.length) parts.push(`필수 항목 누락: ${missing.join(', ')}`);
      if (missingTags.length) parts.push(`필수 태그 없음: ${missingTags.map((k) => `${k}:…`).join(', ')}`);
      if (parts.length) violations.push({ policyId: p.id, policyName: p.name, enforcement: p.enforcement, message: parts.join(' · ') });
    }
  }
  return violations;
}

/**
 * 법인에 적용되는 감시 설정을 합친다. 법인 지정 정책이 전 법인 정책보다 우선하고,
 * 같은 범주 안에서는 나중에 수정된 정책이 우선한다.
 */
export function effectiveMonitoring(policies) {
  return monitoringFor(policies)(null);
}

/**
 * 장비별 감시 설정 해석기 — (tags) → { pollIntervalSec, thresholds, forMinutes, sources }.
 * 우선순위(뒤가 이긴다): 전 법인 < 법인 지정 < 태그 범위. 같은 단계 안에서는 나중에 수정된 것이 이긴다.
 * tags 가 null 이면 법인 기본값(태그 범위 정책 제외). 같은 태그 조합은 캐시한다.
 */
export function monitoringFor(policies) {
  const rank = (p) => (p.rules.tagFilter ? 2 : p.targetAll ? 0 : 1);
  const mons = policies.filter((p) => p.enabled && p.type === 'monitoring')
    .map((p) => ({ p, terms: p.rules.tagFilter ? parseTagFilter(p.rules.tagFilter).terms || [] : null }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.p.updatedAt - b.p.updatedAt);
  const cache = new Map();
  return (tags) => {
    const key = tags ? tags.join(' ') : '\u0000';
    let out = cache.get(key);
    if (out) return out;
    out = { pollIntervalSec: null, thresholds: {}, forMinutes: 0, sources: [] };
    for (const { p, terms } of mons) {
      if (terms && (!tags || !matchTags(tags, terms))) continue;
      if (p.rules.pollIntervalSec != null) out.pollIntervalSec = p.rules.pollIntervalSec;
      Object.assign(out.thresholds, p.rules.thresholds || {});
      if (p.rules.forMinutes != null) out.forMinutes = p.rules.forMinutes;
      out.sources.push({ policyId: p.id, name: p.name, version: p.version, ...(terms ? { tagFilter: p.rules.tagFilter } : {}) });
    }
    if (cache.size > 2000) cache.clear();
    cache.set(key, out);
    return out;
  };
}
