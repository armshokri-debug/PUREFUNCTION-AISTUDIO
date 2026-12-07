import React from 'react';
import { type View } from '../lib/bodyModel';
import { type AnatomyModel } from './AnatomySurface';

// In local head-plate coordinates. The existing hair, ears and lower neck are
// visible around the clinical face, which moves with the same rigid head plate.
const artwork = {
  'male-front': {
    face: 'M7 18 Q12 12 24 13 Q36 12 41 18 Q43 27 43 41 C43 52 38 59 32 62 Q23 65 16 60 C10 56 7 50 6 42 Q6 27 7 18 Z',
    nose: 'M24 28 Q27 28 27 34 L30 41 Q30 44 26 45 Q23 45 21 43 Q25 40 24 28 Z',
    glow: [19, 28, 36],
    colors: ['#e0c3aa', '#bb9579', '#876753'],
  },
  'female-front': {
    face: 'M8 24 Q13 16 24 16 Q35 16 40 24 Q43 33 42 44 C41 56 35 64 29 67 Q23 70 17 65 C10 61 6 52 6 43 Q6 30 8 24 Z',
    nose: 'M23 33 Q26 33 26 39 L29 46 Q28 49 25 49 Q22 49 21 47 Q24 44 23 33 Z',
    glow: [17, 31, 35],
    colors: ['#e6c6ab', '#c19c80', '#94735e'],
  },
  'male-side': {
    face: 'M34 18 Q42 14 47 15 C49 19 48 24 50 27 L55 33 Q56 35 53 36 L51 36 Q53 41 54 47 C55 51 51 54 47 54 Q38 54 32 49 L29 40 Q35 39 32 32 Z',
    nose: 'M47 25 Q49 29 53 33 Q54 35 51 36 Q48 35 46 34 Q48 33 47 25 Z',
    glow: [46, 26, 30],
    colors: ['#e2c4a8', '#bf9779', '#8e6d55'],
  },
  'female-side': {
    face: 'M45 22 Q49 14 58 14 Q63 15 64 23 C64 28 67 31 69 35 Q70 37 66 38 L65 39 Q68 44 67 49 Q67 54 61 55 Q53 55 47 51 L43 42 Q47 39 44 32 Z',
    nose: 'M63 27 Q64 32 68 35 Q68 37 65 38 Q62 37 61 36 Q64 35 63 27 Z',
    glow: [60, 25, 30],
    colors: ['#e9cbb0', '#c8a287', '#98765f'],
  },
};

export function ClinicalFace({ id, model, view, width, height, children }: {
  id: string;
  model: AnatomyModel;
  view: View;
  width: number;
  height: number;
  children: React.ReactNode;
}) {
  const { face, nose, glow: [cx, cy, r], colors } = artwork[`${model}-${view}`];
  return <g>
    <defs>
      <filter id={`${id}-soft-edge`} x="-15%" y="-15%" width="130%" height="130%">
        <feGaussianBlur stdDeviation="1.45" />
      </filter>
      <mask id={`${id}-face-blend`} maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
        <path d={face} fill="white" filter={`url(#${id}-soft-edge)`} />
      </mask>
      <linearGradient id={`${id}-neck-fade`} gradientUnits="userSpaceOnUse"
        x1={0} x2={0} y1={height - 13} y2={height}>
        <stop stopColor="white" />
        <stop offset="1" stopColor="white" stopOpacity="0" />
      </linearGradient>
      <mask id={`${id}-neck-blend`} maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
        <rect width={width} height={height} fill={`url(#${id}-neck-fade)`} />
      </mask>
      <radialGradient id={`${id}-skin`} gradientUnits="userSpaceOnUse" cx={cx} cy={cy} r={r}>
        <stop stopColor={colors[0]} />
        <stop offset=".67" stopColor={colors[1]} />
        <stop offset="1" stopColor={colors[2]} />
      </radialGradient>
      <linearGradient id={`${id}-nose`} x1="0%" x2="95%" y1="20%" y2="65%">
        <stop stopColor={colors[0]} stopOpacity="0" />
        <stop offset=".55" stopColor={colors[0]} stopOpacity=".5" />
        <stop offset="1" stopColor={colors[2]} stopOpacity=".23" />
      </linearGradient>
    </defs>
    <g mask={`url(#${id}-neck-blend)`}>{children}</g>
    <rect width={width} height={height} fill={`url(#${id}-skin)`} mask={`url(#${id}-face-blend)`} />
    <path d={nose} fill={`url(#${id}-nose)`} opacity=".55" />
  </g>;
}
