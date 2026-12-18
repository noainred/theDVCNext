// 컴퓨팅 화면들(가상화·물리 서버·서비스)이 함께 쓰는 것.
import { useEffect, useRef, useState } from 'react';
import { get } from '../api.js';

export const TONE_LABEL = { ok: '정상', warn: '주의', bad: '경보(빨강)', off: '꺼짐' };
export const STATE_LABEL = { up: '응답', down: '장애', stale: '보고 끊김', unknown: '알 수 없음', unreported: '미보고' };
export const n0 = (v) => (v === null || v === undefined ? '—' : v.toLocaleString('ko-KR'));
export const pctText = (v) => (v === null || v === undefined ? '—' : `${v}%`);
export const gb = (mb) => (mb === null || mb === undefined ? '—' : `${Math.round(mb / 1024)}GB`);

/** 늦게 온 이전 응답은 버린다. reload() 로 다시 읽는다. */
export function useLoad(url) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!url) { setData(null); return; }
    const my = ++seq.current;
    setError(null);
    get(url).then((d) => { if (my === seq.current) setData(d); }, (e) => { if (my === seq.current) setError(e); });
  }, [url, tick]);
  return [data, error, () => setTick((x) => x + 1)];
}

export const q = (o) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== '' && v !== null && v !== undefined) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

// 좁은 화면에서는 옆 패널이 맨 아래로 내려가므로, 칸을 누르면 패널이 보이게 내려 준다(넓은 화면은 패널이 따라 내려온다 — sticky).
export function useReveal(key) {
  const ref = useRef(null);
  useEffect(() => {
    if (key === null || key === undefined || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    if (r.top > window.innerHeight - 80 || r.bottom < 0) ref.current.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [key]);
  return ref;
}
