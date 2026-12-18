import React from 'react';

/** 화면 위쪽 경로 — [{ text, href? }] 마지막 항목은 현재 위치. */
export function Crumbs({ items }) {
  return (
    <nav className="crumbs" aria-label="경로">
      {items.map((it, i) => (
        <React.Fragment key={i}>
          {i > 0 && <span className="sep">›</span>}
          {it.href && i < items.length - 1 ? <a href={it.href}>{it.text}</a> : <span className="here">{it.text}</span>}
        </React.Fragment>
      ))}
    </nav>
  );
}

/** 탭 — tabs: [[key, title, count?]] */
export function Tabs({ tabs, value, onChange }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([k, title, count]) => (
        <button key={k} role="tab" aria-selected={value === k} className={value === k ? 'on' : ''} onClick={() => onChange(k)}>
          {title}{count != null && <span className="count">{count}</span>}
        </button>
      ))}
    </div>
  );
}
