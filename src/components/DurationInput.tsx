import React, { useEffect, useRef, useState } from 'react';
import { parseReps } from '../lib/workouts';

export function DurationInput({ label, value, onChange }: {
  label: string;
  value?: number | null;
  onChange: (seconds: number | null) => void;
}) {
  const format = (seconds?: number | null) => seconds == null ? '' : `${seconds}s`;
  const [text, setText] = useState(format(value));
  const textRef = useRef(text);
  const [invalid, setInvalid] = useState(false);
  const updateText = (next: string) => { textRef.current = next; setText(next); };
  useEffect(() => { const next = format(value); textRef.current = next; setText(next); setInvalid(false); }, [value]);

  // Read the latest typed value synchronously so a blur that arrives before
  // React commits the change still saves the duration (notably in WebKit).
  const commit = () => {
    const input = textRef.current.trim();
    if (input === format(value)) return;
    if (!input) { onChange(null); setInvalid(false); return; }
    const result = parseReps(/^\d+(?:\.\d+)?$/.test(input) ? `${input}s` : input);
    if (result.kind !== 'time' || result.min > 86400) { setInvalid(true); return; }
    setInvalid(false);
    updateText(format(result.min));
    onChange(result.min);
  };

  return <label className="min-w-0 flex-1 text-xs text-gray-600">
    {label.replace(/^Set \d+ /, '')}
    <input className="block min-h-11 w-full rounded-lg border px-2 text-base" aria-label={label}
      aria-invalid={invalid} value={text} placeholder="45s or 1 min" onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
      onChange={e => updateText(e.target.value)} />
    {invalid && <span role="alert">Enter seconds or minutes, up to 24 hours.</span>}
  </label>;
}
