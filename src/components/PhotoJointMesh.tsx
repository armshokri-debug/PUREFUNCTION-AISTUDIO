import React from 'react';
import { type Pt } from '../lib/bodyModel';

type Triangle = [Pt, Pt, Pt];

function affine(from: Triangle, to: Triangle) {
  const [a, b, c] = from;
  const [A, B, C] = to;
  const [ux, uy] = [b[0] - a[0], b[1] - a[1]];
  const [vx, vy] = [c[0] - a[0], c[1] - a[1]];
  const det = ux * vy - uy * vx;
  const row = (i: 0 | 1) => {
    const u = B[i] - A[i], v = C[i] - A[i];
    const x = (u * vy - v * uy) / det;
    const y = (v * ux - u * vx) / det;
    return [x, y, A[i] - x * a[0] - y * a[1]];
  };
  const [xx, xy, x] = row(0), [yx, yy, y] = row(1);
  return `matrix(${xx} ${yx} ${xy} ${yy} ${x} ${y})`;
}

function clip(triangle: Triangle) {
  const center: Pt = [triangle.reduce((sum, p) => sum + p[0], 0) / 3,
    triangle.reduce((sum, p) => sum + p[1], 0) / 3];
  // The subpixel overlap covers antialiased triangle boundaries.
  return triangle.map(([x, y]) => {
    const radius = Math.max(1, Math.hypot(x - center[0], y - center[1]));
    return `${x + (x - center[0]) * .35 / radius},${y + (y - center[1]) * .35 / radius}`;
  }).join(' ');
}

export function PhotoJointMesh({ id, a, b, width, height, entry, exit, children }: {
  id: string;
  a: Pt;
  b: Pt;
  width: number;
  height: number;
  entry: number;
  exit: number;
  children: React.ReactNode;
}) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(dx, dy);
  const [ux, uy] = [dx / len, dy / len];
  const corners: Pt[] = [[0, 0], [width, 0], [0, height], [width, height]];
  const along = corners.map(([x, y]) => (x - a[0]) * ux + (y - a[1]) * uy);
  const across = corners.map(([x, y]) => (y - a[1]) * ux - (x - a[0]) * uy);
  const low = Math.min(...along), high = Math.max(...along);
  const left = Math.min(...across), right = Math.max(...across);
  const band = Math.min(20, len / 3);
  const stops = [low, 0, band, len - band, len, high]
    .filter((v, i, all) => v >= low && v <= high && all.indexOf(v) === i).sort((a, b) => a - b);
  const point = (t: number, s: number): Pt => [a[0] + t * ux - s * uy, a[1] + t * uy + s * ux];
  const target = (t: number, s: number): Pt => {
    const weight = (distance: number) => Math.max(0, 1 - Math.abs(distance) / band);
    // Keep the bone axis and its anchors fixed. The surface on either side
    // shears in opposite directions and the bend tapers into the rigid span.
    const shear = (entry * weight(t) - exit * weight(t - len)) * s;
    return point(t + shear, s);
  };
  const strips = stops.slice(1).map((hi, i) => {
    const lo = stops[i];
    return [[lo, left], [hi, left], [hi, right], [lo, right]] as Pt[];
  });
  return <g>
    <defs><g id={`${id}-texture`}>{children}</g></defs>
    {strips.flatMap((quad, index) => [[0, 1, 2], [0, 2, 3]].map((triangle, half) => {
      const corners = triangle.map(i => quad[i]) as Triangle;
      const from = corners.map(([t, s]) => point(t, s)) as Triangle;
      const to = corners.map(([t, s]) => target(t, s)) as Triangle;
      const key = `${id}-${index}-${half}`;
      return <g key={key} clipPath={`url(#${key})`}>
        <clipPath id={key}><polygon points={clip(to)} /></clipPath>
        <use href={`#${id}-texture`} transform={affine(from, to)} />
      </g>;
    }))}
  </g>;
}
