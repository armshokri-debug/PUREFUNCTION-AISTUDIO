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
      <linearGradient id={id + '-skin'} x1="0" x2="1" y1=".24" y2=".48">
        <stop stopColor="#50565e" />
        <stop offset=".09" stopColor="#747d87" />
        <stop offset=".29" stopColor="#b3bbc3" />
        <stop offset=".47" stopColor="#d4d9dc" />
        <stop offset=".63" stopColor="#b2bac2" />
        <stop offset=".86" stopColor="#858e98" />
        <stop offset=".96" stopColor="#a2aab0" />
        <stop offset="1" stopColor="#555d66" />
      </linearGradient>
      <radialGradient id={id + '-light'} cx=".37" cy=".29" r=".65">
        <stop stopColor="#f5f6f7" stopOpacity=".48" />
        <stop offset=".38" stopColor="#e6e9eb" stopOpacity=".32" />
        <stop offset=".79" stopColor="#c4cbd0" stopOpacity=".13" />
        <stop offset="1" stopColor="#c4cbd0" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={id + '-shade'} cx=".57" cy=".63" r=".58">
        <stop stopColor="#333b45" stopOpacity=".28" />
        <stop offset=".64" stopColor="#56616c" stopOpacity=".13" />
        <stop offset="1" stopColor="#56616c" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={id + '-rim'} x1="0" x2="1" y1=".12" y2=".63">
        <stop stopColor="#dce1e4" stopOpacity=".5" />
        <stop offset=".4" stopColor="#404952" stopOpacity="0" />
        <stop offset=".96" stopColor="#d4d8d9" stopOpacity=".37" />
      </linearGradient>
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
      <g fill="none" stroke="#dbe4ed" strokeWidth=".55">
        {[8, 15, 23, 33, 45, 59].map((distance) => (
          <path key={distance} d={`M-155 ${floor + distance - 38}H470`} opacity={.055 + distance / 850} />
        ))}
        {[-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5].map((column) => (
          <path key={column} d={`M${150 + column * 24} ${floor - 31}L${150 + column * 53} ${floor + 24}`} opacity=".135" />
        ))}
      </g>
      <ellipse cx={center} cy={floor} rx="104" ry="15" fill={ref(id, 'floor')} />
      <ellipse cx={center} cy={floor} rx="70" ry="8" fill="none" stroke="#ffce3c" strokeOpacity=".8" />
      <ellipse cx={center} cy={floor} rx="86" ry="11" fill="none" stroke="#ffce3c" strokeOpacity=".23" />
    </g>
  );
}

/** Painted surfaces receive the same attachments as the geometry, even in projected poses. */
export function LimbSurface({ id, lighting, d, segment, model }: {
  id: string;
  lighting: string;
  d: string;
  segment: SurfaceSegment;
  model: AnatomyModel;
}) {
  const { a, b, part } = segment;
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const rotation = length < 1e-4 ? 0 : Math.atan2(a[0] - b[0], b[1] - a[1]) * 180 / Math.PI;
  const width = part === 'thigh' ? 21 : part === 'calf' ? 14 : part === 'upperArm' ? 15 : 12;
  const muscle = part === 'calf' ? .31 : .38;
  const fabric = ref(lighting, 'fabric');
  const shade = ref(lighting, 'shade');
  const light = ref(lighting, 'light');
  const edge = model === 'female' ? .48 : .56;
  return (
    <g data-surface-part={part} data-attach={a.join(',')} data-end={b.join(',')}>
      <clipPath id={id + '-clip'}><path d={d} /></clipPath>
      <g clipPath={ref(id, 'clip')}>
        <g transform={`translate(${a[0]} ${a[1]}) rotate(${rotation})`}>
          <linearGradient id={id + '-form'} gradientUnits="userSpaceOnUse" x1={-width * 1.2} x2={width * 1.25} y1="0" y2="0">
            <stop stopColor="#656e79" />
            <stop offset=".26" stopColor="#9fa9b3" />
            <stop offset={edge} stopColor="#cbd2d8" />
            <stop offset=".81" stopColor="#909aa4" />
            <stop offset="1" stopColor="#646e79" />
          </linearGradient>
          <rect x="-85" y="-35" width="170" height={length + 110} fill={ref(id, 'form')} />
          <ellipse cx={width * .53} cy={length * .53} rx={width * .48} ry={Math.max(9, length * .53)} fill={shade} />
          <ellipse cx={-width * .25} cy={length * muscle} rx={width * .8} ry={Math.max(11, length * .46)} fill={light} />
          <ellipse cx={width * .17} cy={length * .83} rx={width * .48} ry={Math.max(6, length * .18)} fill={light} opacity=".53" />
          <path d={`M${width * .52} ${length * .13} Q${width * .79} ${length * .48} ${width * .29} ${length * .88}`}
            stroke="#56616d" strokeOpacity=".09" strokeWidth=".84" fill="none" />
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

/** Featureless clinical sculpture: smooth head, no drawn eyes, mouth or hair. */
export function HeadSurface({ id, joints, view }: {
  id: string;
  joints: Joints;
  view: View;
  model: AnatomyModel;
}) {
  const { head, neck } = joints.p;
  const rotation = Math.atan2(head[0] - neck[0], neck[1] - head[1]) * 180 / Math.PI;
  return (
    <g data-clinical-head="" transform={`translate(${head[0]} ${head[1]}) rotate(${rotation})`} pointerEvents="none">
      <ellipse cx={view === 'side' ? 5 : -5} cy="-12" rx="27" ry="40" fill={ref(id, 'light')} />
      <ellipse cx={view === 'side' ? -14 : 14} cy="17" rx="19" ry="31" fill={ref(id, 'shade')} opacity=".58" />
      <ellipse cx="-5" cy="40" rx="22" ry="18" fill={ref(id, 'light')} opacity=".25" />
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
        <path d="M27-90Q13-107 8-133M-19-148Q-12-133-15-116" fill="none" stroke="#68737d" strokeOpacity=".18" strokeWidth="1.7" />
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
      <path d="M-57-159Q-28-175-4-149Q-7-114-43-117Q-57-126-57-159M57-159Q28-175 4-149Q7-114 43-117Q57-126 57-159" fill={shade} opacity=".35" />
      <ellipse cx="-27" cy="-143" rx="28" ry="26" fill={light} />
      <ellipse cx="27" cy="-143" rx="28" ry="26" fill={light} />
      <path d="M-59-158Q-30-169-8-160M59-158Q30-169 8-160" fill="none" stroke="#e9edf0" strokeOpacity=".22" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M0-154V-74M-57-133Q-34-114-7-129M57-133Q34-114 7-129" fill="none" stroke="#58646e" strokeOpacity=".18" strokeWidth="1.1" strokeLinecap="round" />
      <ellipse cx="-34" cy="-90" rx="14" ry="49" fill={shade} />
      <ellipse cx="34" cy="-90" rx="14" ry="49" fill={shade} />
      {(model === 'male' ? [[-103, 19], [-84, 16], [-64, 13]] : [[-87, 16], [-65, 12]]).map(([y, w]) => (
        <React.Fragment key={y}>
          <ellipse cx={-w * .63} cy={y} rx={w * .8} ry="13" fill={light} opacity=".27" />
          <ellipse cx={w * .63} cy={y} rx={w * .8} ry="13" fill={light} opacity=".64" />
        </React.Fragment>
      ))}
      <ellipse cy="-49" rx="1.8" ry="1.5" fill="#5f6b77" opacity=".36" />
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
