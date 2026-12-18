// vCenter 수집기 — vSphere vim25 SOAP(PropertyCollector)로 호스트·VM·데이터스토어 요약을 읽는다.
// REST 목록 API 에는 호스트 CPU·메모리 사용량(quickStats)이 없어서 SOAP 를 쓴다. Node 내장 모듈만 쓴다.
//
// 자격증명은 법인 엣지의 설정 파일에만 있고 중앙으로 보내지 않는다. 중앙에는 집계 결과만 간다.
// TLS: 시스템 CA 또는 caFile(vCenter VMCA 루트 인증서 PEM)로 검증한다. 검증을 끄는 옵션은 두지 않는다.
// 인증 실패(InvalidLogin)는 authFailed 로 표시해 호출 쪽이 같은 설정으로 다시 시도하지 않게 한다(계정 잠금 방지).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { ApplianceClient, readAppliance } from './appliance.js';

const SOAP_ACTION = '"urn:vim25/8.0.0.1"';
const MAX_RESPONSE = 64 * 1024 * 1024;
const PAGE = 500;
const MAX_SNAPSHOTS = 200; // VM 하나에서 읽을 스냅숏 수 상한
const MAX_VM_DATASTORES = 16; // VM 하나가 쓰는 데이터스토어 상한
export const MAX_VM_NETWORKS = 10; // VM 하나의 네트워크(vNIC 이 붙은 포트그룹) 상한
export const MAX_VMS = 20000; // vCenter 하나에서 중앙으로 보낼 VM 수 상한

const ENVELOPE = (body) => '<?xml version="1.0" encoding="UTF-8"?>'
  + '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" '
  + `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const unesc = (s) => s.replace(/&(lt|gt|amp|apos|quot);/g, (_, e) => ({ lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' }[e]));

export class VcError extends Error {
  constructor(message, { authFailed = false, fault = null } = {}) {
    super(message);
    this.authFailed = authFailed;
    this.fault = fault;
  }
}

/** RetrievePropertiesEx 응답 → [{ type, ref, props: { path: 값 } }] (스칼라 값만). 선형 정규식만 쓴다. */
export function parseObjects(xml) {
  const out = [];
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="([A-Za-z]+)">([^<]*)<\/obj>/.exec(body);
    if (!obj) continue;
    const props = {};
    const propRe = /<propSet><name>([^<]*)<\/name><val[^>]*>([^<]*)<\/val><\/propSet>/g;
    let p;
    while ((p = propRe.exec(body))) props[p[1]] = unesc(p[2]);
    // 스냅숏 트리(복합 값) — 만든 시각만 모은다. 트리 깊이와 상관없이 createTime 을 선형으로 훑는다.
    const si = body.indexOf('<propSet><name>snapshot</name>');
    if (si >= 0) {
      const end = body.indexOf('</propSet>', si);
      const seg = body.slice(si, end < 0 ? body.length : end);
      const times = [];
      const tRe = /<createTime>([^<]{1,64})<\/createTime>/g;
      let tm;
      while ((tm = tRe.exec(seg)) && times.length < MAX_SNAPSHOTS) times.push(tm[1]);
      props['snapshot.createTimes'] = times;
    }
    // VM 이 쓰는 데이터스토어(ArrayOfManagedObjectReference) — 참조 값(datastore-NN)만 모은다. 중앙은 데이터스토어 보고의 key 와 맞춘다.
    // 속성 이름은 <propSet> 바로 뒤의 것만 본다 — 스냅숏 이름이 'datastore'·'network' 여도 스냅숏 트리 안의 <name> 을 속성으로 잘못 잡지 않게(0.17.0).
    const di = body.indexOf('<propSet><name>datastore</name>');
    if (di >= 0) {
      const end = body.indexOf('</propSet>', di);
      const seg = body.slice(di, end < 0 ? body.length : end);
      const refs = [];
      const dRe = />([^<>]{1,80})<\/ManagedObjectReference>/g;
      let dm;
      while ((dm = dRe.exec(seg)) && refs.length < MAX_VM_DATASTORES) refs.push(dm[1]);
      props['datastore.refs'] = refs;
    }
    // VM 이 붙은 네트워크(포트그룹 — 0.17.0, ArrayOfManagedObjectReference) — 참조 값만. 이름은 같은 응답의 Network 개체로 바꾼다(summarize).
    const ni = body.indexOf('<propSet><name>network</name>');
    if (ni >= 0) {
      const end = body.indexOf('</propSet>', ni);
      const seg = body.slice(ni, end < 0 ? body.length : end);
      const refs = [];
      const nRe = />([^<>]{1,80})<\/ManagedObjectReference>/g;
      let nm;
      while ((nm = nRe.exec(seg)) && refs.length < MAX_VM_NETWORKS) refs.push(nm[1]);
      props['network.refs'] = refs;
    }
    out.push({ type: obj[1], ref: obj[2], props });
  }
  return out;
}

const tag = (xml, name) => {
  const m = new RegExp(`<${name}[^>]*>([^<]*)</${name}>`).exec(xml);
  return m ? unesc(m[1]) : null;
};

export class VcClient {
  /** @param {{ url: string, username: string, password: string, ca?: string|Buffer, timeoutMs?: number }} o */
  constructor(o) {
    const u = new URL(o.url);
    // 비밀번호가 평문으로 가지 않게 https 만 받는다(같은 장비 안의 시험용 http://127.0.0.1·localhost 만 예외).
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new VcError('vCenter 주소는 https:// 여야 합니다.');
    this.endpoint = new URL('/sdk', u);
    this.username = o.username;
    this.password = o.password;
    this.ca = o.ca;
    this.timeoutMs = o.timeoutMs || 30000;
    this.cookie = null;
    this.sc = null;
    this.aborted = false;
    this.current = null;
  }

  /** 진행 중인 요청을 끊고 이후 호출을 막는다(시한 초과 시 세션을 실제로 끊기 위해). */
  abort() {
    this.aborted = true;
    if (this.current) this.current.destroy(new VcError('수집 시한 초과로 중단'));
  }

  call(body) {
    if (this.aborted) return Promise.reject(new VcError('수집 시한 초과로 중단'));
    const isHttps = this.endpoint.protocol === 'https:';
    const payload = ENVELOPE(body);
    return new Promise((resolve, reject) => {
      const req = (isHttps ? https : http).request(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'text/xml; charset=utf-8', soapaction: SOAP_ACTION, 'content-length': Buffer.byteLength(payload),
          ...(this.cookie ? { cookie: this.cookie } : {}),
        },
        ...(isHttps ? { ca: this.ca, rejectUnauthorized: true } : {}),
        timeout: this.timeoutMs,
      }, (res) => {
        // 리다이렉트를 따라가지 않는다(로그인 본문을 다른 곳으로 보내지 않게).
        if (res.statusCode >= 300 && res.statusCode < 400) { res.resume(); reject(new VcError(`vCenter 가 리다이렉트를 보냈습니다(HTTP ${res.statusCode}).`)); return; }
        const sc = res.headers['set-cookie'];
        if (sc && sc[0]) this.cookie = sc[0].split(';')[0];
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_RESPONSE) { req.destroy(new VcError('vCenter 응답이 너무 큽니다.')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400 || text.includes('<soapenv:Fault>') || text.includes(':Fault>')) {
            const fault = /xsi:type="([A-Za-z]+)"/.exec(/<detail>[\s\S]{0,2000}/.exec(text)?.[0] || '')?.[1] || null;
            const authFailed = fault === 'InvalidLogin' || /InvalidLogin/.test(text.slice(0, 4000));
            // 응답 원문은 싣지 않는다(비밀·장비 정보가 섞일 수 있다). faultstring 만 짧게.
            const msg = (tag(text, 'faultstring') || `HTTP ${res.statusCode}`).slice(0, 200);
            reject(new VcError(authFailed ? `vCenter 인증 실패 — ${msg}` : `vCenter 오류 — ${msg}`, { authFailed, fault }));
            return;
          }
          resolve(text);
        });
        res.on('error', reject);
      });
      this.current = req;
      req.on('close', () => { if (this.current === req) this.current = null; });
      req.on('timeout', () => req.destroy(new VcError(`vCenter 응답 없음(${this.timeoutMs}ms)`)));
      req.on('error', (e) => reject(e instanceof VcError ? e : new VcError(`vCenter 연결 실패 — ${e.code || e.message}`)));
      req.end(payload);
    });
  }

  async login() {
    const xml = await this.call('<RetrieveServiceContent xmlns="urn:vim25"><_this type="ServiceInstance">ServiceInstance</_this></RetrieveServiceContent>');
    this.sc = {
      rootFolder: tag(xml, 'rootFolder'), propertyCollector: tag(xml, 'propertyCollector'),
      viewManager: tag(xml, 'viewManager'), sessionManager: tag(xml, 'sessionManager'), perfManager: tag(xml, 'perfManager'),
      version: tag(xml, 'version'), build: tag(xml, 'build'), apiType: tag(xml, 'apiType'),
    };
    if (!this.sc.propertyCollector || !this.sc.sessionManager) throw new VcError('vCenter 서비스 정보를 읽지 못했습니다.');
    await this.call(`<Login xmlns="urn:vim25"><_this type="SessionManager">${esc(this.sc.sessionManager)}</_this>`
      + `<userName>${esc(this.username)}</userName><password>${esc(this.password)}</password></Login>`);
  }

  async logout() {
    if (!this.sc || !this.cookie) return;
    try { await this.call(`<Logout xmlns="urn:vim25"><_this type="SessionManager">${esc(this.sc.sessionManager)}</_this></Logout>`); } catch { /* best effort */ }
  }

  /** 컨테이너 뷰로 specs 종류의 모든 개체를 찾고 specs 의 속성을 페이지 단위로 읽는다 — 응답 원문(XML) 쪽들. 복합 값을 따로 읽어야 하는 호출(경보·호스트 구성)이 쓴다.
   *  onPage 를 주면 쪽마다 넘기고 원문을 쌓지 않는다(VM 수만 대 응답을 한꺼번에 들고 있지 않게). */
  async retrieveXml(specs, onPage = null) {
    const view = tag(await this.call(`<CreateContainerView xmlns="urn:vim25"><_this type="ViewManager">${esc(this.sc.viewManager)}</_this>`
      + `<container type="Folder">${esc(this.sc.rootFolder)}</container>${specs.map((s) => `<type>${s.type}</type>`).join('')}`
      + '<recursive>true</recursive></CreateContainerView>'), 'returnval');
    if (!view) throw new VcError('컨테이너 뷰를 만들지 못했습니다.');
    const pc = esc(this.sc.propertyCollector);
    const specSet = '<specSet>'
      + specs.map((s) => `<propSet><type>${s.type}</type>${s.paths.map((p) => `<pathSet>${p}</pathSet>`).join('')}</propSet>`).join('')
      + `<objectSet><obj type="ContainerView">${esc(view)}</obj><skip>true</skip>`
      + '<selectSet xsi:type="TraversalSpec"><name>view</name><type>ContainerView</type><path>view</path><skip>false</skip></selectSet>'
      + '</objectSet></specSet>';
    const parts = [];
    try {
      let xml = await this.call(`<RetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${pc}</_this>${specSet}`
        + `<options><maxObjects>${PAGE}</maxObjects></options></RetrievePropertiesEx>`);
      for (let page = 0; page < 1000; page += 1) {
        if (onPage) onPage(xml); else parts.push(xml);
        const token = tag(xml, 'token');
        if (!token) break;
        xml = await this.call(`<ContinueRetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${pc}</_this>`
          + `<token>${esc(token)}</token></ContinueRetrievePropertiesEx>`);
      }
    } finally {
      try { await this.call(`<DestroyView xmlns="urn:vim25"><_this type="ContainerView">${esc(view)}</_this></DestroyView>`); } catch { /* best effort */ }
    }
    return parts;
  }

  /** 스칼라 속성만 — [{ type, ref, props }] */
  async retrieve(specs) {
    const objects = [];
    await this.retrieveXml(specs, (xml) => { objects.push(...parseObjects(xml)); });
    return objects;
  }

  /** 경보 개체(Alarm)들의 이름 — 컨테이너 뷰 없이 개체를 바로 지정한다. */
  async alarmNames(refs) {
    if (!refs.length) return {};
    const pc = esc(this.sc.propertyCollector);
    const xml = await this.call(`<RetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${pc}</_this><specSet>`
      + '<propSet><type>Alarm</type><pathSet>info.name</pathSet></propSet>'
      + refs.map((r) => `<objectSet><obj type="Alarm">${esc(r)}</obj><skip>false</skip></objectSet>`).join('')
      + `</specSet><options><maxObjects>${PAGE}</maxObjects></options></RetrievePropertiesEx>`);
    return parseAlarmNames(xml);
  }

  /** 개체 경보 상태 원문(XML) — 컨테이너 뷰로 types 의 triggeredAlarmState 와 이름을 읽는다. 페이지를 이어 받는다. */
  async alarmStatesXml(types) {
    return this.retrieveXml(types.map((t) => ({ type: t, paths: ['name', 'triggeredAlarmState'] })));
  }

}

const HOST_PATHS = ['name', 'parent', 'runtime.connectionState', 'runtime.inMaintenanceMode', 'summary.hardware.cpuMhz', 'summary.hardware.numCpuCores', 'summary.hardware.memorySize', 'summary.quickStats.overallCpuUsage', 'summary.quickStats.overallMemoryUsage',
  'summary.config.product.version', 'summary.config.product.build', 'summary.hardware.vendor', 'summary.hardware.model', 'summary.rebootRequired', 'runtime.bootTime'];
// ESXi 보안 구성(0.13.0, conf.hostConfig !== false) — vSphere 보안 구성 가이드에서 API 로 읽을 수 있는 것만:
//   서비스(SSH = TSM-SSH · ESXi Shell = TSM · ntpd)의 실행 여부와 시작 정책, NTP 서버 목록, 잠금 모드.
//   매 수집마다 읽지 않고 30분에 한 번(호스트가 바뀌면 바로) 읽는다 — 서비스 목록은 호스트마다 수 KB 다.
//   시간대(timeZone.key)를 함께 읽어 '날짜·시간 설정을 읽었는데 NTP 서버가 비었음' 과 '못 읽음' 을 가른다.
const HOSTCFG_PATHS = ['config.lockdownMode', 'config.dateTimeInfo.timeZone.key', 'config.dateTimeInfo.ntpConfig.server', 'config.service.service', 'configManager.advancedOption'];
const HOSTCFG_REFRESH_MS = 30 * 60000;
const hostCfgCache = new Map(); // vCenter url → { at, refs(호스트 ref 문자열), byRef }
export const _resetHostCfgCache = () => hostCfgCache.clear();
const SERVICE_KEYS = { 'TSM-SSH': 'ssh', TSM: 'shell', ntpd: 'ntpd' };
const MAX_NTP = 8;

/** 호스트 구성 응답 → { 호스트 ref: { readable, lockdown, ntpServers, services:{ ssh|shell|ntpd: { running, policy } } } } — 선형 탐색만. */
export function parseHostConfig(xml) {
  const out = {};
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="HostSystem">([^<]*)<\/obj>/.exec(body);
    if (!obj) continue;
    const seg = (name) => {
      const i = body.indexOf(`<name>${name}</name>`);
      if (i < 0) return null;
      const e = body.indexOf('</propSet>', i);
      return body.slice(i, e < 0 ? body.length : e);
    };
    const lock = seg('config.lockdownMode');
    const lockVal = lock ? /<val[^>]*>([^<]{1,40})<\/val>/.exec(lock)?.[1] ?? null : null;
    const tz = seg('config.dateTimeInfo.timeZone.key');
    const ntpSeg = seg('config.dateTimeInfo.ntpConfig.server');
    let ntpServers = null;
    if (ntpSeg) {
      ntpServers = [];
      const re = /<string>([^<]{1,255})<\/string>/g;
      let x;
      while ((x = re.exec(ntpSeg)) && ntpServers.length < MAX_NTP) { const v = unesc(x[1]).trim().slice(0, 128); if (v) ntpServers.push(v); }
    } else if (tz) ntpServers = []; // 날짜·시간 설정은 읽었는데 서버 목록 속성이 없음 = 서버 없음
    const services = {};
    const svcSeg = seg('config.service.service');
    if (svcSeg) {
      let i = 0;
      for (let n = 0; n < 200; n += 1) {
        const a = openAt(svcSeg, 'HostService', i); // <HostService> · <HostService xsi:type="HostService"> 둘 다
        if (a < 0) break;
        const b = svcSeg.indexOf('</HostService>', a);
        const one = svcSeg.slice(a, b < 0 ? svcSeg.length : b);
        i = b < 0 ? svcSeg.length : b + 14;
        const key = /<key>([^<]{1,64})<\/key>/.exec(one)?.[1];
        const name = key ? SERVICE_KEYS[key] : null;
        if (!name) continue;
        const running = /<running>(true|false)<\/running>/.exec(one)?.[1];
        services[name] = { running: running === 'true' ? true : running === 'false' ? false : null, policy: /<policy>([^<]{1,16})<\/policy>/.exec(one)?.[1] ?? null };
      }
    }
    // 고급 설정 관리자(OptionManager) 참조 — 0.22.0 원격 syslog·MOB·계정 잠금을 호스트마다 QueryOptions 로 읽을 때 쓴다
    const om = seg('configManager.advancedOption');
    const optMgr = om ? /<val type="OptionManager">([^<]{1,80})<\/val>/.exec(om)?.[1] ?? null : null;
    out[obj[1]] = { readable: !!svcSeg, lockdown: lockVal, ntpServers, services, optMgr };
  }
  return out;
}

// ESXi 고급 설정(0.22.0, conf.hostConfig·hostAdvanced 가 false 가 아니면) — 보안 구성 가이드 항목 중 고급 설정으로만 보이는 것:
//   원격 syslog(Syslog.global.logHost) · MOB(Config.HostAgent.plugins.solo.enableMob) · 로그인 실패 계정 잠금(Security.AccountLockFailures) ·
//   ESXi Shell 유휴 종료(UserVars.ESXiShellInteractiveTimeOut)·서비스 자동 꺼짐(UserVars.ESXiShellTimeOut).
//   호스트의 OptionManager.QueryOptions(이름 하나씩, 읽기 — 호스트 System.Read 권한). 호스트마다 호출이라 한 수집에 ADV_PER_CYCLE 대까지만,
//   30분 넘은 것부터 돌려 읽는다(호스트 수백 대여도 한 번에 몰리지 않게). 없는 이름(InvalidName — 옛 ESXi)은 그 값만 모름,
//   권한 없음(NoPermission)은 그 vCenter 를 6시간 쉰다(같은 거절을 호스트마다 되풀이하지 않게).
export const ADV_KEYS = Object.freeze({ 'Syslog.global.logHost': 'syslogHost', 'Config.HostAgent.plugins.solo.enableMob': 'mobEnabled', 'Security.AccountLockFailures': 'lockFailures',
  'UserVars.ESXiShellInteractiveTimeOut': 'shellIdleTimeout', 'UserVars.ESXiShellTimeOut': 'shellTimeout' });
export const ADV_PER_CYCLE = 16;
const ADV_DENIED_MS = 6 * 3600000;
const advCache = new Map(); // vCenter url → { byRef: Map(ref → { at, adv }), deniedUntil }
export const _resetAdvCache = () => advCache.clear();

/** QueryOptions 응답 → 값(문자열·불·수) | null(값 없음·모양 다름). 빈 문자열은 '' 그대로(= 설정 안 함). 선형 정규식만. */
export function parseOptionValue(xml) {
  const rv = /<returnval>([\s\S]{0,4000}?)<\/returnval>/.exec(xml)?.[1];
  if (!rv) return null;
  const empty = /<value xsi:type="xsd:string"\s*\/>/.test(rv);
  if (empty) return '';
  const m = /<value xsi:type="xsd:([a-zA-Z]{1,16})">([^<]{0,1024})<\/value>/.exec(rv);
  if (!m) return null;
  const [, type, raw] = m;
  if (type === 'string') return unesc(raw).trim().slice(0, 512);
  if (type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : null;
  if (/^(?:int|long|short|byte)$/.test(type)) { const n = Number(raw); return Number.isInteger(n) ? n : null; }
  return null;
}

/** 호스트 한 대의 고급 설정 — 이름마다 한 번(순서대로). 권한 없음은 throw(fault 'NoPermission'). */
async function queryAdvanced(c, optMgr) {
  const out = {};
  for (const [name, key] of Object.entries(ADV_KEYS)) {
    try {
      out[key] = parseOptionValue(await c.call(`<QueryOptions xmlns="urn:vim25"><_this type="OptionManager">${esc(optMgr)}</_this><name>${esc(name)}</name></QueryOptions>`));
    } catch (e) {
      if (c.aborted || e.fault === 'NoPermission' || !e.fault) throw e;
      out[key] = null; // InvalidName 등 — 이 이름만 모름
    }
  }
  return out;
}

/** 이번 수집에 읽을 호스트 — OptionManager 를 아는 연결된 호스트 중 처음이거나 30분 넘은 것, 오래된 것부터 n 대(순수). */
export function advDue(live, byRef, cfgByRef, at, n = ADV_PER_CYCLE) {
  return live.filter((h) => cfgByRef[h.ref]?.optMgr && (!byRef.has(h.ref) || at - byRef.get(h.ref).at > HOSTCFG_REFRESH_MS))
    .sort((a, b) => (byRef.get(a.ref)?.at ?? 0) - (byRef.get(b.ref)?.at ?? 0)).slice(0, n);
}

/** 읽은 구성(+ 고급 설정) → 보고 inventory 에 얹을 값(순수 함수). 못 읽은 항목은 넣지 않는다(중앙이 이전 값을 그대로 둔다). */
export function hostConfigInventory(c, adv = null) {
  const o = {};
  if (adv) for (const k of Object.values(ADV_KEYS)) if (adv[k] !== null && adv[k] !== undefined) o[k] = adv[k];
  if (!c) return o;
  for (const k of ['ssh', 'shell', 'ntpd']) {
    const sv = c.services?.[k];
    if (sv?.running === true || sv?.running === false) o[`${k}Running`] = sv.running;
    if (k !== 'ntpd' && sv?.policy) o[`${k}Policy`] = sv.policy;
  }
  if (Array.isArray(c.ntpServers)) o.ntpServers = c.ntpServers;
  if (c.lockdown) o.lockdown = c.lockdown;
  return o;
}

// 물리 NIC 링크·업링크(0.16.0, conf.hostNet !== false) — HostSystem config.network.pnic(링크 속도: linkSpeed 가 없으면 링크 끊김 —
//   vSphere API PhysicalNic 문서) · vswitch(표준 스위치) · proxySwitch(분산 스위치의 호스트 쪽)의 업링크 목록.
//   10분에 한 번(연결된 호스트가 바뀌면 바로) 읽는다 — 호스트마다 수 KB. 실시간 끊김은 vCenter 경보('Network uplink redundancy lost')가 먼저 알린다.
//   PhysicalNic 안의 spec.linkSpeed(설정 속도)·validLinkSpecification(가능한 속도)에도 speedMb 가 있어 그 덩어리를 먼저 걷어 내고 읽는다.
//   0.18.0: config.network.portgroup(표준 포트그룹 — spec 의 이름·VLAN·스위치 이름)도 함께 — 중앙이 같은 클러스터 호스트끼리 포트그룹·VLAN·분산 스위치 연결을 비교한다.
const HOSTNET_PATHS = ['config.network.pnic', 'config.network.vswitch', 'config.network.proxySwitch', 'config.network.portgroup'];
const HOSTNET_REFRESH_MS = 10 * 60000;
const hostNetCache = new Map(); // vCenter url → { at, refs, byRef }
export const _resetHostNetCache = () => hostNetCache.clear();
export const MAX_HOST_NICS = 32;
export const MAX_HOST_SWITCHES = 16;
export const MAX_HOST_PORTGROUPS = 256;
const MAX_UPLINKS = 16;
const PNIC_KEY = 'key-vim.host.PhysicalNic-';

/** <tag> 또는 <tag xsi:type="..."> 의 시작 위치(선형). 없으면 -1. */
function openAt(s, tag, from) {
  let a = s.indexOf(`<${tag}`, from);
  while (a >= 0) {
    const ch = s[a + tag.length + 1];
    if (ch === '>' || ch === ' ') return a;
    a = s.indexOf(`<${tag}`, a + 1);
  }
  return -1;
}
/** 배열 원소마다 fn(원소 본문) — 최대 max 개. */
function eachElement(seg, tag, max, fn) {
  let i = 0;
  for (let n = 0; n < max; n += 1) {
    const a = openAt(seg, tag, i);
    if (a < 0) return;
    const b = seg.indexOf(`</${tag}>`, a);
    fn(seg.slice(a, b < 0 ? seg.length : b));
    if (b < 0) return;
    i = b + tag.length + 3;
  }
}
/** tag 덩어리를 걷어 낸 문자열(중첩 없음 가정 — PhysicalNic 의 spec·validLinkSpecification). */
function dropBlocks(s, tag) {
  let out = '';
  let i = 0;
  for (;;) {
    const a = openAt(s, tag, i);
    if (a < 0) return out + s.slice(i);
    out += s.slice(i, a);
    const b = s.indexOf(`</${tag}>`, a);
    if (b < 0) return out;
    i = b + tag.length + 3;
  }
}
const first = (s, tag, n = 128) => { const m = new RegExp(`<${tag}(?: [^>]{0,80})?>([^<]{1,${n}})</${tag}>`).exec(s); return m ? unesc(m[1]).trim() : null; };
const allOf = (s, tag, max) => { const out = []; const re = new RegExp(`<${tag}(?: [^>]{0,80})?>([^<]{1,128})</${tag}>`, 'g'); let m; while ((m = re.exec(s)) && out.length < max) out.push(unesc(m[1]).trim()); return out; };

/** 호스트 네트워크 응답 → { 호스트 ref: { nics:[{ device, up, speedMb, duplex, driver }], switches:[{ name, kind: vss|vds, uplinks:[device] }],
 *  portgroups?:[{ name, vlan, vswitch }] } } — pnic 을 못 읽은 호스트는 빠진다. portgroup 속성이 없으면(옛 vCenter 응답) portgroups 를 싣지 않는다(중앙은 '모름'). */
export function parseHostNet(xml) {
  const out = {};
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="HostSystem">([^<]*)<\/obj>/.exec(body);
    if (!obj) continue;
    const seg = (name) => {
      const i = body.indexOf(`<name>${name}</name>`);
      if (i < 0) return null;
      const e = body.indexOf('</propSet>', i);
      return body.slice(i + name.length + 13, e < 0 ? body.length : e);
    };
    const pnicSeg = seg('config.network.pnic');
    if (pnicSeg === null) continue;
    const nics = [];
    const byKey = new Map();
    eachElement(pnicSeg, 'PhysicalNic', MAX_HOST_NICS, (one) => {
      const top = dropBlocks(dropBlocks(one, 'spec'), 'validLinkSpecification');
      const device = first(top, 'device', 32);
      if (!device) return;
      const ls = openAt(top, 'linkSpeed', 0);
      let speedMb = null; let duplex = null;
      if (ls >= 0) {
        const lsEnd = top.indexOf('</linkSpeed>', ls);
        const link = top.slice(ls, lsEnd < 0 ? top.length : lsEnd);
        const sp = Number(first(link, 'speedMb', 12));
        speedMb = Number.isInteger(sp) && sp > 0 ? sp : null;
        const dx = first(link, 'duplex', 8);
        duplex = dx === 'true' ? true : dx === 'false' ? false : null;
      }
      const key = first(top, 'key');
      const nic = { device, up: ls >= 0, speedMb, duplex, driver: first(top, 'driver', 64) };
      nics.push(nic);
      if (key) byKey.set(key, device);
    });
    const devOf = (k) => byKey.get(k) ?? (k.startsWith(PNIC_KEY) ? k.slice(PNIC_KEY.length) : null);
    const switches = [];
    const vss = seg('config.network.vswitch');
    if (vss) eachElement(vss, 'HostVirtualSwitch', MAX_HOST_SWITCHES, (one) => {
      const name = first(one, 'name');
      if (name && switches.length < MAX_HOST_SWITCHES) switches.push({ name, kind: 'vss', uplinks: allOf(one, 'pnic', MAX_UPLINKS).map(devOf).filter(Boolean) });
    });
    const vds = seg('config.network.proxySwitch');
    if (vds) eachElement(vds, 'HostProxySwitch', MAX_HOST_SWITCHES, (one) => {
      const name = first(one, 'dvsName') || first(one, 'dvsUuid');
      if (name && switches.length < MAX_HOST_SWITCHES) switches.push({ name, kind: 'vds', uplinks: allOf(one, 'pnic', MAX_UPLINKS).map(devOf).filter(Boolean) });
    });
    // 표준 포트그룹(HostPortGroup.spec — name·vlanId·vswitchName 순, 그 뒤 policy). computedPolicy·port 에는 spec 이 없다.
    const pgSeg = seg('config.network.portgroup');
    let portgroups = null;
    if (pgSeg !== null) {
      portgroups = [];
      eachElement(pgSeg, 'HostPortGroup', MAX_HOST_PORTGROUPS, (one) => {
        const a = openAt(one, 'spec', 0);
        if (a < 0) return;
        const b = one.indexOf('</spec>', a);
        const spec = one.slice(a, b < 0 ? one.length : b);
        const name = first(spec, 'name', 80);
        if (!name) return;
        const v = Number(first(spec, 'vlanId', 8));
        portgroups.push({ name, vlan: Number.isInteger(v) && v >= 0 && v <= 4095 ? v : null, vswitch: first(spec, 'vswitchName', 80) });
      });
    }
    out[obj[1]] = { nics, switches, ...(portgroups ? { portgroups } : {}) };
  }
  return out;
}

// 분산 포트그룹(0.23.0, conf.dvPortgroups !== false, ESXi 직접 연결(HostAgent)이 아닐 때) — DistributedVirtualPortgroup 의 이름·분산 스위치·
//   기본 포트 설정(VLAN·보안 정책). VLAN(defaultPortConfig.vlan)은 하위 형 VMwareDVSPortSetting 의 속성이라 경로로 바로 집으면 InvalidProperty 가
//   날 수 있어 config.defaultPortConfig 를 통째로 읽는다. VLAN 형: VlanIdSpec(vlanId — 0 은 태그 없음) · TrunkVlanSpec(범위 NumericRange 들) ·
//   PvlanSpec(pvlanId). 보안 정책(무차별 모드·MAC 주소 변경·위조 전송)은 macManagementPolicy(6.7+, 값이 바로 boolean) 먼저,
//   없으면 securityPolicy(BoolPolicy — 6.7 부터 사용 중단 표시). 업링크 포트그룹(tag SYSTEM/DVS.UPLINKPG)은 VM 이 붙지 않아 뺀다.
//   설정은 자주 바뀌지 않아 30분에 한 번 읽는다. 표준 포트그룹 VLAN 은 호스트 NIC 수집(0.18.0)이 읽는다.
const DVPG_PATHS = ['name', 'config.distributedVirtualSwitch', 'config.defaultPortConfig', 'tag'];
const DVPG_REFRESH_MS = 30 * 60000;
const dvpgCache = new Map(); // vCenter url → { at } — 읽은 시각만(목록은 읽은 회차에 바로 보낸다)
export const _resetDvpgCache = () => dvpgCache.clear();
export const MAX_DVPG = 2000;
const MAX_TRUNK_RANGES = 16;
const vlanNum = (v) => { if (v === null || v === '') return null; const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 4095 ? n : null; };
const blockOf = (s, name) => { const a = openAt(s, name, 0); if (a < 0) return null; const b = s.indexOf(`</${name}>`, a); return s.slice(a, b < 0 ? s.length : b); };

/** defaultPortConfig 원문 → { type: 'vlan', id } | { type: 'trunk', ranges: [[시작, 끝]] } | { type: 'pvlan', id } | null(모름) */
export function parseDvVlan(cfg) {
  const v = blockOf(cfg, 'vlan');
  if (!v) return null;
  const type = /^<vlan [^>]{0,200}?type="([A-Za-z0-9:]{1,96})"/.exec(v)?.[1] || '';
  if (type.endsWith('TrunkVlanSpec')) {
    const ranges = [];
    eachElement(v, 'vlanId', MAX_TRUNK_RANGES, (r) => {
      const s = vlanNum(first(r, 'start', 8)); const e = vlanNum(first(r, 'end', 8));
      if (s !== null && e !== null && s <= e) ranges.push([s, e]);
    });
    return ranges.length ? { type: 'trunk', ranges } : null;
  }
  if (type.endsWith('PvlanSpec')) { const id = vlanNum(first(v, 'pvlanId', 8)); return id === null ? null : { type: 'pvlan', id }; }
  if (type.endsWith('VlanIdSpec')) { const id = vlanNum(first(v, 'vlanId', 8)); return id === null ? null : { type: 'vlan', id }; }
  return null;
}

/** defaultPortConfig 원문 → { promiscuous, macChanges, forged }(허용 true · 거부 false · 모름 null) | null */
export function parseDvSecurity(cfg) {
  const read = (blk, k) => {
    const s = blockOf(blk, k);
    if (s === null) return null;
    const val = s.includes('<value') ? first(s, 'value', 8) : (/>([a-z]{4,5})$/.exec(s)?.[1] ?? null);
    return val === 'true' ? true : val === 'false' ? false : null;
  };
  const pick = (blk) => (blk ? { promiscuous: read(blk, 'allowPromiscuous'), macChanges: read(blk, 'macChanges'), forged: read(blk, 'forgedTransmits') } : null);
  const isKnown = (x) => x && Object.values(x).some((v) => v !== null);
  const mm = pick(blockOf(cfg, 'macManagementPolicy'));
  if (isKnown(mm)) return mm;
  const sp = pick(blockOf(cfg, 'securityPolicy'));
  return isKnown(sp) ? sp : null;
}

/** 분산 포트그룹·분산 스위치 응답(한 쪽) → { pgs:[{ name, dvsRef, vlan, sec, uplink }], switches:{ ref: 이름 } } */
export function parseDvPortgroups(xml) {
  const pgs = [];
  const switches = {};
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="([A-Za-z]{1,64})">([^<]{1,80})<\/obj>/.exec(body);
    if (!obj) continue;
    const seg = (name) => {
      const i = body.indexOf(`<propSet><name>${name}</name>`);
      if (i < 0) return null;
      const e = body.indexOf('</propSet>', i);
      return body.slice(i + name.length + 22, e < 0 ? body.length : e);
    };
    const nameSeg = seg('name');
    const name = nameSeg === null ? null : first(nameSeg, 'val');
    if (obj[1] !== 'DistributedVirtualPortgroup') {
      if (/DistributedVirtualSwitch$/.test(obj[1]) && name) switches[obj[2]] = name.slice(0, 128);
      continue;
    }
    if (!name) continue;
    const dvsSeg = seg('config.distributedVirtualSwitch');
    const cfg = seg('config.defaultPortConfig');
    const tagSeg = seg('tag');
    pgs.push({
      name: name.slice(0, 128), dvsRef: dvsSeg === null ? null : first(dvsSeg, 'val', 80),
      vlan: cfg ? parseDvVlan(cfg) : null, sec: cfg ? parseDvSecurity(cfg) : null,
      uplink: !!tagSeg && tagSeg.includes('SYSTEM/DVS.UPLINKPG'),
    });
  }
  return { pgs, switches };
}

/** 보고용 목록 — 업링크 포트그룹 빼고 이름순, 스위치 참조는 이름으로. */
export function dvPortgroupsOf(pgs, switches) {
  return pgs.filter((p) => !p.uplink)
    .map((p) => ({ name: p.name, dvs: (p.dvsRef && switches[p.dvsRef]) || null, vlan: p.vlan, sec: p.sec }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MAX_DVPG);
}

// 스토리지 경로(멀티패스, 0.20.0, conf.hostStorage !== false) — HostSystem config.storageDevice.multipathInfo 의 LUN 마다 경로 상태
//   (HostMultipathInfoPath.state: active·standby·disabled·dead·unknown — 4.0 전 pathState 는 대신 씀).
//   10분에 한 번(연결된 호스트가 바뀌면 바로) 읽는다. LUN 이 많으면 호스트마다 수백 KB 가 될 수 있어 LUN 은 MAX_HOST_LUNS 개까지만 센다.
//   경로의 transport xsi:type 으로 공유 스토리지(FC·FCoE·iSCSI)와 로컬(SAS·블록·병렬 SCSI)을 가른다 — '경로 하나뿐' 은 공유 LUN 만 센다.
//   중앙에는 요약(LUN 수·공유 LUN 수·공유인데 경로 하나뿐인 수)과 끊김·꺼둠 경로가 있는 LUN 만(최대 MAX_PATH_PROBLEMS) 보낸다.
const HOSTSTOR_PATHS = ['config.storageDevice.multipathInfo'];
const HOSTSTOR_REFRESH_MS = 10 * 60000;
const hostStorCache = new Map(); // vCenter url → { at, refs, byRef }
export const _resetHostStorCache = () => hostStorCache.clear();
export const MAX_HOST_LUNS = 1024;
export const MAX_PATH_PROBLEMS = 32;
const MAX_LUN_PATHS = 32;
const TRANSPORT = { HostFibreChannelTargetTransport: 'fc', HostFibreChannelOverEthernetTargetTransport: 'fcoe', HostInternetScsiTargetTransport: 'iscsi',
  HostSerialAttachedTargetTransport: 'sas', HostBlockAdapterTargetTransport: 'block', HostParallelScsiTargetTransport: 'pscsi' };
const SHARED = new Set(['fc', 'fcoe', 'iscsi']);
const PATH_STATES = new Set(['active', 'standby', 'disabled', 'dead', 'unknown']);
const LUN_START = '<lun><key>';
const LUN_START_T = '<lun xsi:type="HostMultipathInfoLogicalUnit"><key>';

/** 다음 LUN 시작 위치(두 모양 중 앞의 것). 없으면 -1. */
function nextLun(seg, from) {
  const a = seg.indexOf(LUN_START, from);
  const b = seg.indexOf(LUN_START_T, from);
  return a < 0 ? b : b < 0 ? a : Math.min(a, b);
}

/** 경로 이름 'vmhba2:C0:T1:L5' → HBA 'vmhba2' · LUN 번호 5 (모양이 다르면 null) */
export function pathParts(name) {
  const m = /^(vmhba\d{1,4}):C\d{1,4}:T\d{1,5}:L(\d{1,5})$/.exec(name || '');
  return m ? { hba: m[1], lunNo: Number(m[2]) } : { hba: null, lunNo: null };
}

/**
 * 호스트 스토리지 경로 응답 → { 호스트 ref: { luns, shared, single, downLuns, degradedLuns,
 *   problems:[{ id, lunNo, transport, total, active, standby, dead, disabled, unknown, downPaths:[이름] }] } }.
 * downLuns = 쓸 수 있는 경로(active·standby)가 없고 끊긴 경로(dead·unknown)가 있는 LUN 수 · degradedLuns = 끊긴 경로가 있지만 남은 경로도 있는 LUN 수
 * (problems 는 상한까지만이라 수는 따로 센다).
 * multipathInfo 를 못 읽은 호스트는 빠진다. LUN 안에도 <lun>(ScsiLun 키) 자식이 있어 LUN 은 '<lun><key>' 로 시작하는 곳끼리 자른다(선형).
 */
export function parseHostPaths(xml) {
  const out = {};
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="HostSystem">([^<]*)<\/obj>/.exec(body);
    if (!obj) continue;
    const i = body.indexOf('<name>config.storageDevice.multipathInfo</name>');
    if (i < 0) continue;
    const e = body.indexOf('</propSet>', i);
    const seg = body.slice(i, e < 0 ? body.length : e);
    let luns = 0; let shared = 0; let single = 0; let downLuns = 0; let degradedLuns = 0;
    const problems = [];
    let a = nextLun(seg, 0);
    while (a >= 0 && luns < MAX_HOST_LUNS) {
      const b = nextLun(seg, a + 1);
      const one = seg.slice(a, b < 0 ? seg.length : b);
      a = b;
      const p0 = openAt(one, 'path', 0);
      const id = (first(p0 < 0 ? one : one.slice(0, p0), 'id', 128) || '').slice(0, 80) || null;
      const cnt = { total: 0, active: 0, standby: 0, dead: 0, disabled: 0, unknown: 0 };
      const down = [];
      let transport = null; let lunNo = null;
      eachElement(one, 'path', MAX_LUN_PATHS, (p) => {
        const name = first(p, 'name', 64);
        let st = first(p, 'state', 16) ?? first(p, 'pathState', 16);
        if (!PATH_STATES.has(st)) st = 'unknown';
        cnt.total += 1;
        cnt[st] += 1;
        const t = /<transport xsi:type="([A-Za-z]{1,64})"/.exec(p);
        if (!transport && t) transport = TRANSPORT[t[1]] || 'other';
        if (lunNo === null) lunNo = pathParts(name).lunNo;
        if ((st === 'dead' || st === 'unknown' || st === 'disabled') && name && down.length < 4) down.push(name);
      });
      if (!cnt.total) continue;
      luns += 1;
      const isShared = SHARED.has(transport);
      if (isShared) shared += 1;
      if (isShared && cnt.total === 1) single += 1;
      const lost = cnt.dead + cnt.unknown;
      if (lost && cnt.active + cnt.standby === 0) downLuns += 1;
      else if (lost) degradedLuns += 1;
      if ((lost || cnt.disabled) && problems.length < MAX_PATH_PROBLEMS * 4) problems.push({ id, lunNo, transport, ...cnt, downPaths: down });
    }
    // 모든 경로가 끊긴 LUN 먼저, 그다음 끊긴 경로가 있는 LUN(많은 것 먼저), 꺼 둔 경로만 있는 LUN 은 맨 뒤
    const rank = (x) => (x.dead + x.unknown ? (x.active + x.standby ? 1 : 0) : 2);
    problems.sort((x, y) => rank(x) - rank(y) || (y.dead + y.unknown) - (x.dead + x.unknown));
    out[obj[1]] = { luns, shared, single, downLuns, degradedLuns, problems: problems.slice(0, MAX_PATH_PROBLEMS) };
  }
  return out;
}

// 하드웨어 센서(0.21.0, conf.hostSensors !== false) — HostSystem runtime.healthSystemRuntime 의 IPMI 숫자 센서(systemHealthInfo.numericSensorInfo)와
//   하드웨어 상태(hardwareStatusInfo — 메모리·CPU·저장 장치 요소). vSphere 클라이언트 '하드웨어 상태' 탭과 같은 값이다.
//   BMC(Redfish) 계정이 없는 호스트도 vCenter 를 거쳐 하드웨어 이상을 본다. 10분에 한 번(연결된 호스트가 바뀌면 바로).
//   센서는 호스트마다 수백 개라 상태별 수와 노랑·빨강인 것만(최대 MAX_SENSOR_PROBLEMS) 보낸다. 상태 키는 센서 green·yellow·red·unknown,
//   하드웨어 요소는 Green·Yellow·Red·Unknown(대소문자 무시). healthState 가 없는 센서(임계값 없는 센서)는 '모름' 으로 센다.
const HOSTHW_PATHS = ['runtime.healthSystemRuntime.systemHealthInfo.numericSensorInfo', 'runtime.healthSystemRuntime.hardwareStatusInfo'];
const HOSTHW_REFRESH_MS = 10 * 60000;
const hostHwCache = new Map(); // vCenter url → { at, refs, byRef }
export const _resetHostHwCache = () => hostHwCache.clear();
export const MAX_SENSOR_PROBLEMS = 24;
const MAX_SENSORS = 2048;
const MAX_PART_PROBLEMS = 16;
const HW_STATES = new Set(['green', 'yellow', 'red', 'unknown']);
const SENSOR_TYPES = new Set(['fan', 'power', 'temperature', 'voltage', 'other', 'processor', 'memory', 'storage', 'systemBoard', 'battery', 'bios', 'cable', 'watchdog']);
const PART_TAGS = [['memoryStatusInfo', 'memory'], ['cpuStatusInfo', 'cpu'], ['storageStatusInfo', 'storage']];

/** 상태 덩어리(<healthState>·<status>) 안의 key → green|yellow|red|unknown */
function stateIn(el, tag) {
  const a = openAt(el, tag, 0);
  if (a < 0) return 'unknown';
  const b = el.indexOf(`</${tag}>`, a);
  const k = (first(el.slice(a, b < 0 ? el.length : b), 'key', 16) || '').toLowerCase();
  return HW_STATES.has(k) ? k : 'unknown';
}

/**
 * 호스트 하드웨어 상태 응답 → { 호스트 ref: { total, green, yellow, red, unknown,
 *   problems:[{ name, type, state, reading, unit }], parts:[{ part: memory|cpu|storage, name, state }] } }.
 * 두 속성 모두 없는 호스트는 빠진다. reading = currentReading × 10^unitModifier(소수 둘째 자리까지).
 */
export function parseHostSensors(xml) {
  const out = {};
  const objRe = /<objects>([\s\S]*?)<\/objects>/g;
  let m;
  while ((m = objRe.exec(xml))) {
    const body = m[1];
    const obj = /<obj type="HostSystem">([^<]*)<\/obj>/.exec(body);
    if (!obj) continue;
    const seg = (name) => {
      const i = body.indexOf(`<name>${name}</name>`);
      if (i < 0) return null;
      const e = body.indexOf('</propSet>', i);
      return body.slice(i, e < 0 ? body.length : e);
    };
    const sens = seg(HOSTHW_PATHS[0]);
    const hw = seg(HOSTHW_PATHS[1]);
    if (sens === null && hw === null) continue;
    const r = { total: 0, green: 0, yellow: 0, red: 0, unknown: 0, problems: [], parts: [] };
    if (sens) {
      eachElement(sens, 'HostNumericSensorInfo', MAX_SENSORS, (el) => {
        const state = stateIn(el, 'healthState');
        r.total += 1;
        r[state] += 1;
        if ((state === 'yellow' || state === 'red') && r.problems.length < MAX_SENSOR_PROBLEMS * 4) {
          const raw = Number(first(el, 'currentReading', 24));
          const mod = Number(first(el, 'unitModifier', 8) || 0);
          const reading = Number.isFinite(raw) && Number.isInteger(mod) && Math.abs(mod) <= 9 ? Math.round(raw * 10 ** mod * 100) / 100 : null;
          const type = first(el, 'sensorType', 24);
          const unit = first(el, 'baseUnits', 24);
          r.problems.push({ name: first(el, 'name', 160), type: SENSOR_TYPES.has(type) ? type : 'other', state, reading, unit: unit && unit !== 'unspecified' ? unit : null });
        }
      });
    }
    if (hw) {
      for (const [tag, part] of PART_TAGS) {
        eachElement(hw, tag, 256, (el) => {
          const state = stateIn(el, 'status');
          if ((state === 'yellow' || state === 'red') && r.parts.length < MAX_PART_PROBLEMS) r.parts.push({ part, name: first(el, 'name', 160), state });
        });
      }
    }
    // 빨강 먼저
    r.problems.sort((a, b) => (a.state === b.state ? 0 : a.state === 'red' ? -1 : 1));
    r.problems = r.problems.slice(0, MAX_SENSOR_PROBLEMS);
    r.parts.sort((a, b) => (a.state === b.state ? 0 : a.state === 'red' ? -1 : 1));
    out[obj[1]] = r;
  }
  return out;
}

// VM 목록(conf.vms !== false) — 이름·전원·호스트·크기·게스트·Tools·디스크·경보 상태·스냅숏(만든 시각) ·
// 그 순간 사용률(0.10.0+, 켜진 VM 만): CPU = quickStats.overallCpuUsage(MHz) ÷ (vCPU × 호스트 코어 MHz), 메모리 = quickStats.guestMemoryUsage(활성 메모리 MB) ÷ 설정 메모리.
// 활성 메모리는 vCenter 가 표본으로 추정한 값이라 게스트 OS 가 실제로 쓰는 양보다 낮게 나올 수 있다(중앙 화면에 그렇게 적는다).
const VM_PATHS = ['name', 'runtime.powerState', 'runtime.host', 'summary.config.template', 'summary.config.numCpu', 'summary.config.memorySizeMB',
  'summary.config.guestFullName', 'summary.config.instanceUuid', 'summary.guest.ipAddress', 'summary.guest.toolsRunningStatus', 'summary.guest.toolsVersionStatus2',
  'summary.storage.committed', 'summary.overallStatus', 'snapshot', 'datastore', 'summary.quickStats.overallCpuUsage', 'summary.quickStats.guestMemoryUsage', 'network',
  // 0.19.0+: 메모리 회수(벌룬·호스트 스왑 MB, 켜진 VM) · 디스크 통합 필요 · 관리 연결 상태(connected·disconnected·orphaned·inaccessible·invalid)
  'summary.quickStats.balloonedMemory', 'summary.quickStats.swappedMemory', 'runtime.consolidationNeeded', 'runtime.connectionState',
  // 0.24.0+: 자원 제한(limit) — 메모리 MB·CPU MHz, -1 = 제한 없음. 설정 메모리보다 낮은 메모리 제한은 그 위를 벌룬·스왑으로 회수한다(VMware 성능 모범 사례: 제한은 피함).
  'resourceConfig.memoryAllocation.limit', 'resourceConfig.cpuAllocation.limit'];
const specsFor = ({ vms = true } = {}) => [
  { type: 'HostSystem', paths: HOST_PATHS },
  { type: 'VirtualMachine', paths: vms ? VM_PATHS : ['runtime.powerState', 'summary.config.template'] },
  { type: 'Datastore', paths: ['name', 'summary.type', 'summary.capacity', 'summary.freeSpace', 'summary.uncommitted', 'summary.accessible', 'summary.maintenanceMode'] },
  // 네트워크(표준 포트그룹 Network · 분산 포트그룹 DistributedVirtualPortgroup · NSX OpaqueNetwork — 모두 Network 의 하위 형) 이름 — VM 네트워크 참조를 이름으로(0.17.0)
  ...(vms ? [{ type: 'Network', paths: ['name'] }] : []),
];
export const MAX_DATASTORES = 2000;
const GIB = 1073741824;
const gb = (v) => (v === null ? null : Math.round((v / GIB) * 10) / 10);

/** 데이터스토어 개체 → 보고용 한 줄(순수 함수). 용량을 모르면 사용률도 null. */
export function datastoreOf(o) {
  const p = o.props;
  const cap = num(p['summary.capacity']); const free = num(p['summary.freeSpace']);
  return {
    key: o.ref, name: s128(p.name) || o.ref, type: s128(p['summary.type']),
    capacityGb: gb(cap), freeGb: gb(free), uncommittedGb: gb(num(p['summary.uncommitted'])),
    accessible: p['summary.accessible'] === 'false' ? false : p['summary.accessible'] === 'true' ? true : null,
    maintenance: s128(p['summary.maintenanceMode']),
  };
}
const POWER = { poweredOn: 'on', poweredOff: 'off', suspended: 'suspended' };
const s128 = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 128) : null);

// 클러스터(N+1 여유 판단용) — 이름·HA·DRS 설정과 소속 호스트의 용량·사용량. 설정은 자주 바뀌지 않아 따로(30분마다) 읽는다.
// 'configuration' 은 API 2.5 부터 사용 중단 표시가 붙었지만 vSphere 8 API 에도 남아 있다. 읽지 못해도 기본 수집은 그대로 보고한다(clusterError).
export const CLUSTER_PATHS = ['name', 'configuration.dasConfig.enabled', 'configuration.dasConfig.admissionControlEnabled', 'configuration.drsConfig.enabled', 'configuration.drsConfig.defaultVmBehavior'];
export const MAX_CLUSTERS = 500;
const MAX_CLUSTER_HOSTS = 128; // vSphere 8 클러스터 최대 호스트 수(96)보다 넉넉히
const bool = (v) => (v === 'true' ? true : v === 'false' ? false : null);

/** 클러스터 개체 + 호스트 요약 → 보고용 목록(순수 함수). 호스트가 하나도 없는 클러스터도 싣는다(빈 클러스터). */
export function clustersOf(clusterObjs, hosts) {
  const byParent = new Map();
  for (const h of hosts) {
    if (!h.parent) continue;
    if (!byParent.has(h.parent)) byParent.set(h.parent, []);
    byParent.get(h.parent).push(h);
  }
  const r0 = (v) => (v === null ? null : Math.round(v));
  return clusterObjs.filter((o) => o.type === 'ClusterComputeResource').slice(0, MAX_CLUSTERS).map((o) => {
    const p = o.props;
    return {
      key: o.ref, name: s128(p.name) || o.ref,
      ha: bool(p['configuration.dasConfig.enabled']), admission: bool(p['configuration.dasConfig.admissionControlEnabled']),
      drs: bool(p['configuration.drsConfig.enabled']), drsMode: s128(p['configuration.drsConfig.defaultVmBehavior']),
      hosts: (byParent.get(o.ref) || []).slice(0, MAX_CLUSTER_HOSTS).map((h) => ({
        name: h.name, connection: h.connection, maintenance: h.maintenance, cores: h.cores,
        cpuTotal: r0(h.cpuTotal), cpuUsed: r0(h.cpuUsed), memTotalMb: r0(h.memTotalMb), memUsedMb: r0(h.memUsed),
      })),
    };
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// vCenter 경보(triggeredAlarmState) — vCenter 가 직접 띄운 경보. 데이터센터·클러스터·호스트·데이터스토어의 경보 상태를 읽고(하위 개체 경보가
// 위로 올라와 겹칠 수 있어 AlarmState.key 로 한 번만 센다), 경보 이름은 Alarm.info.name 으로 바꾼다(1시간 캐시). 못 읽어도 기본 수집은 그대로(alarmError).
export const ALARM_TYPES = ['Datacenter', 'ClusterComputeResource', 'HostSystem', 'Datastore'];
export const MAX_ALARMS = 1000;
const ALARM_STATUS = new Set(['red', 'yellow']);

/** RetrievePropertiesEx 응답 → [{ key, entityType, entityRef, alarmRef, status, time, acknowledged }] — key 중복은 한 번만. 선형 정규식만. */
export function parseAlarmStates(xml) {
  const out = [];
  const seen = new Set();
  const re = /<AlarmState[^>]*>([\s\S]*?)<\/AlarmState>/g;
  let m;
  while ((m = re.exec(xml)) && out.length < MAX_ALARMS) {
    const b = m[1];
    const key = /<key>([^<]{1,128})<\/key>/.exec(b)?.[1];
    const ent = /<entity type="([A-Za-z]{1,40})">([^<]{1,80})<\/entity>/.exec(b);
    const alarm = /<alarm type="Alarm">([^<]{1,80})<\/alarm>/.exec(b)?.[1];
    const status = /<overallStatus>([a-z]{1,10})<\/overallStatus>/.exec(b)?.[1];
    if (!key || !ent || !alarm || !ALARM_STATUS.has(status) || seen.has(key)) continue;
    seen.add(key);
    out.push({ key: unesc(key), entityType: ent[1], entityRef: ent[2], alarmRef: alarm, status, time: /<time>([^<]{1,40})<\/time>/.exec(b)?.[1] || null, acknowledged: /<acknowledged>true<\/acknowledged>/.test(b) });
  }
  return out;
}

/** Alarm 이름 응답 → { alarmRef: 이름 } */
export function parseAlarmNames(xml) {
  const out = {};
  for (const o of parseObjects(xml)) if (o.type === 'Alarm' && o.props['info.name']) out[o.ref] = s128(o.props['info.name']);
  return out;
}

/** 경보 상태 + 이름표 → 보고용 목록(순수 함수). 빨강 먼저, 오래된 것 먼저. */
export function alarmsOf(states, alarmNames, refNames) {
  return states.map((s) => ({
    key: s.key, entityType: s.entityType, entity: refNames.get(s.entityRef) || s.entityRef, alarm: alarmNames[s.alarmRef] || s.alarmRef,
    status: s.status, time: s.time, acknowledged: s.acknowledged,
  })).sort((a, b) => (a.status === b.status ? String(a.time).localeCompare(String(b.time)) : a.status === 'red' ? -1 : 1));
}

/** VM 개체 → 보고용 한 줄(순수 함수). hostName 은 runtime.host 를 호스트 이름으로 바꾼 값, coreMhz 는 그 호스트의 코어 하나 MHz(모르면 null). */
export function vmOf(o, hostName, coreMhz = null, netName = null) {
  const p = o.props;
  const on = p['runtime.powerState'] === 'poweredOn';
  const nCpu = num(p['summary.config.numCpu']);
  const memMb = num(p['summary.config.memorySizeMB']);
  const cpuMhz = on ? num(p['summary.quickStats.overallCpuUsage']) : null;
  const memAct = on ? num(p['summary.quickStats.guestMemoryUsage']) : null;
  const cpuPct = cpuMhz !== null && nCpu > 0 && coreMhz > 0 ? Math.round((cpuMhz / (nCpu * coreMhz)) * 1000) / 10 : null;
  const memPct = memAct !== null && memMb > 0 ? Math.round((memAct / memMb) * 1000) / 10 : null;
  const balloonMb = on ? num(p['summary.quickStats.balloonedMemory']) : null;
  const swapMb = on ? num(p['summary.quickStats.swappedMemory']) : null;
  const consolidate = bool(p['runtime.consolidationNeeded']);
  const conn = s128(p['runtime.connectionState']);
  const memLimitMb = num(p['resourceConfig.memoryAllocation.limit']);
  const cpuLimitMhz = num(p['resourceConfig.cpuAllocation.limit']);
  const times = (p['snapshot.createTimes'] || []).map((x) => Date.parse(x)).filter(Number.isFinite);
  const committed = num(p['summary.storage.committed']);
  return {
    key: s128(p['summary.config.instanceUuid']) || o.ref, name: s128(p.name) || o.ref,
    power: POWER[p['runtime.powerState']] || null, host: hostName || null,
    cpu: num(p['summary.config.numCpu']), memMb: num(p['summary.config.memorySizeMB']),
    guestOs: s128(p['summary.config.guestFullName']), ip: s128(p['summary.guest.ipAddress']),
    tools: s128(p['summary.guest.toolsRunningStatus']), toolsVersion: s128(p['summary.guest.toolsVersionStatus2']),
    committedGb: committed === null ? null : Math.round((committed / 1073741824) * 10) / 10,
    status: s128(p['summary.overallStatus']),
    snapshots: times.length, oldestSnapshotAt: times.length ? Math.min(...times) : null,
    ...(Array.isArray(p['datastore.refs']) ? { datastores: p['datastore.refs'] } : {}),
    // 네트워크 이름(같은 이름 포트그룹이 여럿이면 한 번만) — 이름을 모르는 참조는 참조 값 그대로
    ...(Array.isArray(p['network.refs']) ? { networks: [...new Set(p['network.refs'].map((r) => s128(netName?.get(r)) || r))].sort() } : {}),
    ...(cpuPct !== null ? { cpuPct } : {}), ...(memPct !== null ? { memPct } : {}),
    ...(balloonMb !== null ? { balloonMb } : {}), ...(swapMb !== null ? { swapMb } : {}),
    ...(consolidate !== null ? { consolidate } : {}), ...(conn ? { conn } : {}),
    ...(memLimitMb !== null ? { memLimitMb } : {}), ...(cpuLimitMhz !== null ? { cpuLimitMhz } : {}),
  };
}

// 못 읽은 값은 null — '' 나 없는 값을 0 으로 만들지 않는다.
const num = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
const ratio = (used, total) => (total > 0 && used !== null ? Math.round((used / total) * 1000) / 10 : null);

/** 개체 목록 → vCenter 요약과 호스트별 상태(순수 함수). */
export function summarize(objects) {
  const hosts = [];
  let vms = 0; let vmsOn = 0;
  const vmObjs = [];
  const dsObjs = [];
  let dsCap = 0; let dsFree = 0; let dsCount = 0;
  for (const o of objects) {
    const p = o.props;
    if (o.type === 'HostSystem') {
      const conn = p['runtime.connectionState'] || 'unknown';
      const connected = conn === 'connected';
      const mhz = num(p['summary.hardware.cpuMhz']);
      const cores = num(p['summary.hardware.numCpuCores']);
      const memBytes = num(p['summary.hardware.memorySize']);
      // 끊긴 호스트의 quickStats 는 믿지 않는다(vCenter 가 0·빈 값으로 준다).
      const cpuUsed = connected ? num(p['summary.quickStats.overallCpuUsage']) : null;
      const memUsed = connected ? num(p['summary.quickStats.overallMemoryUsage']) : null;
      const cpuTotal = mhz !== null && cores !== null ? mhz * cores : null;
      const memTotalMb = memBytes !== null ? memBytes / 1048576 : null;
      hosts.push({
        ref: o.ref, parent: p.parent || null, cores, name: p.name || o.ref, connection: conn,
        // 유지보수 모드 — 못 읽었으면 null(중앙이 기록을 건드리지 않게). 클러스터 여유 계산은 참일 때만 뺀다.
        maintenance: p['runtime.inMaintenanceMode'] === 'true' ? true : p['runtime.inMaintenanceMode'] === 'false' ? false : null,
        cpuUsed, cpuTotal, memUsed, memTotalMb,
        cpu: ratio(cpuUsed, cpuTotal), memory: ratio(memUsed, memTotalMb),
        // 구성(버전·하드웨어) — 변경 추적용. 못 읽으면 null.
        inventory: {
          esxiVersion: p['summary.config.product.version'] || null, esxiBuild: p['summary.config.product.build'] || null,
          hwVendor: p['summary.hardware.vendor'] || null, hwModel: p['summary.hardware.model'] || null,
          // 0.14.0 — 재부팅 필요(패치·구성이 재부팅 뒤 적용) · 부팅 시각(바뀌면 재부팅). 끊긴 호스트 값은 믿지 않는다.
          rebootRequired: connected && p['summary.rebootRequired'] === 'true' ? true : connected && p['summary.rebootRequired'] === 'false' ? false : null,
          bootTime: connected && p['runtime.bootTime'] ? p['runtime.bootTime'] : null,
        },
      });
    } else if (o.type === 'VirtualMachine') {
      if (p['summary.config.template'] === 'true') continue;
      vms += 1;
      if (p['runtime.powerState'] === 'poweredOn') vmsOn += 1;
      if (p.name !== undefined) vmObjs.push(o);
    } else if (o.type === 'Datastore') {
      if (p.name !== undefined && dsObjs.length < MAX_DATASTORES) dsObjs.push(o);
      if (p['summary.accessible'] === 'false') continue;
      const cap = num(p['summary.capacity']); const free = num(p['summary.freeSpace']);
      if (cap === null || free === null) continue;
      dsCap += cap; dsFree += free; dsCount += 1;
    }
  }
  // 사용률은 사용량과 용량을 둘 다 읽은 호스트끼리만 합한다(분자·분모 짝을 맞춘다).
  const pair = (u, t) => hosts.filter((h) => h[u] !== null && h[t] !== null);
  const cpuH = pair('cpuUsed', 'cpuTotal'); const memH = pair('memUsed', 'memTotalMb');
  const sum = (arr, k) => arr.reduce((a, h) => a + h[k], 0);
  const disconnected = hosts.filter((h) => h.connection !== 'connected').length;
  // VM 목록은 VM 속성을 읽었을 때만(이름이 있는 VM). 호스트 참조는 이름으로 바꾸고, 키 순으로 정렬해 엣지가 바뀜을 해시로 가린다.
  const hostName = new Map(hosts.map((h) => [h.ref, h.name]));
  const coreMhz = new Map(objects.filter((o) => o.type === 'HostSystem').map((o) => [o.ref, num(o.props['summary.hardware.cpuMhz'])]));
  const vmNames = new Map(vmObjs.map((o) => [o.ref, s128(o.props.name) || o.ref]));
  const NET_TYPES = new Set(['Network', 'DistributedVirtualPortgroup', 'OpaqueNetwork']);
  const netName = new Map(objects.filter((o) => NET_TYPES.has(o.type) && o.props.name !== undefined).map((o) => [o.ref, o.props.name]));
  const vmList = vmObjs.length ? vmObjs.map((o) => vmOf(o, hostName.get(o.props['runtime.host']), coreMhz.get(o.props['runtime.host']) ?? null, netName)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, MAX_VMS) : null;
  return {
    hosts, vmList, vmNames, datastoreList: dsObjs.length ? dsObjs.map(datastoreOf) : null,
    hostCount: hosts.length, disconnected, vms, vmsOn, datastores: dsCount,
    cpu: cpuH.length ? ratio(sum(cpuH, 'cpuUsed'), sum(cpuH, 'cpuTotal')) : null,
    memory: memH.length ? ratio(sum(memH, 'memUsed'), sum(memH, 'memTotalMb')) : null,
    disk: dsCount ? ratio(dsCap - dsFree, dsCap) : null,
  };
}

// ── 성능 카운터(PerformanceManager) ─────────────────────────────────────────
// quickStats 에 없는 '체감 성능' 지표를 호스트별 실시간(20초) 최신 표본 1개로 읽는다. 카운터 id 는 vCenter 마다 다르므로
// 이름(그룹.이름.롤업)으로 찾고 vCenter 별로 캐시한다. 성능 카운터를 못 읽어도 기본 수집은 그대로 보고한다(perfError).
export const PERF_COUNTERS = {
  ready: 'cpu.ready.summation',          // ms / 20초 — 호스트 전체 합
  swapin: 'mem.swapinRate.average',      // KBps
  balloon: 'mem.vmmemctl.average',       // KB
  net: 'net.usage.average',              // KBps
  dropRx: 'net.droppedRx.summation',     // 개 / 20초
  dropTx: 'net.droppedTx.summation',
  latency: 'disk.maxTotalLatency.latest', // ms — 호스트의 모든 디스크·데이터스토어 중 최대
  diskIo: 'disk.usage.average',          // KBps
};
const REALTIME_SEC = 20;
const PERF_BATCH = 50;
const counterCache = new Map(); // vCenter url → { 이름: id }
const CLUSTER_REFRESH_MS = 30 * 60000;
const clusterCache = new Map(); // vCenter url → { at, parents(호스트 parent 집합 문자열), objs }
const ALARM_NAME_MS = 60 * 60000;
const alarmNameCache = new Map(); // vCenter url → { at, names: { alarmRef: 이름 } }
export const _resetAlarmCache = () => alarmNameCache.clear();
export const _resetClusterCache = () => clusterCache.clear();

/** RetrievePropertiesEx(perfCounter) 응답 → { 'group.name.rollup': key } */
export function parsePerfCounters(xml) {
  const out = {};
  const re = /<PerfCounterInfo>([\s\S]*?)<\/PerfCounterInfo>/g;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    const key = /^\s*<key>(\d+)<\/key>/.exec(b)?.[1];
    const name = /<nameInfo>[\s\S]*?<key>([^<]*)<\/key>\s*<\/nameInfo>/.exec(b)?.[1];
    const group = /<groupInfo>[\s\S]*?<key>([^<]*)<\/key>\s*<\/groupInfo>/.exec(b)?.[1];
    const rollup = /<rollupType>([^<]*)<\/rollupType>/.exec(b)?.[1];
    if (key && name && group && rollup) out[`${group}.${name}.${rollup}`] = Number(key);
  }
  return out;
}

/** QueryPerf(csv) 응답 → { 개체 ref: { counterId: 최신값 } } — 인스턴스 ''(합계)만 */
export function parsePerfCsv(xml) {
  const out = {};
  const re = /<returnval[^>]*>([\s\S]*?)<\/returnval>/g;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    const ref = /<entity type="HostSystem">([^<]*)<\/entity>/.exec(b)?.[1];
    if (!ref) continue;
    const vals = {};
    const vr = /<value>\s*<id>\s*<counterId>(\d+)<\/counterId>\s*(?:<instance>([^<]*)<\/instance>|<instance\/>)?\s*<\/id>\s*<value>([^<]*)<\/value>\s*<\/value>/g;
    let v;
    while ((v = vr.exec(b))) {
      if (v[2]) continue;
      const last = v[3].split(',').pop().trim();
      const n = last === '' ? null : Number(last);
      // -1 은 vSphere 가 '값 없음' 으로 쓰는 값이다 — 0 이나 음수로 쓰지 않는다.
      vals[Number(v[1])] = Number.isFinite(n) && n >= 0 ? n : null;
    }
    out[ref] = vals;
  }
  return out;
}

async function perfCounterIds(c, url) {
  if (counterCache.has(url)) return counterCache.get(url);
  if (!c.sc.perfManager) throw new VcError('PerformanceManager 가 없습니다.');
  const xml = await c.call(`<RetrievePropertiesEx xmlns="urn:vim25"><_this type="PropertyCollector">${esc(c.sc.propertyCollector)}</_this>`
    + `<specSet><propSet><type>PerformanceManager</type><pathSet>perfCounter</pathSet></propSet><objectSet><obj type="PerformanceManager">${esc(c.sc.perfManager)}</obj><skip>false</skip></objectSet></specSet>`
    + '<options/></RetrievePropertiesEx>');
  const all = parsePerfCounters(xml);
  const ids = {};
  for (const [k, name] of Object.entries(PERF_COUNTERS)) if (all[name] !== undefined) ids[k] = all[name];
  if (!Object.keys(ids).length) throw new VcError('성능 카운터 목록을 읽지 못했습니다.');
  counterCache.set(url, ids);
  return ids;
}

const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);

/** 카운터 원값 → 보고용 지표(순수 함수). cores 는 그 호스트 물리 코어 수. */
export function perfOf(vals, ids, cores) {
  const g = (k) => (ids[k] === undefined ? null : vals[ids[k]] ?? null);
  const ready = g('ready'); const net = g('net'); const io = g('diskIo'); const bal = g('balloon');
  const dr = g('dropRx'); const dt = g('dropTx');
  return {
    // 코어당 평균 준비율(추정) = 준비 시간 /(20초 × 코어 수). vCPU 별 값이 아니라 호스트 합계를 코어로 나눈 근사다.
    cpuReadyPct: ready === null || !cores ? null : r1((ready / (REALTIME_SEC * 1000 * cores)) * 100),
    memSwapInKBps: g('swapin'),
    memBalloonMB: bal === null ? null : r1(bal / 1024),
    netMbps: net === null ? null : r1((net * 8) / 1000),
    netDropped: dr === null && dt === null ? null : (dr || 0) + (dt || 0),
    diskLatencyMs: g('latency'),
    diskMBps: io === null ? null : r1(io / 1024),
  };
}

/** 연결된 호스트들의 성능 카운터 — { ref: perf } */
async function queryHostPerf(c, url, hosts) {
  const ids = await perfCounterIds(c, url);
  const metricIds = Object.values(ids).map((id) => `<metricId><counterId>${id}</counterId><instance></instance></metricId>`).join('');
  const out = {};
  for (let i = 0; i < hosts.length; i += PERF_BATCH) {
    const batch = hosts.slice(i, i + PERF_BATCH);
    const specs = batch.map((h) => `<querySpec><entity type="HostSystem">${esc(h.ref)}</entity><maxSample>1</maxSample>${metricIds}<intervalId>${REALTIME_SEC}</intervalId><format>csv</format></querySpec>`).join('');
    const raw = parsePerfCsv(await c.call(`<QueryPerf xmlns="urn:vim25"><_this type="PerformanceManager">${esc(c.sc.perfManager)}</_this>${specs}</QueryPerf>`));
    for (const h of batch) if (raw[h.ref]) out[h.ref] = perfOf(raw[h.ref], ids, h.cores);
  }
  return out;
}

/** 호스트 성능 → vCenter(클러스터 합계) 성능: 지연은 최대, 처리량·스왑·벌룬·드롭은 합, 준비율은 평균 */
export function aggregatePerf(list) {
  const vals = (k) => list.map((p) => p[k]).filter((v) => v !== null && v !== undefined);
  const sum = (k) => { const v = vals(k); return v.length ? r1(v.reduce((a, b) => a + b, 0)) : null; };
  const max = (k) => { const v = vals(k); return v.length ? Math.max(...v) : null; };
  const avg = (k) => { const v = vals(k); return v.length ? r1(v.reduce((a, b) => a + b, 0) / v.length) : null; };
  if (!list.length) return null;
  return { cpuReadyPct: avg('cpuReadyPct'), memSwapInKBps: sum('memSwapInKBps'), memBalloonMB: sum('memBalloonMB'), netMbps: sum('netMbps'), netDropped: sum('netDropped'), diskLatencyMs: max('diskLatencyMs'), diskMBps: sum('diskMBps') };
}

/** vCenter 1대 수집 — 전체 시한(deadlineMs) 안에 끝나지 않으면 실패로 본다. */
export async function collectVcenter(conf, { deadlineMs = 120000 } = {}) {
  const password = conf.password ?? (conf.passwordEnv ? process.env[conf.passwordEnv] : undefined);
  if (!conf.url || !conf.username || !password) throw new VcError('url·username·password(또는 passwordEnv)가 필요합니다.');
  const c = new VcClient({
    url: conf.url, username: conf.username, password,
    ca: conf.caFile ? fs.readFileSync(conf.caFile) : undefined, timeoutMs: conf.timeoutMs,
  });
  // 어플라이언스 상태(REST /api, 7.0U2+) — 같은 계정·같은 TLS 설정. 끄려면 "appliance": false.
  const ap = conf.appliance === false ? null : new ApplianceClient({ url: conf.url, username: conf.username, password, ca: c.ca, timeoutMs: conf.timeoutMs });
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => { c.abort(); ap?.abort(); reject(new VcError(`수집 시한 ${deadlineMs}ms 초과`)); }, deadlineMs); });
  try {
    return await Promise.race([(async () => {
      await c.login();
      try {
        const sum = { version: c.sc.version, build: c.sc.build, ...summarize(await c.retrieve(specsFor({ vms: conf.vms !== false }))), perf: null, perfError: null, clusterList: null, clusterError: null, alarmList: null, alarmError: null, hostConfigError: null, hostAdvError: null, hostNetError: null, hostPathsError: null, hostSensorsError: null, appliance: null, dvPortgroups: null, dvpgError: null };
        if (conf.clusters !== false) {
          try {
            const parents = [...new Set(sum.hosts.map((h) => h.parent).filter(Boolean))].sort().join(',');
            let cached = clusterCache.get(conf.url);
            // 30분이 지났거나 호스트 소속(parent)이 바뀌었으면(클러스터 추가·호스트 이동) 다시 읽는다.
            if (!cached || Date.now() - cached.at > CLUSTER_REFRESH_MS || cached.parents !== parents) {
              cached = { at: Date.now(), parents, objs: await c.retrieve([{ type: 'ClusterComputeResource', paths: CLUSTER_PATHS }]) };
              clusterCache.set(conf.url, cached);
            }
            sum.clusterList = clustersOf(cached.objs, sum.hosts);
          } catch (e) {
            if (c.aborted) throw e;
            clusterCache.delete(conf.url);
            sum.clusterList = null;
            sum.clusterError = String(e.message).slice(0, 120);
          }
        }
        if (conf.hostConfig !== false) {
          try {
            const live = sum.hosts.filter((h) => h.connection === 'connected');
            const refs = live.map((h) => h.ref).sort().join(',');
            let cached = hostCfgCache.get(conf.url);
            if (!cached || Date.now() - cached.at > HOSTCFG_REFRESH_MS || cached.refs !== refs) {
              const byRef = {};
              if (live.length) await c.retrieveXml([{ type: 'HostSystem', paths: HOSTCFG_PATHS }], (xml) => { Object.assign(byRef, parseHostConfig(xml)); });
              cached = { at: Date.now(), refs, byRef };
              hostCfgCache.set(conf.url, cached);
            }
            // 고급 설정(0.22.0) — 한 수집에 ADV_PER_CYCLE 대까지, 30분 넘은 것부터. 실패해도 위 구성은 그대로 보낸다.
            let ac = advCache.get(conf.url);
            if (!ac) { ac = { byRef: new Map(), deniedUntil: 0 }; advCache.set(conf.url, ac); }
            for (const ref of [...ac.byRef.keys()]) if (!live.some((h) => h.ref === ref)) ac.byRef.delete(ref);
            if (conf.hostAdvanced !== false && Date.now() >= ac.deniedUntil) {
              try {
                for (const h of advDue(live, ac.byRef, cached.byRef, Date.now())) ac.byRef.set(h.ref, { at: Date.now(), adv: await queryAdvanced(c, cached.byRef[h.ref].optMgr) });
              } catch (e) {
                if (c.aborted) throw e;
                if (e.fault === 'NoPermission') ac.deniedUntil = Date.now() + ADV_DENIED_MS;
                sum.hostAdvError = String(e.message).slice(0, 120);
              }
            }
            for (const h of live) Object.assign(h.inventory, hostConfigInventory(cached.byRef[h.ref], conf.hostAdvanced !== false ? ac.byRef.get(h.ref)?.adv ?? null : null));
          } catch (e) {
            if (c.aborted) throw e;
            hostCfgCache.delete(conf.url);
            sum.hostConfigError = String(e.message).slice(0, 120);
          }
        }
        if (conf.hostNet !== false) {
          try {
            const live = sum.hosts.filter((h) => h.connection === 'connected');
            const refs = live.map((h) => h.ref).sort().join(',');
            let cached = hostNetCache.get(conf.url);
            if (!cached || Date.now() - cached.at > HOSTNET_REFRESH_MS || cached.refs !== refs) {
              const byRef = {};
              if (live.length) await c.retrieveXml([{ type: 'HostSystem', paths: HOSTNET_PATHS }], (xml) => { Object.assign(byRef, parseHostNet(xml)); });
              cached = { at: Date.now(), refs, byRef };
              hostNetCache.set(conf.url, cached);
            }
            for (const h of live) if (cached.byRef[h.ref]) h.nics = { ...cached.byRef[h.ref], readAt: cached.at };
          } catch (e) {
            if (c.aborted) throw e;
            hostNetCache.delete(conf.url);
            sum.hostNetError = String(e.message).slice(0, 120);
          }
        }
        if (conf.hostStorage !== false) {
          try {
            const live = sum.hosts.filter((h) => h.connection === 'connected');
            const refs = live.map((h) => h.ref).sort().join(',');
            let cached = hostStorCache.get(conf.url);
            if (!cached || Date.now() - cached.at > HOSTSTOR_REFRESH_MS || cached.refs !== refs) {
              const byRef = {};
              if (live.length) await c.retrieveXml([{ type: 'HostSystem', paths: HOSTSTOR_PATHS }], (xml) => { Object.assign(byRef, parseHostPaths(xml)); });
              cached = { at: Date.now(), refs, byRef };
              hostStorCache.set(conf.url, cached);
            }
            for (const h of live) if (cached.byRef[h.ref]) h.paths = { ...cached.byRef[h.ref], readAt: cached.at };
          } catch (e) {
            if (c.aborted) throw e;
            hostStorCache.delete(conf.url);
            sum.hostPathsError = String(e.message).slice(0, 120);
          }
        }
        if (conf.hostSensors !== false) {
          try {
            const live = sum.hosts.filter((h) => h.connection === 'connected');
            const refs = live.map((h) => h.ref).sort().join(',');
            let cached = hostHwCache.get(conf.url);
            if (!cached || Date.now() - cached.at > HOSTHW_REFRESH_MS || cached.refs !== refs) {
              const byRef = {};
              if (live.length) await c.retrieveXml([{ type: 'HostSystem', paths: HOSTHW_PATHS }], (xml) => { Object.assign(byRef, parseHostSensors(xml)); });
              cached = { at: Date.now(), refs, byRef };
              hostHwCache.set(conf.url, cached);
            }
            for (const h of live) if (cached.byRef[h.ref]) h.sensors = { ...cached.byRef[h.ref], readAt: cached.at };
          } catch (e) {
            if (c.aborted) throw e;
            hostHwCache.delete(conf.url);
            sum.hostSensorsError = String(e.message).slice(0, 120);
          }
        }
        // 분산 포트그룹(0.23.0) — ESXi 에 직접 붙은 설정(HostAgent)에는 분산 스위치 설정이 없다. 30분마다 읽고 읽은 회차에만 싣는다
        //   (목록이 수백 KB 일 수 있어 매 보고에 되풀이하지 않는다 — 중앙은 읽은 시각이 더 새로울 때만 쓰고 120분 넘으면 '모름'). 실패는 dvpgError 로.
        if (conf.dvPortgroups !== false && c.sc.apiType !== 'HostAgent') {
          try {
            const cached = dvpgCache.get(conf.url);
            if (!cached || Date.now() - cached.at > DVPG_REFRESH_MS) {
              const pgs = []; const switches = {};
              await c.retrieveXml([{ type: 'DistributedVirtualPortgroup', paths: DVPG_PATHS }, { type: 'DistributedVirtualSwitch', paths: ['name'] }], (xml) => {
                const p = parseDvPortgroups(xml);
                for (const x of p.pgs) if (pgs.length < MAX_DVPG * 2) pgs.push(x);
                Object.assign(switches, p.switches);
              });
              const at = Date.now();
              dvpgCache.set(conf.url, { at });
              sum.dvPortgroups = { readAt: at, list: dvPortgroupsOf(pgs, switches) };
            }
          } catch (e) {
            if (c.aborted) throw e;
            dvpgCache.delete(conf.url);
            sum.dvpgError = String(e.message).slice(0, 120);
          }
        }
        if (conf.alarms !== false) {
          try {
            const parts = await c.alarmStatesXml(ALARM_TYPES);
            const states = []; const seen = new Set();
            const refNames = new Map(sum.vmNames);
            for (const xml of parts) {
              for (const o of parseObjects(xml)) if (o.props.name) refNames.set(o.ref, s128(o.props.name) || o.ref);
              for (const st of parseAlarmStates(xml)) if (!seen.has(st.key) && states.length < MAX_ALARMS) { seen.add(st.key); states.push(st); }
            }
            let cached = alarmNameCache.get(conf.url);
            const refs = [...new Set(states.map((s) => s.alarmRef))];
            // 1시간이 지났거나 모르는 경보가 생기면 이름을 다시 읽는다.
            if (!cached || Date.now() - cached.at > ALARM_NAME_MS || refs.some((r) => !(r in cached.names))) {
              cached = { at: Date.now(), names: await c.alarmNames(refs.slice(0, 500)) };
              alarmNameCache.set(conf.url, cached);
            }
            sum.alarmList = alarmsOf(states, cached.names, refNames);
          } catch (e) {
            if (c.aborted) throw e;
            alarmNameCache.delete(conf.url);
            sum.alarmList = null;
            sum.alarmError = String(e.message).slice(0, 120);
          }
        }
        // vCenter 에만(ESXi 에 직접 붙은 설정이면 apiType 이 HostAgent). 실패는 appliance.error 로 — 다른 수집을 막지 않는다.
        if (ap && c.sc.apiType === 'VirtualCenter') {
          try { sum.appliance = await readAppliance(ap, conf.url); } catch (e) { if (c.aborted || ap.aborted) throw e; sum.appliance = null; }
        }
        if (conf.perf !== false) {
          try {
            const per = await queryHostPerf(c, conf.url, sum.hosts.filter((h) => h.connection === 'connected'));
            for (const h of sum.hosts) h.perf = per[h.ref] || null;
            sum.perf = aggregatePerf(Object.values(per));
          } catch (e) {
            if (c.aborted) throw e;
            counterCache.delete(conf.url);
            sum.perfError = String(e.message).slice(0, 120);
          }
        }
        return sum;
      } finally { await c.logout(); }
    })(), deadline]);
  } finally { clearTimeout(timer); }
}
