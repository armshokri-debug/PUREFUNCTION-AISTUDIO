import React from 'react';

export type AnatomyModel = 'male' | 'female';
const ref = (id: string, key: string) => `url(#${id}-${key})`;

export function AnatomyLighting({ id }: { id: string }) {
  return (
    <defs>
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
