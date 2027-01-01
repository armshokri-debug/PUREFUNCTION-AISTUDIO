import React, { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { PureFunctionLogo } from '../components/VisualAssets';
import { useSession } from './Session';
import { DeleteAccountButton } from '../components/DeleteAccountButton';
import { COACH_SIGNUP_QUERY } from '../../supabase/functions/_shared/app-url';

const input =
  'w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-base text-[#111827] placeholder:text-gray-400 focus:outline-none focus:border-[#111827]';

const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="min-h-dvh bg-[#F7F8FA] flex flex-col items-center justify-center px-4 py-10 pt-[max(2.5rem,env(safe-area-inset-top))]">
    <div className="mb-8">
      <PureFunctionLogo />
    </div>
    <div className="w-full max-w-sm bg-white rounded-3xl shadow-[0_4px_24px_rgba(0,0,0,0.06)] border border-gray-100 p-6 sm:p-7">
      {children}
    </div>
    <a href="https://pure-function.com/privacy-policy" target="_blank" rel="noreferrer" className="mt-6 inline-flex min-h-[44px] items-center text-sm font-medium text-gray-500 underline underline-offset-4">
      Privacy Policy
    </a>
  </div>
);

type Who = 'coach' | 'client';

function initialWho(): { who: Who; joinEmail: string; coachSignup?: boolean } {
  try {
    const q = new URLSearchParams(window.location.search);
    const join = q.get('join');
    if (join) return { who: 'client', joinEmail: join };
    if (q.has('coach')) return { who: 'coach', joinEmail: '', coachSignup: q.get('coach') === COACH_SIGNUP_QUERY };
    const saved = localStorage.getItem('pf.signin.who');
    if (saved === 'coach' || saved === 'client') return { who: saved, joinEmail: '' };
  } catch {
    /* ignore */
  }
  return { who: 'client', joinEmail: '' };
}

/** Separate coach and client sign-in, like TrueCoach. Invite links (?join=email) open client set-up. */
export const AuthScreen: React.FC = () => {
  const { signIn, signUp, forgotPassword, resendVerification, notice } = useSession();
  const start = initialWho();
  const [who, setWho] = useState<Who>(start.who);
  const [mode, setMode] = useState<'sign-in' | 'sign-up' | 'forgot'>(start.joinEmail || start.coachSignup ? 'sign-up' : 'sign-in');
  const [name, setName] = useState('');
  const [email, setEmail] = useState(start.joinEmail);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(notice);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    if (notice) setError(notice);
  }, [notice]);

  const pick = (w: Who) => {
    setWho(w);
    setMode('sign-in');
    setError(null);
    setSent(false);
    try {
      localStorage.setItem('pf.signin.who', w);
    } catch {
      /* ignore */
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError(null);
    if (mode === 'sign-up' && password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    setBusy(true);
    if (mode === 'forgot') {
      const err = await forgotPassword(email);
      setBusy(false);
      if (err) setError(err);
      else setSent(true);
      return;
    }
    const err = mode === 'sign-in' ? await signIn(email, password, who) : await signUp(email, password, name, who);
    setBusy(false);
    if (!err && mode === 'sign-up') { setSent(true); setPassword(''); }
    if (err) {
      setError(
        who === 'client' && /isn’t on the list/.test(err)
          ? 'This email isn’t on your coach’s list. Use the exact email your coach invited (check the invite link), or ask them to correct it.'
          : who === 'coach' && /isn’t on the list/.test(err)
          ? 'This isn’t the coach email for this app. Clients: switch to “Client” above.'
          : err
      );
    }
  };

  const title = mode === 'forgot' ? 'Reset your password' :
    who === 'coach'
      ? mode === 'sign-in'
        ? 'Coach sign in'
        : 'Create coach account'
      : mode === 'sign-in'
      ? 'Client sign in'
      : 'Set up your account';
  const subtitle = mode === 'forgot' ? 'Enter your email and we’ll send you a link to choose a new password.' :
    who === 'coach'
      ? mode === 'sign-in'
        ? 'Manage clients, assessments and programs.'
        : 'Only invited coaches can create a coach account.'
      : mode === 'sign-in'
      ? 'See your workouts and log your training.'
      : 'Use the email your coach invited. Choose a password (8+ characters).';

  return (
    <Shell>
      {/* Coach / Client switch */}
      <div className="grid grid-cols-2 gap-1 bg-gray-100 p-1 rounded-xl mb-6" role="tablist" aria-label="Sign in as">
        {(['client', 'coach'] as const).map((w) => (
          <button
            key={w}
            role="tab"
            aria-selected={who === w}
            disabled={busy}
            onClick={() => pick(w)}
            className={`py-2.5 rounded-lg text-sm font-semibold cursor-pointer ${
              who === w ? 'bg-[#111827] text-white shadow-sm' : 'text-gray-600'
            }`}
          >
            {w === 'client' ? 'I’m a client' : 'I’m the coach'}
          </button>
        ))}
      </div>

      <h1 className="text-2xl font-bold tracking-tight text-[#111827] mb-1">{title}</h1>
      <p className="text-sm text-gray-500 mb-6">{subtitle}</p>

      <form onSubmit={submit} className="space-y-3">
        {mode === 'sign-up' && (
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Your name"
            aria-label="Your name"
            autoComplete="name"
            className={input}
          />
        )}
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="Email"
          aria-label="Email"
          autoComplete="email"
          required
          className={input}
        />
        {mode !== 'forgot' && (
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={mode === 'sign-up' ? 'Password (8+ characters)' : 'Password'}
          aria-label="Password"
          autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
          required
          className={input}
        />
        )}

        {mode === 'sign-in' && (
          <div className="text-right -mt-1">
            <button
              type="button"
              onClick={() => {
                setMode('forgot');
                setError(null);
                setSent(false);
              }}
              className="text-sm font-medium text-gray-500 hover:text-[#111827] cursor-pointer"
            >
              Forgot password?
            </button>
          </div>
        )}

        {sent && mode === 'sign-up' && <p role="status" className="text-sm text-green-800 break-words">If this email is invited, a verification link is on its way. Check your inbox and spam, then open the link before signing in.</p>}
        {(mode === 'sign-up' && sent) && <button type="button" disabled={busy || !email.trim()} onClick={async () => { setBusy(true); const err = await resendVerification(email); setBusy(false); setError(err); if (!err) setSent(true); }} className="text-sm underline min-h-[44px]">Resend verification email</button>}
        {sent && mode === 'sign-in' && <p role="status" className="text-sm text-green-800">If verification is needed, a link is on its way. Check your inbox and spam.</p>}
        {sent && mode === 'forgot' && (
          <div className="flex items-start gap-2 text-sm text-[#166534] bg-green-50 border border-green-100 rounded-xl px-3 py-2.5" role="status">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>If this email has an account, a reset link is on its way. Check your inbox (and spam).</span>
          </div>
        )}

        {error && (
          <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-100 rounded-xl px-3 py-2.5" role="alert">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        <button
          type="submit"
          disabled={busy}
          className="w-full inline-flex items-center justify-center gap-2 bg-[#111827] hover:bg-[#1F2937] disabled:opacity-60 text-white text-base font-semibold py-3.5 rounded-xl cursor-pointer"
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          {mode === 'forgot' ? (sent ? 'Send again' : 'Send reset link') : mode === 'sign-in' ? 'Sign in' : who === 'coach' ? 'Create coach account' : 'Create my account'}
        </button>
      </form>

      <div className="mt-5 text-center text-sm text-gray-500">
        {mode === 'forgot'
          ? 'Remembered it? '
          : mode === 'sign-in'
          ? who === 'client'
            ? 'First time here? '
            : 'No coach account yet? '
          : 'Already have an account? '}
        <button
          onClick={() => {
            setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in');
            setError(null);
            setSent(false);
          }}
          className="font-semibold text-[#111827] underline cursor-pointer"
        >
          {mode === 'sign-in' ? (who === 'client' ? 'Set up your account' : 'Create coach account') : 'Sign in'}
        </button>
      </div>
    </Shell>
  );
};

/** One secure invitation email verifies ownership. Client picks a password and starts training. */
export const AcceptInvitationScreen: React.FC = () => {
  const { acceptInvitation, signOut, coachInvitation, email } = useSession();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (busy) return;
    setError(null);
    if (password.length < 8 || password.length > 72) {
      setError('Password must be 8 to 72 characters.');
      return;
    }
    if (password !== confirmation) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    const err = await acceptInvitation(password);
    setBusy(false);
    if (err) setError(err);
  };
  return (
    <Shell>
      <h1 className="text-2xl font-bold tracking-tight text-[#111827] mb-1">Accept your invitation</h1>
      <p className="text-sm text-gray-500 mb-6">
        {coachInvitation ? 'Your email is verified. Create a password to enter your coach dashboard.' : 'Your email is verified. Create a password to open your training program. No second email needed.'}
      </p>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }} className="space-y-3">
        {coachInvitation && <input type="email" aria-label="Invited email" value={coachInvitation.email ?? email ?? ''} readOnly
          autoComplete="username" className={input + ' bg-gray-100 text-gray-600'} />}
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
          aria-label="Create password" placeholder="Create password (8–72 characters)" autoComplete="new-password"
          minLength={8} maxLength={72} required disabled={busy} className={input} />
        <input type="password" value={confirmation} onChange={(e) => setConfirmation(e.target.value)}
          aria-label="Confirm password" placeholder="Confirm password" autoComplete="new-password"
          minLength={8} maxLength={72} required disabled={busy} className={input} />
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <button type="submit" disabled={busy || !password || !confirmation}
          className="w-full inline-flex justify-center gap-2 bg-[#111827] disabled:opacity-60 text-white font-semibold py-3.5 rounded-xl">
          {busy && <Loader2 className="w-4 h-4 animate-spin" />} Create password & continue
        </button>
      </form>
      <button type="button" disabled={busy} onClick={() => void signOut()}
        className="w-full text-sm text-gray-500 py-3 mt-2">Cancel</button>
    </Shell>
  );
};

/** Opening a mail link alone must not redeem its single-use credential. */
export const RecoveryLinkScreen: React.FC = () => {
  const { beginRecovery, signOut } = useSession();
  return (
    <Shell>
      <h1 className="text-2xl font-bold tracking-tight text-[#111827] mb-1">Continue password recovery</h1>
      <p className="text-sm text-gray-500 mb-6">
        Confirm that you requested this password reset. The secure link is only used when you continue.
      </p>
      <button type="button" onClick={() => void beginRecovery()}
        className="w-full bg-[#111827] text-white text-base font-semibold py-3.5 rounded-xl cursor-pointer">
        Continue recovery
      </button>
      <button type="button" onClick={() => void signOut()}
        className="w-full text-sm font-medium text-gray-500 py-3 mt-2 cursor-pointer">
        Cancel recovery
      </button>
    </Shell>
  );
};

/** A recovery link authorizes a temporary Supabase session; it is NOT a login. */
export const NewPasswordScreen: React.FC = () => {
  const { setNewPassword, signOut } = useSession();
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (busy) return;
    setError(null);
    if (password.length < 8 || password.length > 72) {
      setError('Password must be 8 to 72 characters.');
      return;
    }
    if (password !== confirmation) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    const err = await setNewPassword(password);
    setBusy(false);
    if (err) setError(err);
  };

  return (
    <Shell>
      <h1 className="text-2xl font-bold tracking-tight text-[#111827] mb-1">Choose a new password</h1>
      <p className="text-sm text-gray-500 mb-6">
        Enter and confirm a new password (8–72 characters). Your password only changes when you tap Save new password.
      </p>
      <div className="space-y-3">
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="New password"
          aria-label="New password"
          autoComplete="new-password"
          minLength={8}
          maxLength={72}
          disabled={busy}
          className={input}
        />
        <input
          type="password"
          value={confirmation}
          onChange={(e) => setConfirmation(e.target.value)}
          placeholder="Confirm new password"
          aria-label="Confirm new password"
          autoComplete="new-password"
          minLength={8}
          maxLength={72}
          disabled={busy}
          className={input}
        />
        {error && (
          <div className="flex items-start gap-2 text-sm text-red-700 bg-red-50 border border-red-100 rounded-xl px-3 py-2.5" role="alert">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
        <button
          type="button"
          onClick={() => void save()}
          disabled={busy || !password || !confirmation}
          className="w-full inline-flex items-center justify-center gap-2 bg-[#111827] hover:bg-[#1F2937] disabled:opacity-60 text-white text-base font-semibold py-3.5 rounded-xl cursor-pointer"
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          Save new password
        </button>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={() => void signOut()}
        className="w-full text-sm font-medium text-gray-500 py-2 mt-2 cursor-pointer"
      >
        Cancel recovery
      </button>
    </Shell>
  );
};

/** Shown ONLY after Supabase confirms updateUser, followed by sign-out. */
export const ResetCompleteScreen: React.FC = () => {
  const { finishRecovery, notice } = useSession();
  return (
    <Shell>
      <div className="flex items-center gap-2 text-green-700 mb-3" role="status">
        <CheckCircle2 className="w-5 h-5" />
        <span className="font-semibold">Password updated successfully</span>
      </div>
      <h1 className="text-2xl font-bold tracking-tight text-[#111827] mb-2">Your password is saved</h1>
      <p className="text-sm text-gray-600 mb-5">
        For your security, sign in again with the new password. This also verifies it works on another device.
      </p>
      {notice && <p role="alert" className="text-sm text-red-700 mb-4">{notice}</p>}
      <button
        type="button"
        onClick={finishRecovery}
        className="w-full bg-[#111827] text-white text-base font-semibold py-3.5 rounded-xl cursor-pointer"
      >
        Sign in with new password
      </button>
    </Shell>
  );
};

export const NoAccessScreen: React.FC = () => {
  const { email, refresh, signOut } = useSession();
  const [checking, setChecking] = useState(false);
  return (
    <Shell>
      <h1 className="text-xl font-bold text-[#111827] mb-2">Almost there</h1>
      <p className="text-sm text-gray-600 mb-5">
        You’re signed in as <b className="text-[#111827] break-all">{email}</b>, but your coach hasn’t added this
        email yet. Ask them to add it, then tap “Check again”.
      </p>
      <button
        onClick={async () => {
          setChecking(true);
          await refresh();
          setChecking(false);
        }}
        className="w-full inline-flex items-center justify-center gap-2 bg-[#111827] text-white text-base font-semibold py-3.5 rounded-xl cursor-pointer mb-2"
      >
        {checking && <Loader2 className="w-4 h-4 animate-spin" />}
        Check again
      </button>
      <button onClick={() => void signOut()} className="w-full text-sm font-medium text-gray-500 py-2 cursor-pointer">
        Sign out
      </button>
      <div className="text-center">
        <DeleteAccountButton onDeleted={signOut} />
      </div>
    </Shell>
  );
};

export const LoadingScreen: React.FC<{ label?: string }> = ({ label = 'Loading…' }) => (
  <div className="min-h-dvh bg-[#F7F8FA] flex flex-col items-center justify-center gap-4">
    <PureFunctionLogo />
    <div className="flex items-center gap-2 text-sm text-gray-500">
      <Loader2 className="w-4 h-4 animate-spin" /> {label}
    </div>
  </div>
);

/** A signup link must not silently enter a different signed-in account. */
export const CoachInviteSessionScreen: React.FC<{onContinue: () => void}> = ({onContinue}) => {
  const { email, signOut } = useSession();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState(false);
  return <Shell>
    <h1 className="text-2xl font-bold mb-2">Coach invitation</h1>
    <p className="text-sm text-gray-600 mb-4">You are already signed in{email ? <> as <b className="break-all">{email}</b></> : ''}. To register an invited coach, open this link in a private browser window or sign out of the current account.</p>
    {error && <p role="alert" className="text-sm text-red-700">Could not sign out. Open this link in a private window.</p>}
    <button type="button" disabled={busy} onClick={async()=>{setBusy(true);try{await signOut();}catch{setError(true);}finally{setBusy(false);}}} className="w-full min-h-[44px] bg-[#111827] text-white rounded-xl font-semibold text-sm">Sign out and create coach account</button>
    <button type="button" disabled={busy} onClick={onContinue} className="w-full min-h-[44px] text-sm font-semibold text-gray-600">Continue current account</button>
  </Shell>;
};
