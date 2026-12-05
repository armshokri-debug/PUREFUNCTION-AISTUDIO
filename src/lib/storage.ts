import { useEffect, useState } from 'react';
import { reportFailure } from './monitoring';

/** useState that survives a page reload (localStorage). Falls back silently when storage is unavailable. */
export function usePersistentState<T>(key: string, initial: () => T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw) return JSON.parse(raw) as T;
    } catch {
      // Private mode or a corrupted value: a machine code only, never the content.
      reportFailure({ category: 'storage', code: 'read-failed' });
    }
    return initial();
  });

  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Quota exceeded or storage unavailable: recorded once, saving still continues.
      reportFailure({ category: 'storage', code: 'write-failed' });
    }
  }, [key, value]);

  return [value, setValue] as const;
}
