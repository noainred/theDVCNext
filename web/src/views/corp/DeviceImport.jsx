import React, { useState } from 'react';
import { post } from '../../api.js';
import Table from '../../components/Table.jsx';
import { ErrorBox, Card } from '../../components/ui.jsx';

const TEMPLATE = '\uFEFFdatacenter,type,name,mgmtAddress,vendor,model,serial,owner,status,tags,notes\r\n'
  + 'ICN1,vcenter,kr-vc-icn1,10.1.0.10,VMware,vCenter 8,,홍길동,active,env:prod role:vcenter,\r\n'
  + 'ICN1,server,kr-esx-001,10.1.1.11,Dell,PowerEdge R760,ABC1234,홍길동,active,env:prod role:esxi,\r\n';

/** 장비 CSV 가져오기 — 미리 검사 후 가져오기. 한 줄이라도 오류면 서버가 아무것도 저장하지 않는다. */
export default function DeviceImport({ corp, onDone, onClose }) {
  const [payload, setPayload] = useState(null); // { csv } 또는 { xlsx(base64) }
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);

  const readFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFileName(f.name); setResult(null); setChecked(false);
    const reader = new FileReader();
    if (/\.xlsx$/i.test(f.name)) {
      // Excel 은 서버가 첫 시트를 읽는다 — 바이트를 base64 로 보낸다.
      reader.onload = () => {
        const bytes = new Uint8Array(reader.result);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        setPayload({ xlsx: btoa(bin) });
      };
      reader.readAsArrayBuffer(f);
    } else {
      reader.onload = () => setPayload({ csv: String(reader.result || '') });
      reader.readAsText(f, 'utf-8');
    }
  };
  const run = async (dryRun) => {
    setBusy(true); setError(null);
    try {
      const r = await post(`/api/corps/${corp.id}/devices/import`, { ...payload, dryRun });
      setResult(r); setChecked(dryRun);
      if (!dryRun) onDone?.(r);
    } catch (e) {
      if (e.status === 422 && e.body?.errors) { setResult(e.body); setChecked(false); } else setError(e);
    } finally { setBusy(false); }
  };
  const template = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([TEMPLATE], { type: 'text/csv;charset=utf-8' }));
    a.download = 'devices-template.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const hasErrors = result?.errors?.length > 0;

  return (
    <Card title="장비 CSV · Excel 가져오기" actions={<><button onClick={template}>양식 받기</button><button onClick={onClose}>닫기</button></>}>
      <p className="muted">
        열: datacenter(데이터센터 코드) · type · name · mgmtAddress · vendor · model · serial · owner · status · tags(공백 구분) · notes · warrantyUntil · eolDate(YYYY-MM-DD) · upstream(상위 장비 이름 — 같은 파일의 새 장비도 됨). 이름이 같은 장비는 고치고, 없으면 새로 만듭니다.
        머리글에 없는 열은 기존 값을 그대로 둡니다. 한 줄이라도 오류가 있으면 아무것도 저장하지 않습니다(최대 1만 행).
        Excel(.xlsx)은 첫 시트를 읽고, 수식 칸은 저장된 결과값을 씁니다.
      </p>
      <div className="actions">
        <input type="file" accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={readFile} />
        <button onClick={() => run(true)} disabled={!payload || busy}>미리 검사</button>
        <button className="primary" onClick={() => run(false)} disabled={!checked || hasErrors || busy}>가져오기</button>
      </div>
      {fileName && <p className="muted">{fileName}</p>}
      <ErrorBox error={error} />
      {result && (
        <div style={{ marginTop: 12 }}>
          {hasErrors
            ? <div className="error">오류 {result.errors.length}건이 있어 아무것도 저장하지 않았습니다. 고친 뒤 다시 검사하세요.</div>
            : (
              <div className={result.dryRun ? 'note' : 'ok'}>
                {result.dryRun ? '검사 통과 — ' : '가져왔습니다 — '}
                {result.rows}행 중 {result.dryRun ? '새로 만들' : '새로 만든'} 장비 {result.created}대 · {result.dryRun ? '고칠' : '고친'} 장비 {result.updated}대
                {result.warningCount ? ` · 감사 정책 경고 ${result.warningCount}건` : ''}
                {result.dryRun ? '. 가져오기를 누르면 저장합니다.' : ''}
              </div>
            )}
          {(hasErrors ? result.errors : result.warnings).length > 0 && (
            <Table
              rowKey={(r) => `${r.line}-${r.message}`}
              limit={50}
              rows={hasErrors ? result.errors : result.warnings}
              columns={[
                { key: 'line', title: '줄' },
                { key: 'name', title: '이름' },
                { key: 'message', title: hasErrors ? '오류' : '경고' },
              ]}
            />
          )}
        </div>
      )}
    </Card>
  );
}
