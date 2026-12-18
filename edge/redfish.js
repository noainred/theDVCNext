// Redfish 수집기 — 서버 BMC(Dell iDRAC · HPE iLO · Lenovo XCC · Supermicro 등, DMTF Redfish 표준)에서
// 전체 상태·전원·온도·팬·전원공급장치·디스크·펌웨어를 읽는다. Node 내장 모듈만 쓴다.
//
// 스키마 두 갈래를 모두 읽는다(DMTF Redfish 2020.4 에서 Chassis 의 Thermal·Power 가 ThermalSubsystem·PowerSubsystem 으로 바뀜):
//   옛 방식  : Chassis/{id}/Thermal(Temperatures[], Fans[]) · Chassis/{id}/Power(PowerControl[], PowerSupplies[])
//   새 방식  : Chassis/{id}/ThermalSubsystem(Fans 컬렉션, ThermalMetrics.TemperatureReadingsCelsius[]) ·
//              Chassis/{id}/PowerSubsystem(PowerSupplies 컬렉션) · Chassis/{id}/EnvironmentMetrics(PowerWatts)
//   Chassis 에 새 방식 링크가 있으면 새 방식, 없으면 옛 방식.
// 규칙: 자격증명은 엣지 설정 파일에만 둔다 · TLS 검증을 끄는 옵션 없음(caFile 로 사설 CA) · 리다이렉트 안 따라감 ·
//       응답 크기 상한 · 장비당 시한이 지나면 진행 중 요청을 끊는다 · 401/403 은 authFailed(계정 잠금 방지 — 재시도 금지) ·
//       못 읽은 값은 null(0 아님). 부속 하나를 못 읽어도 전체를 실패로 만들지 않는다(부분 결과 + partial 표시).
import http from 'node:http';
import https from 'node:https';

const MAX_RESPONSE = 8 * 1024 * 1024;
export const MAX_DRIVES = 64;
const HEALTH_RANK = { ok: 0, warning: 1, critical: 2 };

export class RfError extends Error {
  constructor(message, { authFailed = false, status = null } = {}) {
    super(message);
    this.authFailed = authFailed;
    this.status = status;
  }
}

export const INLET_RE = /inlet|intake|ambient/i; // 중앙 compute.js inletOf 와 같은 낱말(옛 엣지 보고용)
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null);
/** Status → 'ok'|'warning'|'critical'|null. 빠졌거나(Absent)·꺼진 부속은 null(판정에서 뺀다). */
export function healthOf(status) {
  if (!status || typeof status !== 'object') return null;
  if (status.State === 'Absent' || status.State === 'Disabled' || status.State === 'UnavailableOffline') return null;
  const h = status.HealthRollup || status.Health;
  return h === 'OK' ? 'ok' : h === 'Warning' ? 'warning' : h === 'Critical' ? 'critical' : null;
}
export const worstHealth = (list) => list.reduce((a, h) => (h && (a === null || HEALTH_RANK[h] > HEALTH_RANK[a]) ? h : a), null);

export class RfClient {
  /** @param {{ url: string, username: string, password: string, ca?: string|Buffer, timeoutMs?: number }} o */
  constructor(o) {
    const u = new URL(o.url);
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new RfError('BMC 주소는 https:// 여야 합니다.');
    this.base = u;
    this.auth = `Basic ${Buffer.from(`${o.username}:${o.password}`).toString('base64')}`;
    this.ca = o.ca;
    this.timeoutMs = o.timeoutMs || 20000;
    this.aborted = false;
    this.current = new Set();
    this.requests = 0;
  }

  abort() {
    this.aborted = true;
    for (const r of this.current) r.destroy(new RfError('수집 시한 초과로 중단'));
  }

  /** 같은 BMC 안의 경로만 따라간다(@odata.id 가 다른 호스트를 가리켜도 자격증명을 보내지 않게). */
  get(odataId) {
    if (this.aborted) return Promise.reject(new RfError('수집 시한 초과로 중단'));
    if (typeof odataId !== 'string' || !odataId.startsWith('/redfish/v1')) return Promise.reject(new RfError('잘못된 링크'));
    const url = new URL(odataId, this.base);
    const isHttps = url.protocol === 'https:';
    this.requests += 1;
    return new Promise((resolve, reject) => {
      const req = (isHttps ? https : http).request(url, {
        method: 'GET',
        headers: { authorization: this.auth, accept: 'application/json', 'odata-version': '4.0' },
        timeout: this.timeoutMs,
        ...(isHttps && this.ca ? { ca: this.ca } : {}),
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_RESPONSE) req.destroy(new RfError('응답이 너무 큽니다'));
          else chunks.push(c);
        });
        res.on('end', () => {
          this.current.delete(req);
          if (res.statusCode === 401 || res.statusCode === 403) return reject(new RfError(`인증 실패(HTTP ${res.statusCode})`, { authFailed: true, status: res.statusCode }));
          if (res.statusCode !== 200) return reject(new RfError(`HTTP ${res.statusCode} ${odataId.slice(0, 80)}`, { status: res.statusCode }));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new RfError('JSON 이 아닙니다')); }
        });
      });
      this.current.add(req);
      req.on('timeout', () => req.destroy(new RfError(`${this.timeoutMs}ms 응답 없음`)));
      req.on('error', (e) => { this.current.delete(req); reject(e instanceof RfError ? e : new RfError(e.code || e.message)); });
      req.end();
    });
  }

  async members(odataId) {
    const c = await this.get(odataId);
    return Array.isArray(c.Members) ? c.Members.map((m) => m && m['@odata.id']).filter((x) => typeof x === 'string') : [];
  }
}

const link = (o, k) => (o && o[k] && typeof o[k]['@odata.id'] === 'string' ? o[k]['@odata.id'] : null);

/** 서버 1대 수집 → 요약. 실패한 부분은 partial 에 이름을 남긴다. */
export async function collectRedfish(conf, { deadlineMs = 60000, readFile } = {}) {
  const password = conf.password ?? (conf.passwordEnv ? process.env[conf.passwordEnv] : undefined);
  if (!conf.url || !conf.username || !password) throw new RfError('url·username·password(또는 passwordEnv)가 필요합니다.');
  const c = new RfClient({ url: conf.url, username: conf.username, password, ca: conf.caFile ? readFile(conf.caFile) : undefined, timeoutMs: conf.timeoutMs });
  const timer = setTimeout(() => c.abort(), deadlineMs);
  timer.unref?.();
  try {
    return await summarizeServer(c);
  } finally {
    clearTimeout(timer);
  }
}

async function summarizeServer(c) {
  const partial = [];
  const soft = async (what, fn) => {
    try { return await fn(); } catch (e) {
      if (e.authFailed || c.aborted) throw e;
      partial.push(what);
      return null;
    }
  };
  const root = await c.get('/redfish/v1');
  const sysId = (await c.members(link(root, 'Systems') || '/redfish/v1/Systems'))[0];
  if (!sysId) throw new RfError('Systems 가 비어 있습니다');
  const sys = await c.get(sysId);
  const out = {
    health: healthOf(sys.Status), powerState: str(sys.PowerState, 16),
    manufacturer: str(sys.Manufacturer), model: str(sys.Model), serial: str(sys.SerialNumber), bios: str(sys.BiosVersion),
    cpuCount: num(sys.ProcessorSummary?.Count), memoryGiB: num(sys.MemorySummary?.TotalSystemMemoryGiB),
    bmcFirmware: null, powerWatts: null, maxTempC: null, inletC: null, components: [], partial,
  };
  const comps = out.components;
  // 흡기 온도 — 서버로 들어오는 공기(랙·항온항습 상태). DMTF: ThermalMetrics.TemperatureSummaryCelsius.Intake · 센서 PhysicalContext 'Intake'.
  // 둘 다 없으면 센서 이름(Inlet·Intake·Ambient — iDRAC 'System Board Inlet Temp', iLO '01-Inlet Ambient', XCC 'Ambient Temp')으로 찾는다.
  const intake = [];
  const push = (kind, name, health, reading = null, unit = null, threshold = null) => {
    if (comps.length < 200) comps.push({ kind, name: str(name) || kind, health, reading: num(reading), unit, threshold: num(threshold) });
  };
  if (sys.ProcessorSummary?.Status) push('cpu', '프로세서', healthOf(sys.ProcessorSummary.Status));
  if (sys.MemorySummary?.Status) push('memory', '메모리', healthOf(sys.MemorySummary.Status));

  await soft('BMC', async () => {
    const mid = (await c.members(link(root, 'Managers') || '/redfish/v1/Managers'))[0];
    if (mid) out.bmcFirmware = str((await c.get(mid)).FirmwareVersion);
  });

  const chId = await soft('Chassis', async () => (await c.members(link(root, 'Chassis') || '/redfish/v1/Chassis'))[0]);
  if (chId) {
    const ch = await soft('Chassis', () => c.get(chId));
    if (ch && (link(ch, 'ThermalSubsystem') || link(ch, 'PowerSubsystem'))) {
      await soft('온도·팬', async () => {
        const ts = await c.get(link(ch, 'ThermalSubsystem'));
        const tm = link(ts, 'ThermalMetrics') ? await c.get(link(ts, 'ThermalMetrics')) : null;
        if (num(tm?.TemperatureSummaryCelsius?.Intake?.Reading) !== null) intake.push(num(tm.TemperatureSummaryCelsius.Intake.Reading));
        for (const r of Array.isArray(tm?.TemperatureReadingsCelsius) ? tm.TemperatureReadingsCelsius : []) {
          push('temp', r.DeviceName || r.DataSourceUri?.split('/').pop(), null, r.Reading, '°C');
          if (r.PhysicalContext === 'Intake' && num(r.Reading) !== null) intake.push(num(r.Reading));
        }
        for (const id of link(ts, 'Fans') ? await c.members(link(ts, 'Fans')) : []) {
          const f = await c.get(id);
          const h = healthOf(f.Status);
          if (h || f.SpeedPercent) push('fan', f.Name, h, f.SpeedPercent?.Reading ?? null, '%');
        }
      });
      await soft('전원', async () => {
        const ps = link(ch, 'PowerSubsystem') ? await c.get(link(ch, 'PowerSubsystem')) : null;
        for (const id of link(ps, 'PowerSupplies') ? await c.members(link(ps, 'PowerSupplies')) : []) {
          const p = await c.get(id);
          const h = healthOf(p.Status);
          if (h) push('psu', p.Name, h, p.PowerCapacityWatts ?? null, 'W');
        }
        if (link(ch, 'EnvironmentMetrics')) out.powerWatts = num((await c.get(link(ch, 'EnvironmentMetrics'))).PowerWatts?.Reading);
      });
    } else if (ch) {
      await soft('온도·팬', async () => {
        const th = await c.get(link(ch, 'Thermal') || `${chId}/Thermal`);
        for (const t of Array.isArray(th.Temperatures) ? th.Temperatures : []) {
          const h = healthOf(t.Status);
          if (h || num(t.ReadingCelsius) !== null) push('temp', t.Name, h, t.ReadingCelsius, '°C', t.UpperThresholdCritical);
          if (t.PhysicalContext === 'Intake' && num(t.ReadingCelsius) !== null) intake.push(num(t.ReadingCelsius));
        }
        for (const f of Array.isArray(th.Fans) ? th.Fans : []) {
          const h = healthOf(f.Status);
          if (h) push('fan', f.Name || f.FanName, h, f.Reading, f.ReadingUnits === 'Percent' ? '%' : 'RPM');
        }
      });
      await soft('전원', async () => {
        const pw = await c.get(link(ch, 'Power') || `${chId}/Power`);
        out.powerWatts = num(pw.PowerControl?.[0]?.PowerConsumedWatts);
        for (const p of Array.isArray(pw.PowerSupplies) ? pw.PowerSupplies : []) {
          const h = healthOf(p.Status);
          if (h) push('psu', p.Name, h, p.PowerCapacityWatts, 'W');
        }
      });
    }
  }

  await soft('디스크', async () => {
    const stId = link(sys, 'Storage');
    if (!stId) return;
    let n = 0;
    for (const sid of await c.members(stId)) {
      const st = await c.get(sid);
      for (const sc of Array.isArray(st.StorageControllers) ? st.StorageControllers : []) {
        const h = healthOf(sc.Status);
        if (h) push('controller', sc.Name || sc.Model, h);
      }
      for (const d of Array.isArray(st.Drives) ? st.Drives : []) {
        if (n >= MAX_DRIVES) { partial.push(`디스크 ${MAX_DRIVES}개 넘음`); return; }
        const id = d && d['@odata.id'];
        if (typeof id !== 'string') continue;
        n += 1;
        const dr = await c.get(id);
        const h = healthOf(dr.Status);
        if (h) push('drive', dr.Name || dr.Id, h, dr.PredictedMediaLifeLeftPercent ?? null, dr.PredictedMediaLifeLeftPercent != null ? '% 수명' : null);
      }
    }
  });

  const temps = comps.filter((x) => x.kind === 'temp' && x.reading !== null).map((x) => x.reading);
  out.maxTempC = temps.length ? Math.max(...temps) : null;
  const named = comps.filter((x) => x.kind === 'temp' && x.reading !== null && INLET_RE.test(x.name)).map((x) => x.reading);
  out.inletC = intake.length ? Math.max(...intake) : named.length ? Math.max(...named) : null;
  // 시스템 HealthRollup 이 없으면 부속 중 가장 나쁜 것으로.
  if (out.health === null) out.health = worstHealth(comps.map((x) => x.health));
  out.requests = c.requests;
  return out;
}
