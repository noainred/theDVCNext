import React from 'react';
import { Card } from '../components/ui.jsx';
import AuditSearch from '../components/AuditSearch.jsx';

export default function AuditLog() {
  return (
    <>
      <h2>감사 로그</h2>
      <p className="sub">중앙·법인의 모든 변경 기록입니다. 조건으로 찾고 CSV 로 내보낼 수 있습니다.</p>
      <Card>
        <AuditSearch base="/api/audit" showCorp />
      </Card>
    </>
  );
}
