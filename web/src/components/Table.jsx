import React, { useMemo, useState } from 'react';

/**
 * 머리글 클릭 정렬 표. columns: [{ key, title, render?(row), sort?(row) → 값, nosort? }]
 * 빈 값(null·''·'—')은 정렬 방향과 무관하게 항상 뒤로 보낸다.
 */
export default function Table({ columns, rows, empty = '항목이 없습니다.', rowKey = (r) => r.id, limit = 0 }) {
  const [sort, setSort] = useState({ key: null, dir: 1 });
  const [shown, setShown] = useState(limit);
  const sorted = useMemo(() => {
    if (!sort.key) return rows;
    const col = columns.find((c) => c.key === sort.key);
    const val = (r) => (col.sort ? col.sort(r) : r[col.key]);
    const blank = (v) => v === null || v === undefined || v === '' || v === '—';
    return [...rows].sort((a, b) => {
      const x = val(a); const y = val(b);
      if (blank(x) || blank(y)) return blank(x) === blank(y) ? 0 : blank(x) ? 1 : -1;
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * sort.dir;
      return String(x).localeCompare(String(y), 'ko') * sort.dir;
    });
  }, [rows, columns, sort]);
  const click = (c) => {
    if (c.nosort) return;
    setSort((s) => (s.key === c.key ? { key: c.key, dir: -s.dir } : { key: c.key, dir: 1 }));
  };
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} onClick={() => click(c)} className={c.nosort ? '' : 'sortable'}>
                {c.title}{sort.key === c.key ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.length === 0 && <tr><td colSpan={columns.length} className="empty">{empty}</td></tr>}
          {(limit ? sorted.slice(0, shown) : sorted).map((r) => (
            <tr key={rowKey(r)}>
              {columns.map((c) => <td key={c.key}>{c.render ? c.render(r) : (r[c.key] === '' || r[c.key] == null ? '—' : r[c.key])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {limit > 0 && sorted.length > shown && (
        <div className="more">
          {sorted.length}행 중 {shown}행 표시(정렬은 전체 기준) <button onClick={() => setShown(shown + limit)}>{limit}행 더 보기</button>
        </div>
      )}
    </div>
  );
}
