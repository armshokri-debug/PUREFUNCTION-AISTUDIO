import React, { useEffect, useState } from 'react';
import { supabase, supabaseUrl } from '../../cloud/supabase';
import { sendCoachInvite } from '../../cloud/email';
import { coachInviteUrl } from '../../../supabase/functions/_shared/app-url';
import { canCancelInvite, coachInviteState, type CoachInviteRow } from '../../lib/coachAccess';

/**
 * Head-coach-only management: a verified email is not necessarily an active coach.
 * No account deletion or automatic conversion of existing client accounts.
 */
export function CoachAccounts({compact=false}:{compact?:boolean}) {
  const [open,setOpen]=useState(false);
  const [allowed, setAllowed] = useState(false);
  const [coaches, setCoaches] = useState<CoachInviteRow[]>([]);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [copyStatus, setCopyStatus] = useState('');

  const loadCoaches = async () => {
    if (!supabase) return;
    const result = await supabase.rpc('pf_list_trainers_v2');
    if (result.error) {
      setMessage('Could not load coach accounts: ' + result.error.message);
    } else {
      setCoaches((result.data ?? []) as CoachInviteRow[]);
    }
  };

  useEffect(() => {
    let active = true;
    if (supabase) void supabase.rpc('pf_head_coach').then(async ({ data, error }) => {
      if (!active || error || data !== true) return;
      setAllowed(true);
      const list = await supabase!.rpc('pf_list_trainers_v2');
      if (!active) return;
      if (list.error) setMessage('Could not load coach accounts: ' + list.error.message);
      else setCoaches((list.data ?? []) as CoachInviteRow[]);
    });
    return () => { active = false; };
  }, []);

  if (!supabase || !allowed) return null;
  const signupUrl = coachInviteUrl(new URL(import.meta.env.BASE_URL, window.location.origin).href, supabaseUrl);
  const normalized = email.trim().toLowerCase();
  const existing = coaches.find((coach) => coach.email === normalized);
  const existingState = existing ? coachInviteState(existing) : null;

  const invite = async (address: string) => {
    if (busy) return;
    const match = coaches.find((coach) => coach.email === address.trim().toLowerCase());
    const state = match ? coachInviteState(match) : null;
    if (state === 'active') {
      setMessage('This coach is already active. Ask them to sign in; do not send another signup invitation.');
      return;
    }
    if (state === 'existing_non_coach') {
      // The server determines whether an old account can accept a new invitation.
      // Active client accounts remain protected.
    }
    if (state === 'verification_needed') {
      setMessage('This coach account is waiting for email verification. Use the signup page to resend verification, not another invitation.');
      return;
    }

    setBusy(true);
    setMessage('');
    try {
      const error = await sendCoachInvite(address, Boolean(match) && state !== 'existing_invitation' && state !== 'existing_non_coach');
      await loadCoaches(); // An allowlist grant may succeed even when Resend rejects delivery.
      setMessage(error
        ? 'Invitation not confirmed: ' + error + ' Check the status below before resending.'
        : 'Email accepted for sending. Ask the coach to open the invitation and sign in with their existing account or create a new one.');
      if (!error) setEmail('');
    } finally {
      setBusy(false);
    }
  };

  const cancelInvite = async (coach: CoachInviteRow) => {
    if (busy || !canCancelInvite(coach)) return;
    if (!window.confirm('Cancel invitation access for ' + coach.email + '? Existing accounts and user data will be preserved.')) return;
    setBusy(true);
    setMessage('');
    try {
      const { data, error } = await supabase!.rpc('pf_cancel_trainer_invite', { p_email: coach.email });
      if (error) {
        setMessage('Could not cancel invitation: ' + error.message);
      } else {
        setMessage(data === true ? 'Invitation access cancelled. No user account or data was deleted.' : 'Invitation was already cancelled.');
      }
      await loadCoaches();
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(signupUrl);
      setCopyStatus('Coach signup link copied.');
    } catch {
      setCopyStatus('Select the link to copy it manually.');
    }
  };

  const panel = <section className="bg-white rounded-2xl border border-gray-100 p-3 sm:p-4 min-w-0">
    <h2 className="font-bold mb-4">Coaches</h2>
    <form className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-3" onSubmit={(event) => {
      event.preventDefault();
      void invite(email);
    }}>
      <input aria-label="Coach email" placeholder="Coach email address" type="email" required maxLength={254}
        value={email} onChange={(event) => setEmail(event.target.value)}
        className="min-w-0 w-full border rounded-xl p-3 text-base" />
      <button disabled={busy || existingState === 'active' || existingState === 'verification_needed'}
        className="min-h-[44px] rounded-xl bg-[#111827] text-white px-4 disabled:opacity-40">
        {existingState === 'invited' || existingState === 'existing_invitation' ? 'Resend invite' : 'Invite coach'}
      </button>
    </form>
    {existingState === 'active' && <p className="text-sm mt-2">Already an active coach. They should sign in instead.</p>}
    {existingState === 'existing_non_coach' && <p className="text-sm mt-2">Existing account: invitation is possible only if no active client record or history is linked. Acceptance requires the account owner to sign in.</p>}
    {existingState === 'verification_needed' && <p className="text-sm mt-2">Coach signup is pending email verification. Use the signup page to resend verification.</p>}
    {message && <p role="status" className="text-sm mt-3 break-words">{message}</p>}

    <ul className="space-y-2 mt-5">
      {coaches.map((coach) => {
        const state = coachInviteState(coach);
        const label = state === 'active' ? 'Active'
          : state === 'verification_needed' ? 'Verify email'
          : state === 'existing_invitation' ? 'Awaiting account acceptance'
          : state === 'existing_non_coach' ? 'Existing client account'
          : 'Pending';
        return <li key={coach.email} className="border border-gray-100 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold break-all">{coach.display_name || coach.email}</p>
            {coach.display_name && <p className="text-xs text-gray-500 break-all">{coach.email}</p>}
            <p className="text-xs text-gray-600 mt-1">{label}</p>
          </div>
          {(state === 'invited' || state === 'existing_invitation') && <button type="button" disabled={busy} onClick={() => void invite(coach.email)}
            className="min-h-[44px] border rounded-xl px-3 text-sm disabled:opacity-40">Resend invite</button>}
          {canCancelInvite(coach) && <button type="button" disabled={busy} onClick={() => void cancelInvite(coach)}
            className="min-h-[44px] border rounded-xl px-3 text-sm disabled:opacity-40">Cancel invitation</button>}
        </li>;
      })}
      {coaches.length === 0 && <li className="text-sm text-gray-500">No coaches yet.</li>}
    </ul>

    <button type="button" onClick={() => void copyLink()} className="min-h-[44px] mt-3 text-sm font-medium text-gray-600 underline">Copy signup link</button>
    {copyStatus && <p role="status" className="text-sm mt-2 break-all">{copyStatus}</p>}
    {copyStatus === 'Select the link to copy it manually.' && <input aria-label="Coach signup link" value={signupUrl} readOnly
      onFocus={(event) => event.currentTarget.select()} className="w-full border rounded-xl p-2 text-base" />}
  </section>;
  if(!compact)return panel;
  return <details open={open} onToggle={e=>setOpen(e.currentTarget.open)} className="relative"><summary className="list-none min-h-[44px] inline-flex items-center rounded-full border border-gray-200 bg-white px-4 text-sm font-semibold cursor-pointer">Manage coaches</summary>{open&&<div className="fixed inset-x-3 top-[12dvh] z-40 max-h-[72dvh] overflow-y-auto rounded-2xl bg-white shadow-xl border border-gray-200 sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:w-[440px]"><div className="flex justify-end px-3 pt-2"><button type="button" onClick={()=>setOpen(false)} className="min-h-[44px] px-3 text-sm font-semibold">Close</button></div>{panel}</div>}</details>;
}
