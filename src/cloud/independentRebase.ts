import { isVersionConflictCode } from './versionConflict';

// Compare JSON values, not insertion order. Arrays are indivisible: array
// positions, set IDs, deletion and reordering are domain operations, not
// independent fields. Never guess how to merge concurrent array edits.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}
const missing = Symbol('missing');
type Node = unknown;
const object = (v: Node): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const equal = (a: Node, b: Node): boolean =>
  a === missing || b === missing ? a === b : canonicalJson(a) === canonicalJson(b);
const get = (o: Record<string, unknown>, k: string): Node =>
  Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined ? o[k] : missing;
type Merge = { ok: true; value: Node } | { ok: false };
function mergeNode(base: Node, local: Node, remote: Node): Merge {
  if (equal(local, remote)) return { ok: true, value: local };
  if (equal(base, local)) return { ok: true, value: remote };
  if (equal(base, remote)) return { ok: true, value: local };
  if (!object(base) || !object(local) || !object(remote)) return { ok: false };
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  const entries: [string, unknown][] = [];
  for (const k of keys) {
    const child = mergeNode(get(base, k), get(local, k), get(remote, k));
    if (!child.ok) return child;
    if (child.value !== missing) entries.push([k, child.value]);
  }
  // fromEntries safely preserves own JSON keys without __proto__ setters.
  return { ok: true, value: Object.fromEntries(entries) };
}
export function mergeIndependentJson<T>(base: T, local: T, remote: T):
  { ok: true; value: T } | { ok: false } {
  const result = mergeNode(base, local, remote);
  return result.ok ? { ok: true, value: result.value as T } : result;
}

export type VersionedRow = { id: string };
export type VersionedSnapshot<T> = { row: T; version: string };
export type VersionedTransport<T> = {
  read: () => Promise<VersionedSnapshot<T> | null>;
  write: (row: T, expected: string) => Promise<string | null>;
  active: () => void;
};
const conflict = () => ({ code: '40001', message: 'A record changed on another device; conflicting edits are preserved locally.' });
function checkSnapshot<T extends VersionedRow>(snapshot: VersionedSnapshot<T> | null, id: string) {
  if (!snapshot || snapshot.row.id !== id || typeof snapshot.version !== 'string' || !snapshot.version) throw conflict();
  return snapshot;
}

/**
 * CAS first. On a confirmed stale version, re-read with the current RLS
 * session, merge only independent JSON fields, then CAS once against the
 * freshly observed version. Never retry permission/unique errors or missing
 * rows, and never retry indefinitely. Readback equality handles a previously
 * committed intent without another write.
 */
export async function saveWithIndependentRebase<T extends VersionedRow>(
  base: T, desired: T, version: string, transport: VersionedTransport<T>
): Promise<VersionedSnapshot<T>> {
  if (base.id !== desired.id || !version) throw conflict();
  const attempt = async (row: T, expected: string) => {
    transport.active();
    try {
      const confirmed = await transport.write(row, expected);
      transport.active();
      return confirmed;
    } catch (error) {
      transport.active();
      if (isVersionConflictCode((error as {code?: unknown})?.code)) return null;
      throw error;
    }
  };
  const first = await attempt(desired, version);
  if (first) return { row: desired, version: first };
  transport.active();
  const fresh = checkSnapshot(await transport.read(), desired.id);
  transport.active();
  // A stale event may return the same version; do not loop or retry blindly.
  const merged = mergeIndependentJson(base, desired, fresh.row);
  if (!merged.ok || merged.value.id !== desired.id) throw conflict();
  if (equal(merged.value, fresh.row)) return fresh;
  if (fresh.version === version) throw conflict();
  const second = await attempt(merged.value, fresh.version);
  if (!second) throw conflict();
  return { row: merged.value, version: second };
}
