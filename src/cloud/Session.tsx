import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { isCloud, supabase, supabaseUrl } from './supabase';
import { clearPendingRecovery, hasPendingRecovery, markPendingRecovery } from './recoveryGate';
import { clearPendingInvite, hasPendingInvite, markPendingInvite, getPendingCoachInvite, markPendingCoachInvite, type PendingCoachInvite } from './inviteGate';
import { signInWithGoogleEmailFallback } from '../../supabase/functions/_shared/google-email-alias';
import { monitorCodeFromSql, reportAuthFailure, reportError, reportFailure, reportHttpFailure, setMonitorContext, startMonitorSession } from '../lib/monitoring';

export interface Profile {
  id: string;
  role: 'coach' | 'client';
  displayName: string;
  clientId: string | null;
  email: string;
}

export type SessionStatus =
  | 'local' // no cloud configured: demo mode on this device
  | 'loading'
  | 'signed-out'
  | 'no-access' // signed in, but not the coach and not on a client list
  | 'invite' // verified one-time invite: choose password before mounting the workspace
  | 'recovery-link' // unverified link: require an explicit user action
  | 'reset' // verified recovery session: choose a new password
  | 'reset-complete' // updateUser succeeded; user must sign in again
  | 'ready';

interface SessionValue {
  status: SessionStatus;
  profile: Profile | null;
  email: string | null;
  signIn: (email: string, password: string, portal: Profile['role']) => Promise<string | null>;
  signUp: (email: string, password: string, name: string, portal: Profile['role']) => Promise<string | null>;
  signOut: () => Promise<void>;
  resendVerification: (email: string) => Promise<string | null>;
  /** One-time message for the sign-in screen (e.g. expired reset link). */
  notice: string | null;
  /** Emails a reset link. Returns an error message or null. */
  forgotPassword: (email: string) => Promise<string | null>;
  /** One-email invitation: save password after verifying the invite and enter the client workspace. */
  acceptInvitation: (password: string) => Promise<string | null>;
  coachInvitation: PendingCoachInvite | null;
  /** Consume a recovery link only after the user explicitly continues. */
  beginRecovery: () => Promise<void>;
  /** Saves a password only inside verified recovery; requires a fresh login afterwards. */
  setNewPassword: (password: string) => Promise<string | null>;
  /** Leaves the recovery success screen for a fresh password-based sign-in. */
  finishRecovery: () => void;
  /** Re-checks access, e.g. after the coach adds this email. */
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

function friendlyAuthError(message: string): string {
  if (/invalid login credentials/i.test(message)) return 'Email or password is not correct.';
  if (/email not confirmed/i.test(message)) return 'This account isn’t confirmed yet.';
  if (/network|fetch/i.test(message)) return 'No connection. Check your internet and try again.';
  return message;
}

export const SessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [status, setStatus] = useState<SessionStatus>(isCloud ? 'loading' : 'local');
  const [session, setSessionState] = useState<Session | null>(null);
  // Identity stays inside the auth provider; the monitor only sees a generation.
  const monitorIdentity = React.useRef<string | null>(null);
  const observeMonitorIdentity = useCallback((next: Session | null) => {
    const id = next?.user.id ?? null;
    if (monitorIdentity.current !== id) {
      monitorIdentity.current = id;
      startMonitorSession({ role: 'unknown' });
    }
  }, []);
  const setSession = useCallback((next: Session | null) => {
    observeMonitorIdentity(next);
    setSessionState(next);
  }, [observeMonitorIdentity]);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // The token stays in memory only, and is never consumed by a page load.
  const recoveryLinkToken = React.useRef(new URLSearchParams(window.location.search).get('reset'));
  const recoveryVerifying = React.useRef(false);
  const recoveryLoginRequired = React.useRef(false);
  const resetPending = React.useRef(hasPendingRecovery());
  const resetCompleted = React.useRef(false);
  const invitePending = React.useRef(hasPendingInvite() || new URLSearchParams(window.location.search).has('invite'));

  const inviteVerifying = React.useRef(false);
  const profileRequest = React.useRef(0);
  const loginPending = React.useRef(false);
  const loadProfile = useCallback(async (s: Session | null, portal?: Profile['role']): Promise<string | null> => {
    if (!supabase) return 'Cloud is not configured.';
    const request = ++profileRequest.current;
    if (recoveryLinkToken.current !== null || recoveryVerifying.current || recoveryLoginRequired.current) return null;
    // A recovery link creates a valid Supabase session BEFORE the password is changed.
    // Never show the workspace while recovery is pending, even after page refresh.
    if (resetPending.current) {
      setSession(s);
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      if (s) setStatus('reset');
      else {
        resetPending.current = false;
        clearPendingRecovery();
        setStatus('signed-out');
      }
      return null;
    }
    if (invitePending.current) {
      setSession(s);
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      if (s) setStatus('invite');
      else {
        invitePending.current = false;
        clearPendingInvite();
        setStatus('signed-out');
      }
      return null;
    }
    if (resetCompleted.current) return null;
    if (!s) {
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      setStatus('signed-out');
      return null;
    }
    const { data, error } = await supabase
      .from('profiles')
      .select('id, role, display_name, client_id')
      .eq('id', s.user.id)
      .maybeSingle();
    if (request !== profileRequest.current || resetPending.current || resetCompleted.current) return null;
    if (error) {
      // A transient load failure is not "your coach hasn't added you".
      reportFailure({ category: 'auth', code: monitorCodeFromSql(error.code), kind: 'AuthError' });
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      setNotice('Could not load your account. Check your connection and sign in again.');
      setStatus('signed-out');
      return 'Could not load your account. Check your connection and try again.';
    }
    if (!data || !['coach', 'client'].includes(data.role)) {
      reportFailure({ category: 'auth', code: 'profile-missing', kind: 'AuthError' });
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      setStatus('no-access');
      return null;
    }
    if (portal && data.role !== portal) {
      // Authenticate credentials first, then use the server-owned profile role.
      // Never mount a workspace for a mismatched portal, even briefly.
      ++profileRequest.current;
      setMonitorContext({ role: 'unknown' }); setProfile(null); setSession(null); setStatus('signed-out');
      await supabase.auth.signOut({ scope: 'local' });
      return portal === 'coach'
        ? 'This is a client account. Choose “I’m a client” to sign in.'
        : 'This is a coach account. Choose “I’m the coach” to sign in.';
    }
    if (data.role === 'client') {
      // Invite OTP creates a valid Supabase session before password selection.
      // Do not let another tab load workouts until activation is complete.
      const { data: ready, error: gateError } = await supabase.rpc('pf_my_password_ready');
      if (request !== profileRequest.current || resetPending.current || invitePending.current || resetCompleted.current) return null;
      if (gateError) {
        reportFailure({ category: 'auth', code: monitorCodeFromSql(gateError.code), kind: 'AuthError' });
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        setStatus('no-access');
        return 'Could not check account activation. Please try again.';
      }
      if (ready !== true) {
        invitePending.current = true;
        markPendingInvite();
        setSession(s);
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        setStatus('invite');
        return null;
      }
    }
    const next: Profile = {
      id: data.id,
      role: data.role,
      displayName: data.display_name,
      clientId: data.client_id,
      email: s.user.email ?? ''
    };
    // Supabase announces SIGNED_IN again every time the tab/app comes back into view. Keep the
    // same object when nothing changed, so the app does not reload all its data and reset the page.
    setProfile((prev) =>
      prev &&
      prev.id === next.id &&
      prev.role === next.role &&
      prev.displayName === next.displayName &&
      prev.clientId === next.clientId &&
      prev.email === next.email
        ? prev
        : next
    );
    setSession(s);
    setMonitorContext({ role: next.role });
    setStatus('ready');
    return null;
  }, [setSession]);

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    const params = new URLSearchParams(window.location.search);
    const resetToken = params.get('reset');
    const inviteToken = params.get('invite');
    const inviteType = params.get('inviteType') === 'magiclink' ? 'magiclink' : 'invite';
    const coachLink = params.get('inviteRole') === 'coach';
    const verifyToken = params.get('verify');
    const start = async () => {
      if (resetToken !== null) {
        // Mail scanners or previews may load this page. No Auth call, session
        // mutation or persistent marker is allowed until the user continues.
        ++profileRequest.current;
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        setSession(null);
        setNotice(null);
        const url = new URL(window.location.href);
        for (const key of ['reset', 'invite', 'inviteType', 'inviteRole', 'verify', 'verifyType']) url.searchParams.delete(key);
        window.history.replaceState(null, '', url.toString());
        setStatus('recovery-link');
        return;
      }
      if (inviteToken) {
        // A newly opened invitation supersedes stale recovery UI state in this tab.
        resetPending.current = false;
        clearPendingRecovery();
        inviteVerifying.current = true;
        invitePending.current = true;
        clearPendingInvite();
        ++profileRequest.current;
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        setStatus('loading');
        const url = new URL(window.location.href);
        url.searchParams.delete('invite');
        url.searchParams.delete('inviteType');
        url.searchParams.delete('inviteRole');
        window.history.replaceState(null, '', url.toString());
        const { data, error } = await supabase!.auth.verifyOtp({ type: inviteType, token_hash: inviteToken });
        if (!active) return;
        if (!error && data.session) {
          let eligible = true;
          if (coachLink) {
            const pending = await supabase!.rpc('pf_coach_invite_pending');
            eligible = !pending.error && pending.data === true && Boolean(data.session.user.email);
            if (eligible) markPendingCoachInvite({ uid: data.session.user.id, email: data.session.user.email });
            eligible = eligible && getPendingCoachInvite()?.uid === data.session.user.id;
          }
          if (!active) return;
          if (eligible) {
            markPendingInvite();
            inviteVerifying.current = false;
            setSession(data.session);
            setStatus('invite');
            return;
          }
        }
        inviteVerifying.current = false;
        invitePending.current = false;
        clearPendingInvite();
        setNotice('This invitation has expired or was already used. Ask your coach to resend it.');
        // A failed invitation must not reveal a different cached account.
        await supabase!.auth.signOut({ scope: 'local' });
      }
      if (verifyToken) {
        const url = new URL(window.location.href);
        url.searchParams.delete('verify');
        url.searchParams.delete('verifyType');
        window.history.replaceState(null, '', url.toString());
        const { error } = await supabase!.auth.verifyOtp({
          type: params.get('verifyType') === 'magiclink' ? 'magiclink' : 'signup', token_hash: verifyToken
        });
        if (!active) return;
        if (error) setNotice('That verification link has expired or was already used. Request a new one.');
      }
      const { data } = await supabase!.auth.getSession();
      if (!active) return;
      if (invitePending.current) {
        if (data.session) {
          setSession(data.session);
          setMonitorContext({ role: 'unknown' }); setProfile(null);
          setStatus('invite');
        } else {
          invitePending.current = false;
          clearPendingInvite();
          setNotice('Your invitation session expired. Ask your coach to resend the link.');
          setStatus('signed-out');
        }
        return;
      }
      if (resetPending.current) {
        if (data.session) {
          setSession(data.session);
          setMonitorContext({ role: 'unknown' }); setProfile(null);
          setStatus('reset');
        } else {
          resetPending.current = false;
          clearPendingRecovery();
          setNotice('Your recovery session expired. Please request a new link.');
          setStatus('signed-out');
        }
        return;
      }
      setSession(data.session);
      void loadProfile(data.session);
    };
    void start().catch(() => {
      if (!active) return;
      setNotice('Something went wrong loading the app. Check your connection and sign in again.');
      setStatus('signed-out');
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (!active || inviteVerifying.current || recoveryLinkToken.current !== null || recoveryVerifying.current || recoveryLoginRequired.current || (event === 'SIGNED_IN' && loginPending.current)) return;
      if (event === 'SIGNED_OUT') {
        ++profileRequest.current;
        setSession(null);
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        if (resetCompleted.current) {
          setStatus('reset-complete');
          return;
        }
        resetPending.current = false;
        clearPendingRecovery();
        invitePending.current = false;
        clearPendingInvite();
        setStatus('signed-out');
        return;
      }
      if (event === 'PASSWORD_RECOVERY') {
        resetPending.current = true;
        markPendingRecovery();
        ++profileRequest.current;
        setSession(s);
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        setStatus('reset');
        return;
      }
      if (resetCompleted.current) return;
      setSession(s);
      if (invitePending.current) {
        ++profileRequest.current;
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        if (s) setStatus('invite');
        return;
      }
      if (resetPending.current) {
        ++profileRequest.current;
        setMonitorContext({ role: 'unknown' }); setProfile(null);
        if (s) setStatus('reset');
        return;
      }
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') {
        // Supabase warns against awaiting API calls inside this callback.
        window.setTimeout(() => {
          if (active && !loginPending.current && !invitePending.current && !resetPending.current && !resetCompleted.current) {
            void loadProfile(s);
          }
        }, 0);
      }
    });
    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [loadProfile, setSession]);

  const beginRecovery = async () => {
    const client = supabase;
    const token = recoveryLinkToken.current;
    if (!client || token === null || recoveryVerifying.current) return;
    // Synchronous single-flight guard: rapid clicks cannot redeem twice.
    recoveryVerifying.current = true;
    recoveryLinkToken.current = null;
    resetPending.current = true;
    resetCompleted.current = false;
    invitePending.current = false;
    clearPendingInvite();
    markPendingRecovery();
    ++profileRequest.current;
    setMonitorContext({ role: 'unknown' }); setProfile(null);
    setSession(null);
    setStatus('loading');
    setNotice(null);
    let failure = 'Could not verify the recovery link. Check your connection and request a new link.';
    try {
      if (!token) {
        failure = 'That reset link has expired or was already used. Send a new one below.';
      } else {
        const { data, error } = await client.auth.verifyOtp({ type: 'recovery', token_hash: token });
        if (!error && data.session) {
          setSession(data.session);
          setStatus('reset');
          recoveryVerifying.current = false;
          return;
        }
        if (error) {
          reportAuthFailure(error.message);
          if (error.code === 'otp_expired' || /invalid.*expired|expired.*invalid|already used/i.test(error.message)) {
            failure = 'That reset link has expired or was already used. Send a new one below.';
          }
        }
      }
    } catch {
      // Do not log the request or token, and never retry a single-use token.
      reportAuthFailure('network');
    }
    resetPending.current = false;
    clearPendingRecovery();
    recoveryLoginRequired.current = true;
    try { await client.auth.signOut({ scope: 'local' }); } catch { /* still require explicit sign-in */ }
    setSession(null);
    setNotice(failure);
    setStatus('signed-out');
    recoveryVerifying.current = false;
  };

  const signIn = async (email: string, password: string, portal: Profile['role']) => {
    const authClient = supabase;
    if (!authClient) return 'Cloud is not configured.';
    if (loginPending.current) return 'Sign-in is already in progress.';
    loginPending.current = true;
    ++profileRequest.current;
    try {
      const { data, error } = await signInWithGoogleEmailFallback(email, (address) =>
        authClient.auth.signInWithPassword({ email: address, password })
      );
      if (error) {
        reportAuthFailure(error.message);
        return friendlyAuthError(error.message);
      }
      recoveryLoginRequired.current = false;
      resetPending.current = false;
      resetCompleted.current = false;
      clearPendingRecovery();
      invitePending.current = false;
      clearPendingInvite();
      setNotice(null);
      // Legacy generic signup links are not invitations and must never activate
      // a pending coach role. Only the verified email invitation screen does so.
      if (portal === 'coach' && new URLSearchParams(window.location.search).get('coach') === 'signup') {
        const url = new URL(window.location.href);
        url.searchParams.delete('coach');
        window.history.replaceState(null, '', url.toString());
      }
      observeMonitorIdentity(data.session);
      return await loadProfile(data.session, portal);
    } catch (error) {
      reportError(error, 'auth');
      return 'No connection. Check your internet and try again.';
    }
    finally { loginPending.current = false; }
  };

  const signUp = async (email: string, password: string, name: string, portal: Profile['role']) => {
    if (!supabase) return 'Cloud is not configured.';
    const cleanEmail = email.trim();
    if (!cleanEmail) return 'Enter your email address.';
    if (password.length < 8) return 'Password must be at least 8 characters.';
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/sign-up`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password, name: name.trim() })
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        msg?: string;
        verificationRequired?: boolean;
      };
      if (!res.ok) {
        reportHttpFailure('auth', res.status, 'AuthError');
        return (body.error || body.message || body.msg || '').trim() || 'Could not create the account. Try again.';
      }
      if (body.verificationRequired) return null;
    } catch (error) {
      reportError(error, 'auth');
      return 'No connection. Check your internet and try again.';
    }
    return signIn(cleanEmail, password, portal);
  };

  const resendVerification = async (email: string) => {
    if (!supabase) return 'Cloud is not configured.';
    const cleanEmail = email.trim();
    if (!cleanEmail) return 'Enter your email address.';
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/sign-up`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'resend', email: cleanEmail })
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string; msg?: string };
      if (res.ok) return null;
      reportHttpFailure('auth', res.status, 'AuthError');
      return (body.error || body.message || body.msg || '').trim() || 'Could not request verification. Try again.';
    } catch (error) {
      reportError(error, 'auth');
      return 'No connection. Check your internet and try again.';
    }
  };

  const forgotPassword = async (email: string) => {
    if (!supabase) return 'Cloud is not configured.';
    const cleanEmail = email.trim();
    if (!cleanEmail) return 'Enter your email address.';
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail })
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string; msg?: string };
      if (res.ok) return null;
      reportHttpFailure('auth', res.status, 'AuthError');
      return (body.error || body.message || body.msg || '').trim() || 'Could not send the email. Try again.';
    } catch (error) {
      reportError(error, 'auth');
      return 'No connection. Check your internet and try again.';
    }
  };

  const acceptInvitation = async (password: string): Promise<string | null> => {
    if (!supabase) return 'Cloud is not configured.';
    if (!invitePending.current) return 'Open a valid invitation email first.';
    const coach = getPendingCoachInvite();
    if (password.length < 8 || password.length > 72) return 'Password must be 8 to 72 characters.';
    try {
      const before = await supabase.auth.getSession();
      if (!before.data.session) return 'Invitation session expired. Ask your coach to resend it.';
      if (coach) {
        if (before.data.session.user.id !== coach.uid || (coach.email && before.data.session.user.email !== coach.email)) return 'Invitation session changed. Open a fresh invitation.';
        const pending = await supabase.rpc('pf_coach_invite_pending');
        if (pending.error || pending.data !== true) return 'Invitation is expired or cancelled. Ask your head coach to resend it.';
      }
      // Same password activation as clients, including existing coach invitees.
      // Never activate the coach role before Supabase confirms the password save.
      const { data, error } = await supabase.auth.updateUser({ password });
      if (error) return friendlyAuthError(error.message);
      if (!data.user || data.user.id !== before.data.session.user.id) return 'Password was not confirmed. Try again.';
      const after = await supabase.auth.getSession();
      if (!after.data.session || after.data.session.user.id !== before.data.session.user.id) return 'Invitation session changed. Open a fresh invitation.';
      if (coach) {
        const accepted = await supabase.rpc('pf_accept_coach_invite');
        if (accepted.error || accepted.data !== true) return 'Coach invitation could not be accepted. Ask your head coach to resend it.';
      }
      invitePending.current = false;
      clearPendingInvite();
      setNotice(null);
      return await loadProfile(after.data.session, coach ? 'coach' : 'client');
    } catch (error) {
      reportError(error, 'auth');
      return 'Could not complete your invitation. Check your connection and try again.';
    }
  };

  const setNewPassword = async (password: string) => {
    if (!supabase) return 'Cloud is not configured.';
    if (!resetPending.current) return 'Open a fresh recovery link before changing your password.';
    if (password.length < 8 || password.length > 72) return 'Password must be 8 to 72 characters.';
    try {
      const { data, error } = await supabase.auth.updateUser({ password });
      if (error) return friendlyAuthError(error.message);
      if (!data.user) return 'Password change could not be confirmed. Please try again.';
      // Supabase confirmed the credential update. Do NOT treat the recovery session
      // as a normal login. Require entering the new password independently.
      resetCompleted.current = true;
      resetPending.current = false;
      clearPendingRecovery();
      ++profileRequest.current;
      setMonitorContext({ role: 'unknown' }); setProfile(null);
      setSession(null);
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      setNotice(signOutError
        ? 'Password saved, but this device could not sign out. Close this tab before signing in again.'
        : null);
      setStatus('reset-complete');
      return null;
    } catch (error) {
      reportError(error, 'auth');
      return 'Could not save the password. Check your connection and try again.';
    }
  };

  const signOut = async () => {
    if (!supabase) return;
    const cancelUnverifiedRecovery = recoveryLinkToken.current !== null;
    recoveryLinkToken.current = null;
    if (cancelUnverifiedRecovery) recoveryLoginRequired.current = true;
    resetPending.current = false;
    resetCompleted.current = false;
    clearPendingRecovery();
    invitePending.current = false;
    clearPendingInvite();
    ++profileRequest.current;
    setSession(null);
    setMonitorContext({ role: 'unknown' }); setProfile(null);
    setStatus('signed-out');
    await supabase.auth.signOut(cancelUnverifiedRecovery ? { scope: 'local' } : undefined);
  };

  return (
    <SessionContext.Provider
      value={{
        status,
        profile,
        email: session?.user.email ?? null,
        signIn,
        signUp,
        signOut,
        resendVerification,
        notice,
        forgotPassword,
        acceptInvitation,
        coachInvitation: getPendingCoachInvite(),
        beginRecovery,
        setNewPassword,
        finishRecovery: () => {
          resetCompleted.current = false;
          setNotice(null);
          setStatus('signed-out');
        },
        refresh: async () => { await loadProfile(session); }
      }}
    >
      {children}
    </SessionContext.Provider>
  );
};

export function useSession(): SessionValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used inside SessionProvider');
  return ctx;
}
