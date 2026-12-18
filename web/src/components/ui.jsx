import React from 'react';

export function ErrorBox({ error }) {
  if (!error) return null;
  const msg = error.status === 403
    ? `권한이 없습니다. ${error.body?.message || ''}`
    : error.status === 404 ? '대상을 찾을 수 없거나 볼 수 있는 범위 밖입니다.' : error.message;
  return <div className="error">{msg}</div>;
}

/** 입력 하나의 이름표. 체크 상자 묶음처럼 입력이 여럿이면 group — label 안에 label 을 넣으면 이름표를 누를 때 첫 상자가 바뀐다. */
export function Field({ label, children, group = false }) {
  if (group) return <div className="field" role="group" aria-label={typeof label === 'string' ? label : undefined}><span>{label}</span>{children}</div>;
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
