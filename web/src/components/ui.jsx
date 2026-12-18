import React from 'react';

export function ErrorBox({ error }) {
  if (!error) return null;
  const msg = error.status === 403
    ? `권한이 없습니다. ${error.body?.message || ''}`
    : error.status === 404 ? '대상을 찾을 수 없거나 볼 수 있는 범위 밖입니다.' : error.message;
  return <div className="error">{msg}</div>;
}

export function Field({ label, children }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export function Card({ title, actions, children }) {
  return (
    <section className="card">
      {(title || actions) && <header><h3>{title}</h3><div className="actions">{actions}</div></header>}
      {children}
    </section>
  );
}

export function Stat({ label, value, tone }) {
  return <div className={`stat ${tone || ''}`}><div className="v">{value}</div><div className="l">{label}</div></div>;
}
