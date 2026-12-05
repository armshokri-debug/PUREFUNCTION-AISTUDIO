import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useSession } from './cloud/Session';
import { isCoachSignup } from '../supabase/functions/_shared/app-url';
import { AuthScreen, LoadingScreen, NewPasswordScreen, ResetCompleteScreen, NoAccessScreen, AcceptInvitationScreen, CoachInviteSessionScreen } from './cloud/AuthScreen';
import { refCodeFromUrl } from './cloud/referrals';
import { reportError, setMonitorContext, startMonitorSession } from './lib/monitoring';

// Keep the signed-out route independent of the workout, nutrition and coach workspace graph.
const LocalApp = lazy(() => import('./LocalApp'));
const CloudApp = lazy(() => import('./WorkspaceApp').then(m => ({ default: m.CloudApp })));
const ReferralLanding = lazy(() => import('./components/ReferralLanding').then(m => ({ default: m.ReferralLanding })));

class EntryBoundary extends React.Component<{children: React.ReactNode}, {failed: boolean}> {
  state = {failed: false};
  static getDerivedStateFromError() { return {failed: true}; }
  // Record the failure class only: monitoring never keeps the message or a stack.
  componentDidCatch(error: Error) { reportError(error, 'render'); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main role="alert" className="max-w-md mx-auto p-6 space-y-3"><h1 className="font-bold text-xl">The workspace could not load</h1><p>Check your connection. If you have unsaved work, reconnect before reloading.</p><button type="button" className="min-h-[44px] rounded-xl bg-[#111827] text-white px-4" onClick={() => window.location.reload()}>Reload app</button></main>;
  }
}
export default function App() {
  return <EntryBoundary><Suspense fallback={<LoadingScreen label="Loading workspace…"/>}><EntryRoute/></Suspense></EntryBoundary>;
}

function EntryRoute() {
  const { status, profile } = useSession();
  const [coachSignup, setCoachSignup] = useState(() => isCoachSignup(window.location.search));
  // Which workspace the next failure belongs to; never which person it is.
  useEffect(() => { setMonitorContext({ role: profile?.role ?? 'unknown' }); }, [profile?.role]);
  // An account change ends the monitoring session, including a same-role switch.
  useEffect(() => { startMonitorSession(); }, [profile?.id]);
  const continueSession = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('coach');
    window.history.replaceState(null, '', url.toString());
    setCoachSignup(false);
  };
  if (status === 'local') return <LocalApp />;
  if (status === 'loading') return <LoadingScreen />;
  if (status === 'signed-out') return <SignedOut />;
  if (coachSignup && isCoachSignup(window.location.search) && (status === 'ready' || status === 'no-access')) return <CoachInviteSessionScreen onContinue={continueSession} />;
  if (status === 'no-access') return <NoAccessScreen />;
  if (status === 'invite') return <AcceptInvitationScreen />;
  if (status === 'reset') return <NewPasswordScreen />;
  if (status === 'reset-complete') return <ResetCompleteScreen />;
  return <CloudApp key={profile!.id} profile={profile!} />;
}

/** Invite links (?ref=CODE) show the referral form; everyone else sees sign-in. */
function SignedOut() {
  const [code, setCode] = useState(() => refCodeFromUrl());
  if (code) return <ReferralLanding code={code} onSignIn={() => setCode(null)} />;
  return <AuthScreen />;
}
