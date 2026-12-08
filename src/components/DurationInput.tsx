import React, { useEffect, useState } from 'react';
import { parseReps } from '../lib/workouts';

export function DurationInput({ label, value, onChange }: {
  label: string;
  value?: number | null;
  onChange: (seconds: number | null) => void;
}) {
  const format = (seconds?: number | null) => seconds == null ? '' : `${seconds}s`;
  const [text, setText] = useState(format(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => { setText(format(value)); setInvalid(false); }, [value]);

  const commit = () => {
    const input = text.trim();
    if (input === format(value)) return;
    if (!input) { onChange(null); setInvalid(false); return; }
    const result = parseReps(/^\d+(?:\.\d+)?$/.test(input) ? `${input}s` : input);
    if (result.kind !== 'time' || result.min > 86400) { setInvalid(true); return; }
    setInvalid(false);
    setText(format(result.min));
    onChange(result.min);
  };

  return <label className="min-w-0 flex-1 text-xs text-gray-600">
    {label.replace(/^Set \d+ /, '')}
    <input className="block min-h-11 w-full rounded-lg border px-2 text-base" aria-label={label}
      aria-invalid={invalid} value={text} placeholder="45s or 1 min" onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
      onChange={e => setText(e.target.value)} />
    {invalid && <span role="alert">Enter seconds or minutes, up to 24 hours.</span>}
  </label>;
}
