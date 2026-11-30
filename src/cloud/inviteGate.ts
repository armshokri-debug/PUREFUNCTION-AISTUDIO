// Store only a local UI gate, never the signed invite token or password.
// Session storage prevents an unfinished invite from blocking unrelated tabs.
export const INVITE_PENDING_KEY = 'pf.auth.invite.pending.v1';
type GateStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
function store(): GateStorage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; }
  catch { return null; }
}
export function hasPendingInvite(storage: GateStorage | null = store()): boolean {
  try { return storage?.getItem(INVITE_PENDING_KEY) === '1'; }
  catch { return false; }
}
export function markPendingInvite(storage: GateStorage | null = store()): void {
  try { storage?.setItem(INVITE_PENDING_KEY, '1'); }
  catch { /* UI state is also kept in memory. */ }
}
const COACH_INVITE_KEY = 'pf.auth.coach.invite.v1';
export type PendingCoachInvite = { uid: string; email?: string };
export function getPendingCoachInvite(storage: GateStorage | null = store()): PendingCoachInvite | null {
  try {
    const value = JSON.parse(storage?.getItem(COACH_INVITE_KEY) ?? 'null');
    return value && typeof value.uid === 'string' && (value.email === undefined || typeof value.email === 'string')
      ? { uid: value.uid, email: value.email } : null;
  } catch { return null; }
}
export function markPendingCoachInvite(value: PendingCoachInvite, storage: GateStorage | null = store()): void {
  try { storage?.setItem(COACH_INVITE_KEY, JSON.stringify(value)); } catch { /* fail closed */ }
}
export function clearPendingInvite(storage: GateStorage | null = store()): void {
  try { storage?.removeItem(INVITE_PENDING_KEY); storage?.removeItem(COACH_INVITE_KEY); }
  catch { /* UI state is also kept in memory. */ }
}
