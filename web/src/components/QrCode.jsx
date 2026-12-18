import React, { useMemo } from 'react';
import { makeQr } from '../qr.js';

/** QR 코드(SVG) — 브라우저 안에서 그린다(내용을 외부로 보내지 않는다). 너무 길면 그리지 않는다. */
export default function QrCode({ text, size = 200, title = 'QR 코드' }) {
  const q = useMemo(() => makeQr(text), [text]);
  if (!q) return null;
  const quiet = 4;
  const n = q.size + quiet * 2;
  let d = '';
  for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y][x]) d += `M${x + quiet} ${y + quiet}h1v1h-1z`;
  return (
    <svg className="qr" role="img" aria-label={title} width={size} height={size} viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges">
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}
