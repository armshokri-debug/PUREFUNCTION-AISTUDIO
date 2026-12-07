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
        <stop stopColor="#52382f" />
        <stop offset=".09" stopColor="#8c6355" />
        <stop offset=".29" stopColor="#cc9c85" />
        <stop offset=".47" stopColor="#e9bea5" />
        <stop offset=".63" stopColor="#c49177" />
        <stop offset=".86" stopColor="#8a5948" />
        <stop offset=".96" stopColor="#9b7463" />
        <stop offset="1" stopColor="#513b36" />
      </linearGradient>
      <radialGradient id={id + '-light'} cx=".37" cy=".29" r=".65">
        <stop stopColor="#feebd7" stopOpacity=".78" />
        <stop offset=".38" stopColor="#f4cbb0" stopOpacity=".52" />
        <stop offset=".79" stopColor="#e7ae94" stopOpacity=".13" />
        <stop offset="1" stopColor="#df9c7e" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={id + '-shade'} cx=".57" cy=".63" r=".58">
        <stop stopColor="#422a27" stopOpacity=".58" />
        <stop offset=".64" stopColor="#734537" stopOpacity=".25" />
        <stop offset="1" stopColor="#734537" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={id + '-rim'} x1="0" x2="1" y1=".12" y2=".63">
        <stop stopColor="#c6a99a" stopOpacity=".5" />
        <stop offset=".4" stopColor="#443036" stopOpacity="0" />
        <stop offset=".96" stopColor="#d0a589" stopOpacity=".37" />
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
            <stop stopColor="#795043" />
            <stop offset=".26" stopColor="#b18572" />
            <stop offset={edge} stopColor="#dab39c" />
            <stop offset=".81" stopColor="#966450" />
            <stop offset="1" stopColor="#704b41" />
          </linearGradient>
          <rect x="-85" y="-35" width="170" height={length + 110} fill={ref(id, 'form')} />
          <ellipse cx={width * .53} cy={length * .53} rx={width * .48} ry={Math.max(9, length * .53)} fill={shade} />
          <ellipse cx={-width * .25} cy={length * muscle} rx={width * .8} ry={Math.max(11, length * .46)} fill={light} />
          <ellipse cx={width * .17} cy={length * .83} rx={width * .48} ry={Math.max(6, length * .18)} fill={light} opacity=".53" />
          <path d={`M${width * .52} ${length * .13} Q${width * .79} ${length * .48} ${width * .29} ${length * .88}`}
            stroke="#714b42" strokeOpacity=".20" strokeWidth=".84" fill="none" />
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
  const shade = ref(id, 'shade');
  const light = ref(id, 'light');
  return (
    <g transform={`translate(${head[0]} ${head[1]}) rotate(${rotation})`} pointerEvents="none">
      {view === 'front' ? <>
        <ellipse cy="-11" rx="22" ry="21" fill={light} />
        <ellipse cx="-18" cy="8" rx="10" ry="17" fill={shade} />
        <ellipse cx="17" cy="8" rx="11" ry="18" fill={shade} />
        <ellipse cy="28" rx="17" ry="9" fill={shade} opacity=".64" />
        <ellipse cx="-15" cy="5" rx="9" ry="7" fill={light} />
        <ellipse cx="13" cy="4" rx="8" ry="6" fill={light} />
        <ellipse cx="-2" cy="4" rx="4" ry="10" fill={light} />
        <path d={model === 'female'
          ? 'M-25 2Q-34-21-19-36Q-12-43-6-40Q-11-53 1-55Q12-55 12-40Q34-35 25 2L20-15Q4-20-4-31Q-9-21-21-14Z'
          : 'M-26 1Q-32-14-25-30Q-18-43 2-43Q22-44 27-26Q32-13 25 1L21-14Q21-24 13-27Q-3-24-16-29Q-24-21-24-6Z'} fill={hair} />
        <path d="M-23-20Q-11-35 10-35Q20-34 25-26" fill="none" stroke="#ae8060" strokeOpacity=".35" strokeWidth="1.6" />
        <path d="M-19-8Q-12-11-5-7M19-8Q12-11 5-7" fill="none" stroke="#58382d" strokeWidth="1.55" strokeLinecap="round" />
        <path d="M-17-2Q-12-5-7-2Q-12 .5-17-2M17-2Q12-5 7-2Q12 .5 17-2" stroke="#584035" strokeWidth=".8" fill="#dfc5b7" />
        <circle cx="-12" cy="-2.7" r="1.4" fill="#423630" /><circle cx="12" cy="-2.7" r="1.4" fill="#423630" />
        <path d="M-6 14Q0 11 7 14Q0 19-6 14" fill="#976052" opacity=".8" />
        <path d="M1-4Q2 3 4 8Q1 10-4 8M-8 15Q0 12 8 15M-6 17Q0 19 6 17" fill="none" stroke="#744237" strokeWidth=".8" strokeLinecap="round" />
        <path d="M-17 20Q0 34 17 20M-9 31L-15 44M9 31L15 44" fill="none" stroke="#663c30" strokeOpacity=".27" />
        {model === 'male' && <path d="M-20 8Q-15 23 0 25Q15 23 20 8Q21 27 0 31Q-21 27-20 8Z" fill={shade} opacity=".63" />}
      </> : <>
        {model === 'female' && <path d="M-22-25Q-43-24-43-7Q-40 20-52 36Q-30 30-30 7Q-32-15-19-16Z" fill={hair} />}
        <ellipse cx="9" cy="-3" rx="14" ry="24" fill={light} />
        <ellipse cx="0" cy="18" rx="13" ry="18" fill={shade} />
        <ellipse cx="6" cy="9" rx="11" ry="7" fill={light} />
        <path d="M-13 20Q-34 6-28-19Q-20-45 5-42Q24-39 24-19Q15-25 12-28Q-4-21-7-12L-11 3L-9 14Z" fill={hair} />
        <path d="M-23-18Q-12-34 12-33M-25-9Q-14-23-2-26" fill="none" stroke="#aa8163" strokeOpacity=".34" strokeWidth="1.4" />
        <path d="M-2-7Q-11-10-10 0Q-8 7-3 3M13-9Q18-11 23-8M15-4Q18-5 22-4M18 10L23 10M1 22Q11 27 19 20" fill="none" stroke="#754638" strokeWidth=".9" strokeLinecap="round" />
        <circle cx="19" cy="-4.2" r="1.13" fill="#302925" />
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
      <path d="M-59-158Q-30-169-8-160M59-158Q30-169 8-160" fill="none" stroke="#fce2cf" strokeOpacity=".47" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M0-154V-74M-57-133Q-34-114-7-129M57-133Q34-114 7-129" fill="none" stroke="#65433a" strokeOpacity=".31" strokeWidth="1.1" strokeLinecap="round" />
      <ellipse cx="-34" cy="-90" rx="14" ry="49" fill={shade} />
      <ellipse cx="34" cy="-90" rx="14" ry="49" fill={shade} />
      {(model === 'male' ? [[-103, 19], [-84, 16], [-64, 13]] : [[-87, 16], [-65, 12]]).map(([y, w]) => (
        <React.Fragment key={y}>
          <ellipse cx={-w * .63} cy={y} rx={w * .8} ry="13" fill={light} opacity=".64" />
          <ellipse cx={w * .63} cy={y} rx={w * .8} ry="13" fill={light} opacity=".64" />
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
