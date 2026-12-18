import React, { useEffect, useMemo, useState } from 'react';
import { get } from '../api.js';
import { ErrorBox, Card } from './ui.jsx';
import { FILES, buildEdgeConfig, envText } from '../edgeConfig.js';

/** 엣지 수집 설정 초안 — 등록한 장비로 *_FILE JSON 과 환경 변수를 만든다. 내려받기는 브라우저 안에서만(서버로 보내지 않음). */
export default function EdgeConfigHelper({ corp }) {
  const [devices, setDevices] = useState(null);
  const [error, setError] = useState(null);
  const [open, setOpen] = useState(false);
  const [esxiRedfish, setEsxiRedfish] = useState(false);
  const [copied, setCopied] = useState('');
  useEffect(() => { if (open && !devices) get(`/api/corps/${corp.id}/devices`).then(setDevices, setError); }, [open, devices, corp.id]);
  const cfg = useMemo(() => (devices ? buildEdgeConfig(devices, { esxiRedfish }) : null), [devices, esxiRedfish]);
  const env = cfg ? envText(window.location.origin, cfg.files) : '';
  const copy = async (key, text) => {
    try { await navigator.clipboard.writeText(text); setCopied(key); setTimeout(() => setCopied(''), 1500); } catch { setCopied(''); }
  };
  const download = (name, text) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <Card title="엣지 수집 설정 만들기" actions={<button onClick={() => setOpen(!open)}>{open ? '접기' : '열기'}</button>}>
      <p className="muted" style={{ marginTop: 0 }}>
        등록한 장비로 엣지 설정 파일 초안을 만듭니다. 비밀번호·커뮤니티는 넣지 않고 환경 변수 이름만 적습니다.
        장비 종류·제조사로 수집 방식을 고르고, 고를 수 없는 장비는 SNMP 로 둡니다. 계정 이름·주소는 실제 값으로 고쳐 쓰세요.
      </p>
      <ErrorBox error={error} />
      {open && !cfg && !error && <div className="muted">불러오는 중…</div>}
      {open && cfg && (
        <>
          <label className="inline-check"><input type="checkbox" checked={esxiRedfish} onChange={(e) => setEsxiRedfish(e.target.checked)} />ESXi 호스트의 BMC(Redfish)도 읽기 — BMC 주소는 직접 채워야 합니다</label>
          {Object.keys(cfg.files).length === 0 && <p className="muted">설정이 필요한 장비가 없습니다.</p>}
          {Object.entries(cfg.files).map(([k, list]) => {
            const text = `${JSON.stringify(list, null, 2)}\n`;
            const file = FILES[k].path.split('/').pop();
            return (
              <div key={k} className="subform" style={{ marginTop: 12 }}>
                <header className="ec-h">
                  <b>{FILES[k].title}</b><span className="muted">{k}={FILES[k].path} · 장비 {list.length}대</span>
                  <span className="grow" />
                  <button onClick={() => copy(k, text)}>{copied === k ? '복사함' : '복사'}</button>
                  <button onClick={() => download(file, text)}>{file} 내려받기</button>
                </header>
                <pre className="ec-pre">{text}</pre>
              </div>
            );
          })}
          <div className="subform" style={{ marginTop: 12 }}>
            <header className="ec-h"><b>엣지 환경 변수</b><span className="grow" /><button onClick={() => copy('env', env)}>{copied === 'env' ? '복사함' : '복사'}</button></header>
            <pre className="ec-pre">{env}</pre>
          </div>
          {cfg.skipped > 0 && <p className="muted">폐기(retired) 상태 장비 {cfg.skipped}대는 뺐습니다.</p>}
        </>
      )}
    </Card>
  );
}
