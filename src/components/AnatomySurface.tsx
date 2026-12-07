import React from 'react';
import type { Joints, Pt, View } from '../lib/bodyModel';

export type AnatomyModel = 'male' | 'female';
type Part = 'thigh' | 'calf' | 'upperArm' | 'forearm';
export interface SurfaceSegment {
  a: Pt;
  b: Pt;
  part: Part;
}

const ref = (id: string, key: string) => `url(#${id}-${key})`;

export function AnatomyLighting({ id }: { id: string }) {
  return (
    <defs>
      <linearGradient id={id + '-skin'}>
        <stop stopColor="#704633" />
        <stop offset=".16" stopColor="#ac7656" />
        <stop offset=".34" stopColor="#e0b092" />
        <stop offset=".53" stopColor="#f4c7a6" />
        <stop offset=".72" stopColor="#c78e6a" />
        <stop offset=".9" stopColor="#8b5744" />
        <stop offset="1" stopColor="#57372c" />
      </linearGradient>
      <radialGradient id={id + '-light'} cx=".39" cy=".36">
        <stop stopColor="#ffe4c5" stopOpacity=".88" />
        <stop offset=".6" stopColor="#f3bc93" stopOpacity=".34" />
        <stop offset="1" stopColor="#e2aa8c" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={id + '-shade'}>
        <stop stopColor="#5c2d20" stopOpacity=".66" />
        <stop offset="1" stopColor="#6d3927" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={id + '-fabric'}>
        <stop stopColor="#101116" />
        <stop offset=".21" stopColor="#292a30" />
        <stop offset=".43" stopColor="#41434c" />
        <stop offset=".62" stopColor="#26292f" />
        <stop offset="1" stopColor="#111218" />
      </linearGradient>
      <linearGradient id={id + '-hair'} x2=".85" y2=".75">
        <stop stopColor="#715347" />
        <stop offset=".48" stopColor="#362523" />
        <stop offset="1" stopColor="#180f15" />
      </linearGradient>
      <radialGradient id={id + '-floor'}>
        <stop stopColor="#ffcc47" stopOpacity=".54" />
        <stop offset=".6" stopColor="#ae7d24" stopOpacity=".16" />
        <stop offset="1" stopColor="#41301b" stopOpacity="0" />
      </radialGradient>
      <pattern id={id + '-grid'} width="24" height="24" patternUnits="userSpaceOnUse">
        <path d="M24 0H0V24" fill="none" stroke="#e4edff" strokeOpacity=".105" strokeWidth=".65" />
      </pattern>
    </defs>
  );
}

export function AnatomyBackdrop({ id, center = 150, floor }: {
  id: string;
  center?: number;
  floor: number;
}) {
  return (
    <g aria-hidden="true" pointerEvents="none">
      <g fill="none" stroke="#dae2ef" strokeWidth=".7">
        <circle cx="150" cy="214" r="95" opacity=".14" />
        <circle cx="150" cy="214" r="120" opacity=".14" />
        <circle cx="150" cy="214" r="145" opacity=".10" />
      </g>
      <rect x="-140" y={floor - 23} width="580" height="48" fill={ref(id, 'grid')} />
      <ellipse cx={center} cy={floor} rx="104" ry="15" fill={ref(id, 'floor')} />
      <ellipse cx={center} cy={floor} rx="70" ry="8" fill="none" stroke="#ffce3c" strokeOpacity=".8" />
      <ellipse cx={center} cy={floor} rx="86" ry="11" fill="none" stroke="#ffce3c" strokeOpacity=".23" />
    </g>
  );
}

/** Painted surfaces receive the same attachments as the geometry, even in projected poses. */
export function LimbSurface({ id, d, segment, model }: {
  id: string;
  d: string;
  segment: SurfaceSegment;
  model: AnatomyModel;
}) {
  const { a, b, part } = segment;
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const rotation = length < 1e-4 ? 0 : Math.atan2(a[0] - b[0], b[1] - a[1]) * 180 / Math.PI;
  const width = part === 'thigh' ? 21 : part === 'calf' ? 14 : part === 'upperArm' ? 15 : 12;
  const muscle = part === 'calf' ? .31 : .38;
  const fabric = ref(id.split('-limb-')[0], 'fabric');
  const edge = model === 'female' ? .48 : .56;
  return (
    <g data-surface-part={part} data-attach={a.join(',')} data-end={b.join(',')}>
      <clipPath id={id + '-clip'}><path d={d} /></clipPath>
      <g clipPath={ref(id, 'clip')}>
        <g transform={`translate(${a[0]} ${a[1]}) rotate(${rotation})`}>
          <radialGradient id={id + '-form'} cx={edge} cy=".39" r=".59">
            <stop stopColor="#ffe0bd" stopOpacity=".82" />
            <stop offset=".58" stopColor="#d99c78" stopOpacity=".56" />
            <stop offset="1" stopColor="#90563e" stopOpacity="0" />
          </radialGradient>
          <ellipse cx={-width * .24} cy={length * muscle} rx={width * .72} ry={Math.max(11, length * .53)} fill={ref(id, 'form')} />
          <path d={`M${width * .49} ${length * .13} Q${width * .72} ${length * .53} ${width * .22} ${length * .92}`}
            stroke="#663d32" strokeOpacity=".38" strokeWidth="1.15" fill="none" />
          {part === 'thigh' && (
            <>
              <path d={`M-32 -28H32V${length * .42}Q0 ${length * .58} -32 ${length * .42}Z`} fill={fabric} />
              <path d={`M-31 ${length * .41} Q0 ${length * .57} 31 ${length * .41}`} fill="none" stroke="#7b7d87" strokeOpacity=".57" />
              <path d={`M${width * .83} -8L${width * .7} ${length * .46}`} stroke="#a3a2aa" strokeOpacity=".21" />
            </>
          )}
        </g>
      </g>
    </g>
  );
}

export function HeadSurface({ id, joints, view, model }: {
  id: string;
  joints: Joints;
  view: View;
  model: AnatomyModel;
}) {
  const { head, neck } = joints.p;
  const rotation = Math.atan2(head[0] - neck[0], neck[1] - head[1]) * 180 / Math.PI;
  const hair = ref(id, 'hair');
  return (
    <g transform={`translate(${head[0]} ${head[1]}) rotate(${rotation})`} pointerEvents="none">
      {view === 'front' ? <>
        <ellipse cy="-4" rx="26" ry="30" fill={ref(id, 'light')} />
        <path d={model === 'female'
          ? 'M-25 2Q-34-21-19-36Q-12-43-6-40Q-11-53 1-55Q12-55 12-40Q34-35 25 2L20-15Q4-20-4-31Q-9-21-21-14Z'
          : 'M-26 1Q-32-14-25-30Q-18-43 2-43Q22-44 27-26Q32-13 25 1L21-14Q21-24 13-27Q-3-24-16-29Q-24-21-24-6Z'} fill={hair} />
        <path d="M-23-20Q-11-35 10-35Q20-34 25-26" fill="none" stroke="#ae8060" strokeOpacity=".35" strokeWidth="1.6" />
        <path d="M-19-8Q-12-11-5-7M19-8Q12-11 5-7" fill="none" stroke="#58382d" strokeWidth="1.55" strokeLinecap="round" />
        <path d="M-18-3Q-12-6-6-3M18-3Q12-6 6-3" stroke="#422b28" strokeWidth="1.5" fill="none" />
        <circle cx="-11" cy="-3.3" r="1.25" fill="#362b27" /><circle cx="11" cy="-3.3" r="1.25" fill="#362b27" />
        <path d="M1-4Q2 3 4 8Q1 10-4 8M-8 15Q0 12 8 15M-6 17Q0 19 6 17" fill="none" stroke="#744237" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M-17 20Q0 34 17 20M-9 31L-15 44M9 31L15 44" fill="none" stroke="#663c30" strokeOpacity=".38" />
      </> : <>
        {model === 'female' && <path d="M-22-25Q-43-24-43-7Q-40 20-52 36Q-30 30-30 7Q-32-15-19-16Z" fill={hair} />}
        <ellipse cx="9" cy="0" rx="16" ry="26" fill={ref(id, 'light')} />
        <path d="M-13 20Q-34 6-28-19Q-20-45 5-42Q24-39 24-19Q15-25 12-28Q-4-21-7-12L-11 3L-9 14Z" fill={hair} />
        <path d="M-23-18Q-12-34 12-33M-25-9Q-14-23-2-26" fill="none" stroke="#aa8163" strokeOpacity=".34" strokeWidth="1.4" />
        <path d="M-2-7Q-11-10-10 0Q-8 7-3 3M13-9Q18-11 23-8M15-4Q18-5 22-4M18 10L23 10M1 22Q11 27 19 20" fill="none" stroke="#754638" strokeWidth="1.4" strokeLinecap="round" />
        <circle cx="19" cy="-4.2" r="1.4" fill="#302925" />
      </>}
    </g>
  );
}

export function TorsoSurface({ id, joints, view, model }: {
  id: string;
  joints: Joints;
  view: View;
  model: AnatomyModel;
}) {
  const { p } = joints;
  const fabric = ref(id, 'fabric');
  const light = ref(id, 'light');
  const shade = ref(id, 'shade');
  if (view === 'side') {
    const { hip, neck } = p;
    const length = Math.hypot(hip[0] - neck[0], hip[1] - neck[1]);
    const rotation = Math.atan2(neck[0] - hip[0], hip[1] - neck[1]) * 180 / Math.PI;
    return (
      <g transform={`translate(${hip[0]} ${hip[1]}) rotate(${rotation}) scale(1 ${length / 202})`}>
        <ellipse cx="15" cy="-142" rx="25" ry="38" fill={light} />
        <ellipse cx="-5" cy="-117" rx="24" ry="21" fill={shade} />
        <ellipse cx="19" cy="-81" rx="16" ry="41" fill={light} />
        <path d="M27-90Q13-107 8-133M-19-148Q-12-133-15-116" fill="none" stroke="#784432" strokeOpacity=".46" strokeWidth="1.7" />
        {model === 'female' && <path d="M-28-172Q-7-165 8-190L17-166Q33-157 44-131L37-113Q4-104-26-119Z" fill={fabric} stroke="#55545f" strokeWidth="1.5" />}
        <path d="M-47-37Q-8-45 35-36V32H-47Z" fill={fabric} />
        <path d="M-43-36Q-6-42 33-35M-43-29Q-4-35 32-29" fill="none" stroke="#92919a" strokeOpacity=".56" />
        <path d="M-20-29Q-13-1-17 25" fill="none" stroke="#81818b" strokeOpacity=".37" />
      </g>
    );
  }
  const shoulderY = (p.shL[1] + p.shR[1]) / 2;
  const hipY = (p.hipL[1] + p.hipR[1]) / 2;
  const upper = (hipY - shoulderY) / 169;
  const waistband = [p.hipR[1] - hipY - 38, p.hipL[1] - hipY - 38];
  return (
    <g transform={`translate(150 ${hipY}) scale(1 ${upper})`}>
      <path d="M-57-159Q-28-175-4-149Q-7-114-43-117Q-57-126-57-159M57-159Q28-175 4-149Q7-114 43-117Q57-126 57-159" fill={shade} />
      <ellipse cx="-27" cy="-143" rx="28" ry="26" fill={light} />
      <ellipse cx="27" cy="-143" rx="28" ry="26" fill={light} />
      <path d="M0-159V-63M-57-133Q-34-114-7-129M57-133Q34-114 7-129M-38-101Q-24-89-6-98M38-101Q24-89 6-98" fill="none" stroke="#6f3b2b" strokeOpacity=".45" strokeWidth="1.45" strokeLinecap="round" />
      {[[-106, 19], [-88, 17], [-70, 15], [-53, 12]].map(([y, w]) => (
        <React.Fragment key={y}>
          <ellipse cx={-w * .63} cy={y} rx={w * .8} ry="11" fill={light} />
          <ellipse cx={w * .63} cy={y} rx={w * .8} ry="11" fill={light} />
        </React.Fragment>
      ))}
      <ellipse cy="-49" rx="3.1" ry="2.4" fill="#713f2c" opacity=".75" />
      {model === 'female' && <>
        <path d="M-58-172L-42-176Q-27-152 0-153Q27-152 42-176L58-172Q42-141 52-125L42-105Q0-96-42-105L-52-125Q-42-141-58-172Z" fill={fabric} stroke="#625e64" strokeWidth="1.2" />
        <path d="M-53-168Q-38-146-50-128M53-168Q38-146 50-128M-42-111Q0-101 42-111" fill="none" stroke="#96969e" strokeOpacity=".65" />
      </>}
      <path d={`M-75 ${waistband[0]} Q0 -42 75 ${waistband[1]}V55H-75Z`} fill={fabric} />
      <path d={`M-69 ${waistband[0] + 4}Q0 -37 69 ${waistband[1] + 4}`} fill="none" stroke="#a2a3ae" strokeOpacity=".55" />
      <path d="M0-33Q3-14 0 17" fill="none" stroke="#8f8e98" strokeOpacity=".48" />
    </g>
  );
}
