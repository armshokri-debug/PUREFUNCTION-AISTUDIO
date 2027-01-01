import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { PostureReports } from './components/PostureReports';
import { supabase } from './cloud/supabase';
import { publishWorkspaceChange, refreshTarget, startLiveSync } from './cloud/liveSync';
import { ProfilePhotoButton } from './components/client/ProfilePhotoButton';
import { useSession, Profile } from './cloud/Session';
import { LoadingScreen } from './cloud/AuthScreen';
import { ClientsStore, SyncState, useCloudClientsStore } from './cloud/useClientsStore';
import { ExerciseLibraryProvider } from './state/ExerciseLibrary';
import { deleteClientRemote } from './cloud/deleteClient';
import { DeleteAccountButton } from './components/DeleteAccountButton';
import {
  canPermanentlyDeleteClient,
  createClientProfile,
  findDuplicateClientByEmail
} from './lib/clients';
import type { DeleteClientOutcome } from './components/coach/ClientDeleteModal';
import {
  Users,
  BookOpen,
  Dumbbell,
  MessageCircle,
  CalendarCheck,
  Gift,
  TrendingUp,
  Smartphone,
  Monitor,
  LogOut,
  Cloud,
  CloudOff,
  Loader2,
  UserPlus,
  UserRoundCog
} from 'lucide-react';
import {
  ClientProfile,
  ClientSection,
  ClientTab,
  CoachTab,
  Exercise,
  Role
} from './types';
import {
  addDays,
  adherence,
  blankWorkout,
  defaultBlockFor,
  startOfWeek,
  todayISO,
  upsertWorkout,
  workoutOn
} from './lib/workouts';
import { ClientAvatar, PureFunctionLogo } from './components/VisualAssets';
import { ClientsView } from './components/coach/ClientsView';
import { ClientDetail } from './components/coach/ClientDetail';
import { CoachMessages, ClientMessages, useUnreadCount } from './components/MessagesView';
import { ProgramTemplate, applyProgramTemplate, copyTemplateWorkoutToClient } from './lib/programTemplates';
import {
  copyWorkoutSelection,
  moveWorkoutSelectionBetweenClients,
  type WorkoutSelectionBlocker,
  type WorkoutSelectionOutcome,
  type WorkoutSelectionPair
} from './lib/workoutSelection';
import { canCreateTestClient, createTestClient } from './lib/testClient';
import { CoachNotesCard } from './components/client/CoachNotesCard';
import { MembershipCard } from './components/client/MembershipCard';
import { InstallCard } from './components/client/InstallCard';
import { ClientTodayView } from './components/client/ClientTodayView';
import { ClientWorkspaceNavigation } from './components/coach/ClientWorkspaceNavigation';
import { ClientTrainingContext } from './components/coach/ClientTrainingContext';
import { GoalsPanel } from './components/coach/GoalsPanel';
import { useNavigationEntrance } from './lib/useNavigationEntrance';
import { hapticTap } from './lib/native';

const CoachAccounts = lazy(() => import('./components/coach/CoachAccounts').then(m => ({ default: m.CoachAccounts })));
const FoodDiary = lazy(() => import('./components/FoodDiary').then(m => ({ default: m.FoodDiary })));
const NutritionTodayCard = lazy(() => import('./components/NutritionPanel').then(m => ({ default: m.NutritionTodayCard })));
const ReferView = lazy(() => import('./components/client/ReferView').then(m => ({ default: m.ReferView })));
const ReferralsPanel = lazy(() => import('./components/coach/ReferralsPanel').then(m => ({ default: m.ReferralsPanel })));
const ProgramsView = lazy(() => import('./components/coach/ProgramsView').then(m => ({ default: m.ProgramsView })));
const ProgramTemplates = lazy(() => import('./components/coach/ProgramTemplates').then(m => ({ default: m.ProgramTemplates })));
const TrainerProgramLibrary = lazy(() => import('./components/coach/TrainerProgramLibrary').then(m => ({ default: m.TrainerProgramLibrary })));
const ExerciseLibraryView = lazy(() => import('./components/coach/ExerciseLibraryView').then(m => ({ default: m.ExerciseLibraryView })));
const ClientProgressView = lazy(() => import('./components/client/ClientProgressView').then(m => ({ default: m.ClientProgressView })));
const tabFallback = <p role="status" className="text-sm text-gray-500 py-10 text-center">Loading…</p>;

const COACH_NAV_ITEMS: {
  id: CoachTab;
  label: string;
  shortLabel: string;
  icon: React.FC<{ className?: string }>;
}[] = [
  { id: 'clients', label: 'Clients', shortLabel: 'Clients', icon: Users },
  { id: 'coaches', label: 'Coaches', shortLabel: 'Coaches', icon: UserRoundCog },
  { id: 'library', label: 'Library', shortLabel: 'Library', icon: BookOpen },
  { id: 'programs', label: 'Programs', shortLabel: 'Programs', icon: Dumbbell },
  { id: 'messages', label: 'Messages', shortLabel: 'Messages', icon: MessageCircle }
];

/* ===========================================================================
 * Entry: local demo (no cloud configured) or signed-in cloud workspace
 * ======================================================================== */

export function CloudApp({ profile }: { profile: Profile }) {
  const { signOut } = useSession();
  const store = useCloudClientsStore(profile);
  const reviewDraft = store.reviewDraft;
  const [recoveryStatus, setRecoveryStatus] = useState('');
  const [recovering, setRecovering] = useState(false);
  const downloadPending = () => {
    const data = store.exportPendingDrafts();
    const url = URL.createObjectURL(new Blob([JSON.stringify({ saved: false, ...data }, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'pure-function-unsaved-changes.json';
    link.click(); URL.revokeObjectURL(url);
  };
  if (!store.loaded) return <LoadingScreen label="Loading your data…" />;
  if (store.loadError) return <div className="max-w-md mx-auto p-6 break-words" role="alert">
    <h1 className="text-xl font-bold mb-3">Data needs a fresh load</h1>
    <p>{store.loadError}</p>
    <p className="text-sm my-3">Changes are not confirmed saved. Download a private copy of your unsaved work before reloading.</p>
    {store.clients.length > 0 && <button className="block min-h-[44px] underline" onClick={() => {
      const url = URL.createObjectURL(new Blob([JSON.stringify({ saved: false, clients: store.clients }, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'pure-function-unsaved-changes.json'; link.click(); URL.revokeObjectURL(url);
    }}>Download unsaved changes</button>}
    <button className="block min-h-[44px] underline" onClick={() => window.location.reload()}>Reload latest data</button>
    <button className="block min-h-[44px] underline" onClick={() => void signOut()}>Sign out</button>
  </div>;
  return (
    <ExerciseLibraryProvider>
      {store.heldRecords.length > 0 && (
        <div role="alert" aria-live="polite" className="max-w-5xl mx-auto px-4 pt-3">
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <h2 className="font-semibold">Some changes need review</h2>
            <p className="mb-2">
              These records could not be confirmed saved. Nothing was overwritten and other records keep saving.
            </p>
            <ul className="list-disc pl-5 space-y-1">
              {store.heldRecords.map(record => {
                const duplicate = record.kind === 'client' && record.intent === 'create' && record.code === '23505';
                const shadow = duplicate ? store.clients.find(client => client.id === record.id) : undefined;
                return <li key={`${record.kind}-${record.id}`} className="min-w-0">
                  <p>{record.message}</p>
                  {Boolean(shadow?.workouts?.length) && store.recoverDuplicateWorkouts ? (
                    <button type="button" disabled={recovering} className="min-h-[44px] underline" onClick={async () => {
                      if (!window.confirm('Recover planned workouts to the existing client with the same email? Existing workouts are protected. Client profile changes are not merged; download unsaved changes first if you need them.')) return;
                      setRecovering(true);
                      setRecoveryStatus('');
                      try {
                        await store.recoverDuplicateWorkouts!(record.id);
                        setRecoveryStatus('Planned workouts recovered to the existing client.');
                      } catch (error) {
                        setRecoveryStatus(error instanceof Error ? error.message : 'Unable to confirm recovery.');
                      } finally { setRecovering(false); }
                    }}>Recover planned workouts to existing client</button>
                  ) : duplicate ? (
                    <p className="text-xs">A client with this email already exists. Reload latest data, or ask the Head Coach for Shared access if another coach owns this client. Download the local draft for review.</p>
                  ) : <button type="button" className="min-h-[44px] underline" onClick={() => store.retryHeldRecord(record.kind, record.id)}>
                    Retry this save
                  </button>}
                </li>;
              })}
            </ul>
            <button type="button" className="block min-h-[44px] underline" onClick={downloadPending}>Download unsaved changes</button>
            <button className="mt-2 min-h-[32px] underline" onClick={() => window.location.reload()}>
              Reload latest data
            </button>
          </div>
        </div>
      )}
      {recoveryStatus && <p role="status" className="mx-auto max-w-5xl px-4 py-2 text-sm">{recoveryStatus}</p>}
      {store.draftStorageWarning && (
        <div role="alert" className="max-w-5xl mx-auto px-4 pt-3">
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p>{store.draftStorageWarning}</p>
            <button type="button" className="min-h-[44px] underline" onClick={() => {
              const data = store.exportPendingDrafts();
              const url = URL.createObjectURL(new Blob([JSON.stringify({ saved: false, ...data }, null, 2)], { type: 'application/json' }));
              const link = document.createElement('a'); link.href = url; link.download = 'pure-function-unsaved-changes.json'; link.click(); URL.revokeObjectURL(url);
            }}>Download unsaved changes</button>
          </div>
        </div>
      )}
      {store.recoverableDraft && (
        <div role="status" aria-live="polite" className="max-w-5xl mx-auto px-4 pt-3">
          <div className="rounded-xl border border-sky-300 bg-sky-50 p-3 text-sm text-sky-900">
            <h2 className="font-semibold">Unsaved changes kept from your last session</h2>
            <p className="mb-2">
              {store.recoverableDraft.notice ?? <>Work that had not finished saving was kept on this device for this account. It was not applied
              automatically; stale or conflicting entries are set aside for review when you restore.</>}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="min-h-[44px] px-4 rounded-xl bg-[#111827] text-white font-semibold text-xs cursor-pointer"
                onClick={store.restoreDrafts}
              >
                Restore unsaved changes
              </button>
              <button
                type="button"
                className="min-h-[44px] px-4 rounded-xl border border-sky-300 bg-white text-sky-900 font-semibold text-xs cursor-pointer"
                onClick={store.discardDrafts}
              >
                Discard
              </button>
            </div>
          </div>
        </div>
      )}
      {reviewDraft && <div className="max-w-5xl mx-auto px-4 pt-3">
        <button type="button" className="min-h-[44px] text-sm underline" onClick={() => {
          const scopedClients = new Set((store.rosterSummaries ?? store.clients).map(client => client.id));
          const visible = {
            clients: reviewDraft.clients.filter(entry => scopedClients.has(entry.id)),
            workouts: reviewDraft.workouts.filter(entry => scopedClients.has(entry.clientId)),
          };
          const url = URL.createObjectURL(new Blob([JSON.stringify(visible, null, 2)], { type: 'application/json' }));
          const link = document.createElement('a');
          link.href = url; link.download = 'pure-function-draft-review.json'; link.click();
          URL.revokeObjectURL(url);
        }}>Download draft entries for manual review</button>
      </div>}
      <Workspace store={store} profile={profile} />
    </ExerciseLibraryProvider>
  );
}

const SyncBadge: React.FC<{ sync: SyncState; railOnTablet?: boolean }> = ({ sync, railOnTablet = false }) => {
  const map = {
    saved: { icon: <Cloud className="w-3.5 h-3.5" />, text: 'Saved', cls: 'text-gray-400' },
    saving: { icon: <Loader2 className="w-3.5 h-3.5 animate-spin" />, text: 'Saving…', cls: 'text-gray-500' },
    error: { icon: <CloudOff className="w-3.5 h-3.5" />, text: 'Not saved — check connection / Save now', cls: 'text-red-600' },
    offline: { icon: <CloudOff className="w-3.5 h-3.5" />, text: 'Offline — will save', cls: 'text-[#B45309]' }
  }[sync];
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] font-medium ${map.cls}`}
      role="status"
      aria-live="polite"
      title={map.text}
    >
      {map.icon}
      <span className={railOnTablet ? 'hidden lg:inline' : ''}>{map.text}</span>
    </span>
  );
};

const NoClientsYet: React.FC<{ onAdd: () => void }> = ({ onAdd }) => (
  <div className="max-w-md mx-auto text-center py-20">
    <div className="w-14 h-14 rounded-2xl bg-[#FEF3C7] flex items-center justify-center mx-auto mb-4">
      <UserPlus className="w-6 h-6 text-[#B45309]" />
    </div>
    <h2 className="text-xl font-bold text-[#111827] mb-1">Add your first client</h2>
    <p className="text-sm text-gray-500 mb-5">
      Add a client with their email. When they create an account with that email, they see their own program.
    </p>
    <button onClick={onAdd} className="bg-[#111827] text-white text-sm font-semibold px-5 py-3 rounded-xl cursor-pointer">
      Go to Clients
    </button>
  </div>
);

/** Tiny helpers: remember which page/client was open (per browser tab session). */
function readSaved(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeSaved(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the page just won't be remembered */
  }
}

export function Workspace({ store, profile }: { store: ClientsStore; profile: Profile | null }) {
  const { signOut } = useSession();
  const { clients: hydratedClients, rosterSummaries, loadClient, setClients, sync } = store;
  const fullClients = useMemo(() => new Map(hydratedClients.map(client => [client.id, client])), [hydratedClients]);
  const clients = useMemo(() => {
    if (!rosterSummaries) return hydratedClients;
    const roster = new Map(rosterSummaries.map(summary => {
      const projected = createClientProfile({
        name: summary.name, email: summary.email,
        phaseNumber: summary.phaseNumber as ClientProfile['phaseNumber'],
        phaseName: summary.phaseName as ClientProfile['phaseName']
      });
      const client: ClientProfile = {
        ...projected, id: summary.id, currentWeek: summary.currentWeek, avatarId: summary.avatarId,
        photoUrl: summary.photoUrl, archived: summary.archived, invitedAt: summary.invitedAt,
        isTestClient: summary.isTestClient, adherenceCompleted: summary.adherenceCompleted,
        adherenceTotal: summary.adherenceTotal
      };
      return [client.id, fullClients.get(client.id) ?? client] as const;
    }));
    // Local creates are visible immediately while autosave acknowledges them.
    for (const client of hydratedClients) if (!roster.has(client.id)) roster.set(client.id, client);
    return [...roster.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [fullClients, hydratedClients, rosterSummaries]);
  const dashboardProjections = useMemo(() => rosterSummaries && new Map(rosterSummaries
    .filter(row => !fullClients.has(row.id)).map(row => [row.id, row])), [rosterSummaries, fullClients]);
  const isClientUser = profile?.role === 'client';
  const [roleState, setRole] = useState<Role>(isClientUser ? 'client' : 'coach');
  const role: Role = profile ? profile.role : roleState;
  const [coachTab, setCoachTab] = useState<CoachTab>(() => {
    const saved = readSaved('pf.coachTab');
    return COACH_NAV_ITEMS.some((i) => i.id === saved) ? (saved as CoachTab) : 'clients';
  });
  const [headAccess, setHeadAccess] = useState<{ id: string; allowed: boolean } | null>(null);
  const coachId = profile?.role === 'coach' ? profile.id : null;
  const canManageCoaches = !!coachId && headAccess?.id === coachId && headAccess.allowed;
  const coachNavItems = COACH_NAV_ITEMS.filter(item => item.id !== 'coaches' || canManageCoaches);
  useEffect(() => {
    if (!supabase || !coachId) return;
    let live = true;
    void supabase.rpc('pf_head_coach').then(({ data, error }) => {
      if (live) setHeadAccess({ id: coachId, allowed: !error && data === true });
    });
    return () => { live = false; };
  }, [coachId]);
  useEffect(() => {
    if (coachTab === 'coaches' && (!coachId || (headAccess?.id === coachId && !headAccess.allowed))) setCoachTab('clients');
  }, [coachTab, coachId, headAccess]);
  const [clientTab, setClientTab] = useState<ClientTab>('today');
  const [ownSection, setOwnSection] = useState<ClientSection>('exercises');
  const [selectedClientIdState, setSelectedClientId] = useState<string>(() => {
    const saved = readSaved('pf.clientId');
    return saved && clients.some((c) => c.id === saved) ? saved : clients[0]?.id ?? '';
  });
  useEffect(() => writeSaved('pf.coachTab', coachTab), [coachTab]);
  const [clientOpen, setClientOpen] = useState<boolean>(() => readSaved('pf.clientOpen') === '1');
  const [clientSection, setClientSection] = useState<ClientSection>(() => (readSaved('pf.clientSection') as ClientSection) || 'exercises');
  useEffect(() => writeSaved('pf.clientOpen', clientOpen ? '1' : '0'), [clientOpen]);
  useEffect(() => writeSaved('pf.clientSection', clientSection), [clientSection]);
  useEffect(() => writeSaved('pf.clientId', selectedClientIdState), [selectedClientIdState]);
  const selectedClientId = isClientUser ? profile!.clientId ?? '' : selectedClientIdState;
  const [clientPreviewFrame, setClientPreviewFrame] = useState<boolean>(false);
  // Render exactly one profile-photo editor across the responsive header layouts.
  const [desktopClientViewport,setDesktopClientViewport] = useState(() => window.matchMedia('(min-width: 768px)').matches);
  useEffect(() => {
    const media=window.matchMedia('(min-width: 768px)');
    const update=()=>setDesktopClientViewport(media.matches);
    update();
    media.addEventListener('change',update);
    return ()=>media.removeEventListener('change',update);
  },[]);
  const clientUsesSidebar=desktopClientViewport&&!clientPreviewFrame;
  const [signingOut, setSigningOut] = useState(false);
  const [signOutWarning, setSignOutWarning] = useState(false);

  const liveStore = useRef(store);
  useEffect(() => { liveStore.current = store; });
  const liveUserId = profile?.id;
  useEffect(() => {
    if (!liveUserId || !supabase) return;
    const sb = supabase;
    let active = true;
    const live = startLiveSync({
      client: sb,
      userId: liveUserId,
      onReconnect: () => {
        if (active) void liveStore.current.refreshRoster();
      },
      onChange: change => {
        // The store holds roster refreshes until local changes are saved.
        if (change.table === 'coach_client_assignments') {
          publishWorkspaceChange(liveUserId, change);
          // Revoke a cached profile even when unrelated unsaved work defers the roster refresh.
          void sb.from('clients').select('id').eq('id', change.clientId).maybeSingle().then(({ data, error }) => {
            if (!active) return;
            if (!error && !data) liveStore.current.forgetClient(change.clientId);
            void liveStore.current.refreshRoster(change.clientId);
          });
        } else if (refreshTarget(change) === 'roster') void liveStore.current.refreshRoster(change.clientId);
        else publishWorkspaceChange(liveUserId, change);
      }
    });
    return () => { active = false; live.stop(); };
  }, [liveUserId]);


  const handleSignOut = async () => {
    if (signingOut) return;
    if (!profile) {
      await signOut();
      return;
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    setSigningOut(true);
    setSignOutWarning(false);
    const saved = await store.flush();
    setSigningOut(false);
    if (saved) {
      await signOut();
    } else {
      setSignOutWarning(true);
    }
  };

  const selectedIdentity = clients.find(client => client.id === selectedClientId) || (isClientUser ? undefined : clients[0]);
  const selectedClient = selectedIdentity && fullClients.get(selectedIdentity.id);
  const [failedClient, setFailedClient] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const detailId = (isClientUser || clientOpen || coachTab === 'programs') ? selectedIdentity?.id : undefined;
  const detailReady = detailId !== undefined && fullClients.has(detailId);
  useEffect(() => {
    if (!loadClient || !detailId || detailReady) return;
    let active = true;
    setFailedClient(null);
    void loadClient(detailId).then(ok => { if (active && !ok) setFailedClient(detailId); });
    return () => { active = false; };
  }, [detailId, detailReady, loadClient, loadAttempt]);
  const canPreviewClient = !profile && !!selectedClient;
  const unreadCount = useUnreadCount(role, role === 'client' ? selectedClient?.id ?? null : null);

  // Cloud: which clients have created their account (for Send Invite / Resend Invite / Active).
  const [joinedIds, setJoinedIds] = useState<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (!supabase || profile?.role !== 'coach' || coachTab !== 'clients' || clientOpen) return;
    let cancelled = false;
    const fetchJoined = async () => {
      if (document.visibilityState === 'hidden') return;
      const { data, error } = await supabase!.rpc('pf_joined_client_ids');
      if (cancelled) return;
      if (error || !data) { setJoinedIds(undefined); return; }
      const next = new Set(data as string[]);
      setJoinedIds((cur) => (cur && cur.size === next.size && [...next].every((id) => cur.has(id)) ? cur : next));
    };
    void fetchJoined();
    window.addEventListener('focus', fetchJoined);
    const interval = window.setInterval(() => void fetchJoined(), 30_000);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', fetchJoined);
      window.clearInterval(interval);
    };
  }, [profile, coachTab, clientOpen, clients.length]);

  // Signed in: drop the invite parameter from the address bar.
  useEffect(() => {
    if (profile && window.location.search.includes('join=')) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, [profile]);

  const handleUpdateClient = (updated: ClientProfile) => {
    setClients((prev) =>
      prev.map((c) => (c.id === updated.id ? updated : c))
    );
  };

  const handleSelectClient = (clientId: string, section: ClientSection = 'exercises') => {
    setSelectedClientId(clientId);
    setClientSection(section);
    setClientOpen(true);
    setCoachTab('clients');
  };

  const showTestClientButton = canCreateTestClient();
  const allowPermanentDelete = canPermanentlyDeleteClient();

  const handleAddClient = (newClientData: {
    name: string;
    email: string;
    phaseNumber: 1 | 2 | 3 | 4;
    phaseName: ClientProfile['phaseName'];
  }) => {
    if (findDuplicateClientByEmail(clients, newClientData.email)) return;
    const created = createClientProfile(newClientData);
    setClients((prev) => [created, ...prev]);
    setSelectedClientId(created.id);
    return created.id;
  };

  const handleCreateTestClient = () => {
    if (!showTestClientButton || clients.some((c) => c.isTestClient)) return;
    const sample = createTestClient();
    setClients((prev) => [sample, ...prev]);
    setSelectedClientId(sample.id);
  };

  const deleteClientRecord = async (
    id: string,
    opts: { isTestOnly?: boolean; confirmName?: string }
  ): Promise<DeleteClientOutcome> => {
    const target = clients.find((c) => c.id === id);
    if (!target) return { ok: false, error: 'Client not found.', retryable: false };
    if (opts.isTestOnly && !target.isTestClient) {
      return { ok: false, error: 'Only test clients can be deleted here.', retryable: false };
    }

    if (profile && supabase) {
      if (!target.isTestClient && !allowPermanentDelete) {
        return {
          ok: false,
          error: 'Permanent deletion is disabled until safe server cleanup is enabled. Use Archive instead.',
          retryable: false
        };
      }
      const flushed = await store.flush();
      if (!flushed) {
        return {
          ok: false,
          error: 'Recent changes have not finished saving yet. Wait a moment and try again.',
          retryable: true
        };
      }
      const result = await deleteClientRemote({
        clientId: id,
        confirm: true,
        confirmName: target.isTestClient ? undefined : opts.confirmName
      });
      if (!result.ok) {
        return { ok: false, error: result.error, retryable: result.retryable };
      }
      store.forgetClient(id);
      setJoinedIds((prev) => {
        if (!prev || !prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    } else {
      store.forgetClient(id);
    }

    if (selectedClientIdState === id) {
      setSelectedClientId('');
      setClientOpen(false);
    }
    return { ok: true };
  };

  const handleDeleteTestClient = (id: string) => deleteClientRecord(id, { isTestOnly: true });

  const handleDeleteClient = (id: string, confirmName: string) =>
    deleteClientRecord(id, { confirmName });

  const handleApplyTemplate = async (template: ProgramTemplate, ids: string[], start: string) => {
    for (const id of ids) {
      if (loadClient && !(await loadClient(id))) throw Error('Unable to load the selected client. Try again.');
    }
    let applied: { copied: number; skipped: number } = { copied: 0, skipped: 0 };
    setClients((prev) => {
      const result = applyProgramTemplate(prev, template, ids, start);
      applied = result;
      return result.clients;
    });
    return applied;
  };

  const handleCopyTemplateWorkout = async (template: ProgramTemplate, dayOffset: number, clientId: string, date: string) => {
    if (loadClient && !(await loadClient(clientId))) throw Error('Unable to load the selected client. Try again.');
    let copied: { copied: number; skipped: number } = { copied: 0, skipped: 0 };
    setClients((prev) => {
      const result = copyTemplateWorkoutToClient(prev, template, dayOffset, clientId, date);
      copied = result;
      return result.clients;
    });
    return copied;
  };

  /** Batch copy of selected workouts into another client's calendar. The
   * destination is loaded first, only that client changes in the store, and
   * occupied destination days are skipped by the shared pure rules. The result
   * is resolved from the store's latest list, so it is exact even when the
   * store applies updates during React's render. */
  const handleCopyWorkoutSelection = async (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ): Promise<WorkoutSelectionOutcome> => {
    if (targetClientId !== sourceClientId && loadClient && !(await loadClient(targetClientId))) {
      throw Error('Unable to load the selected client. Try again.');
    }
    return new Promise<WorkoutSelectionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: WorkoutSelectionOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      setClients((prev) => {
        const source = prev.find((c) => c.id === sourceClientId);
        const destination = prev.find((c) => c.id === targetClientId);
        if (!source || !destination) {
          const blockers: WorkoutSelectionBlocker[] = pairs.map((pair) => ({
            sourceDate: pair.sourceDate, targetDate: pair.targetDate, reason: 'source-missing' as const
          }));
          finish({ changed: 0, skipped: pairs.length, blockers });
          return prev;
        }
        const result = copyWorkoutSelection(source, destination, pairs);
        finish({ changed: result.changed, skipped: result.skipped, blockers: result.blockers });
        if (result.changed === 0) return prev;
        return prev.map((c) => (c.id === targetClientId ? result.client : c));
      });
    });
  };

  /** Moves selected workouts to another client's calendar. The destination is
   * loaded first, only the source and destination change in the store, and a
   * blocked destination leaves both clients untouched. The source workout keeps
   * its stable ID; the version-checked row update moves its client_id in place. */
  const handleMoveWorkoutSelection = async (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ): Promise<WorkoutSelectionOutcome> => {
    if (targetClientId !== sourceClientId && loadClient && !(await loadClient(targetClientId))) {
      throw Error('Unable to load the selected client. Try again.');
    }
    return new Promise<WorkoutSelectionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: WorkoutSelectionOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      setClients((prev) => {
        const source = prev.find((c) => c.id === sourceClientId);
        const destination = prev.find((c) => c.id === targetClientId);
        if (!source || !destination) {
          const blockers: WorkoutSelectionBlocker[] = pairs.map((pair) => ({
            sourceDate: pair.sourceDate, targetDate: pair.targetDate, reason: 'source-missing' as const
          }));
          finish({ changed: 0, skipped: pairs.length, blockers });
          return prev;
        }
        const result = moveWorkoutSelectionBetweenClients(source, destination, pairs);
        finish({ changed: result.changed, skipped: result.skipped, blockers: result.blockers });
        if (result.changed === 0) return prev;
        return prev.map((c) => (
          c.id === sourceClientId ? result.source :
          c.id === targetClientId ? result.destination : c
        ));
      });
    });
  };

  const handleAddExerciseToClientWorkout = async (
    clientId: string,
    date: string,
    exercise: Exercise
  ) => {
    if (loadClient && !(await loadClient(clientId))) throw Error('Unable to load the selected client. Try again.');
    setClients((prev) =>
      prev.map((c) => {
        if (c.id !== clientId) return c;
        const existing = workoutOn(c, date) ?? blankWorkout(date);
        return upsertWorkout(c, {
          ...existing,
          blocks: [...existing.blocks, defaultBlockFor(exercise)]
        });
      })
    );
  };

  const showingRoster = role === 'coach' && coachTab === 'clients' && !(clientOpen && selectedClient);
  const coachDestination = coachTab === 'clients' && clientOpen && selectedClient
    ? 'client:' + selectedClient.id : coachTab;
  const entrance = useNavigationEntrance<HTMLElement>(role === 'coach'
    ? 'coach:' + coachDestination
    : 'client:' + clientTab + (clientTab === 'today' ? ':' + ownSection : ''));
  const weekStart = startOfWeek(todayISO());
  // Roster-only work stays out of every other workspace and reuses the same
  // list during sync banner, focus and selection changes.
  const clientsWithStats = useMemo(() => {
    if (!showingRoster) return clients;
    const weekEnd = addDays(weekStart, 6);
    return clients.map((client) => {
      if (!fullClients.has(client.id)) return client;
      const { completed, scheduled } = adherence(client, weekStart, weekEnd);
      return { ...client, adherenceCompleted: completed, adherenceTotal: scheduled };
    });
  }, [clients, fullClients, showingRoster, weekStart]);

  const loadingClient = detailId && !detailReady && (
    <div className="py-8 text-sm text-gray-500" role="status">
      {failedClient === detailId ? <>
        Unable to load the selected client.{' '}
        <button className="min-h-[44px] underline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Try again</button>
      </> : 'Loading client history…'}
      {coachTab === 'clients' && clientOpen && (
        <button className="block min-h-[44px] underline" onClick={() => setClientOpen(false)}>Back to clients</button>
      )}
    </div>
  );

  return (
    <div
      className={`min-h-dvh bg-[#F7F8FA] text-[#111827] flex flex-col ${
        role === 'coach' ? 'pf-coach-shell md:flex-row' : `pf-client-shell ${clientPreviewFrame ? '' : 'md:flex-row'}`
      }`}
    >
      {/* =====================================================================
          COACH DESKTOP SIDEBAR (Matches Mockups 1–9)
         ===================================================================== */}
      {role === 'coach' && (
        <aside data-pf-premium-sidebar className="pf-premium-sidebar no-print hidden md:flex md:w-[84px] lg:w-60 md:flex-col md:sticky md:top-0 md:h-dvh md:shrink-0 md:overflow-y-auto border-r border-white/10 px-2 lg:px-4 py-6 justify-between select-none z-30">
          <div>
            {/* Brand Logo placed directly above Clients */}
            <div
              onClick={() => setCoachTab('clients')}
              className="px-1 lg:px-3 pt-1 pb-7 cursor-pointer flex justify-center lg:block"
            >
              <span className="lg:hidden pf-sidebar-logo"><PureFunctionLogo compact darkBg /></span>
              <span className="hidden lg:block"><PureFunctionLogo darkBg /></span>
            </div>

            {/* Primary Navigation Links */}
            <nav aria-label="Coach navigation" className="space-y-1.5">
              {coachNavItems.map((item) => {
                const Icon = item.icon;
                const isActive = coachTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      void hapticTap();
                      if (item.id === 'clients') setClientOpen(false);
                      setCoachTab(item.id);
                    }}
                    title={item.label}
                    aria-current={isActive ? 'page' : undefined}
                    className={`w-full flex items-center justify-center lg:justify-between px-1 lg:px-4 py-2 lg:py-2.5 rounded-2xl lg:rounded-full text-[11px] lg:text-sm pf-navigation-action cursor-pointer ${
                      isActive
                        ? 'pf-sidebar-selected text-white font-semibold'
                        : 'pf-sidebar-link text-gray-200 font-medium'
                    }`}
                  >
                    <div className="flex flex-col lg:flex-row items-center gap-1 lg:gap-3">
                      <Icon
                        className={`w-5 h-5 lg:w-4 lg:h-4 ${
                          isActive ? 'text-[#FFC809]' : 'text-gray-300'
                        }`}
                      />
                      <span className="whitespace-nowrap">
                        <span className="lg:hidden">{item.shortLabel}</span>
                        <span className="hidden lg:inline">{item.label}</span>
                      {item.id === 'messages' && unreadCount > 0 && (
                        <span aria-label={`${unreadCount} unread messages`} className="inline-flex min-w-5 h-5 px-1 rounded-full bg-[#FFC809] text-[#111827] font-bold text-[11px] items-center justify-center">{unreadCount > 99 ? '99+' : unreadCount}</span>
                      )}
                      </span>
                    </div>
                    {isActive && (
                      <span className="hidden lg:block w-2 h-2 rounded-full bg-[#FFC809] shrink-0" />
                    )}
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Bottom Active Client Context + Role Switcher (Coach / Client) */}
          <div className="pf-sidebar-account space-y-3 pt-4 border-t border-white/10">
            {selectedClient && (
              <div className="px-0 lg:px-2 flex items-center justify-center lg:justify-start gap-2.5" title={`Active client: ${selectedClient.name}`}>
                <ClientAvatar
                  photoUrl={selectedClient.photoUrl}
                  name={selectedClient.name}
                  size="sm"
                />
                <div className="min-w-0 hidden lg:block">
                  <div className="text-[11px] font-medium text-gray-300">Active Client</div>
                  <div className="text-xs font-semibold text-white truncate">
                    {selectedClient.name}
                  </div>
                </div>
              </div>
            )}

            {/* Role Toggle Pill (coach can preview the client's view) */}
            {!profile && <div className="bg-gray-300/75 p-1 rounded-xl grid grid-cols-1 lg:grid-cols-2 gap-1">
              <button
                onClick={() => setRole('coach')}
                className="py-1.5 rounded-lg text-[11px] lg:text-xs font-semibold transition-colors cursor-pointer bg-white text-[#111827] shadow-2xs"
              >
                Coach
              </button>
              <button
                onClick={() => setRole('client')}
                disabled={!canPreviewClient}
                title={profile ? "Preview this client's app" : undefined}
                className="py-1.5 rounded-lg text-[11px] lg:text-xs font-medium text-[#1F2937] hover:text-[#111827] disabled:opacity-40 transition-colors cursor-pointer"
              >
                Client
              </button>
            </div>

            }

            {profile && (
              <div className="px-0 lg:px-2 flex flex-col lg:flex-row items-center lg:justify-between gap-1 lg:gap-2">
                <div className="min-w-0">
                  <div className="hidden lg:block text-xs font-semibold text-white truncate" title={profile.email}>
                    {profile.displayName || profile.email}
                  </div>
                  <SyncBadge sync={sync} railOnTablet />
                </div>
                <button
                  onClick={() => void handleSignOut()}
                  disabled={signingOut}
                  aria-label="Sign out"
                  title="Sign out"
                  className="p-2 rounded-lg text-gray-300 hover:text-white hover:bg-white/10 cursor-pointer disabled:opacity-50"
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </aside>
      )}

      {/* =====================================================================
          MOBILE & CLIENT TOP BAR
         ===================================================================== */}
      <header
        className={`pf-app-header no-print flex items-center justify-between px-4 pb-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] bg-white border-b border-gray-200/80 sticky top-0 z-30 ${
          role === 'coach' ? 'md:hidden' : clientPreviewFrame ? 'w-full' : 'w-full md:hidden'
        }`}
      >
        <div
          onClick={() => {
            if (role === 'coach') setCoachTab('clients');
            else setClientTab('today');
          }}
          className="cursor-pointer"
        >
          <PureFunctionLogo compact />
        </div>

        <div className="flex items-center gap-2">
          {role === 'client' && (
            <button
              onClick={() => setClientPreviewFrame(!clientPreviewFrame)}
              title="Toggle mobile frame preview on desktop"
              className="hidden md:inline-flex items-center gap-1.5 text-xs font-medium text-gray-500 hover:text-[#111827] bg-gray-100 px-2.5 py-1.5 rounded-lg cursor-pointer"
            >
              {clientPreviewFrame ? (
                <>
                  <Monitor className="w-3.5 h-3.5" />
                  <span>Full width</span>
                </>
              ) : (
                <>
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>Phone frame</span>
                </>
              )}
            </button>
          )}

          {profile && <SyncBadge sync={sync} />}

          {role === 'client' && selectedClient && !clientUsesSidebar && (
            <ProfilePhotoButton client={selectedClient} onUpdateClient={handleUpdateClient} />
          )}

          {profile && isClientUser && <DeleteAccountButton onDeleted={signOut} />}

          {profile && (
            <button
              onClick={() => void handleSignOut()}
              disabled={signingOut}
              aria-label="Sign out"
              title="Sign out"
              className={`min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-[#111827] hover:bg-gray-100 cursor-pointer disabled:opacity-50 ${
                isClientUser ? '' : 'md:hidden'
              }`}
            >
              <LogOut className="w-4 h-4" />
            </button>
          )}

          {/* Role Switcher in Header */}
          {!profile && (
          <div className="bg-gray-100 p-0.5 rounded-xl inline-flex items-center">
            <button
              onClick={() => setRole('coach')}
              className={`min-h-[44px] px-3 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                role === 'coach'
                  ? 'bg-[#111827] text-white'
                  : 'text-gray-600 hover:text-[#111827]'
              }`}
            >
              Coach
            </button>
            <button
              onClick={() => setRole('client')}
              disabled={!canPreviewClient}
              className={`min-h-[44px] px-3 py-1 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 ${
                role === 'client'
                  ? 'bg-[#111827] text-white'
                  : 'text-gray-600 hover:text-[#111827]'
              }`}
            >
              Client
            </button>
          </div>
          )}
        </div>
      </header>

      {/* =====================================================================
          CLIENT RESPONSIVE NAVIGATION
         ===================================================================== */}
      {role === 'client' && (
        <nav aria-label="Client navigation" data-pf-client-sidebar className={`pf-client-nav no-print fixed bottom-0 inset-x-0 border-t border-white/10 z-40 pb-[env(safe-area-inset-bottom)] ${clientPreviewFrame ? '' : 'md:sticky md:top-0 md:bottom-auto md:inset-x-auto md:w-[84px] lg:w-60 md:h-dvh md:shrink-0 md:flex md:flex-col md:justify-between md:border-t-0 md:border-r md:px-2 lg:px-4 md:py-6 pf-client-desktop-nav'}`}>
          <div>
            {!clientPreviewFrame && <button type="button" aria-label="Pure Function home" onClick={()=>setClientTab('today')} className="hidden md:flex w-full justify-center lg:block lg:text-left px-1 lg:px-3 pt-1 pb-7 cursor-pointer">
              <span className="lg:hidden pf-sidebar-logo"><PureFunctionLogo compact darkBg /></span>
              <span className="hidden lg:block"><PureFunctionLogo darkBg /></span>
            </button>}
            <div className={`mx-auto grid grid-cols-4 gap-1.5 px-3 py-2 ${clientPreviewFrame ? 'max-w-md' : 'max-w-md md:max-w-none md:flex md:flex-col md:p-0 md:gap-1.5'}`}>
              {([
                { id: 'today', label: 'Today', icon: CalendarCheck },
                { id: 'progress', label: 'Progress', icon: TrendingUp },
                { id: 'messages', label: 'Chat', icon: MessageCircle },
                { id: 'refer', label: 'Refer', icon: Gift }
              ] as const).map((t) => {
                const Icon = t.icon;
                const active = clientTab === t.id;
                return <button key={t.id} type="button" onClick={() => { void hapticTap(); setClientTab(t.id); }} aria-current={active?'page':undefined} className={`pf-client-nav-item relative min-h-[44px] flex flex-col items-center justify-center gap-0.5 py-2 rounded-full text-[11px] font-semibold pf-navigation-action cursor-pointer ${clientPreviewFrame?'':'md:w-full md:gap-1 md:rounded-2xl lg:rounded-full lg:flex-row lg:justify-start lg:gap-3 lg:px-4 lg:py-2.5 lg:text-sm'} ${active?'pf-client-nav-selected':'text-gray-200 hover:bg-white/10'}`}>
                  <Icon className="w-4 h-4 shrink-0"/>
                  <span>{t.label}</span>
                  {t.id==='messages'&&unreadCount>0&&<span aria-label={`${unreadCount} unread messages`} className="absolute top-0 right-1 min-w-5 h-5 px-1 rounded-full bg-[#FFC809] text-[#111827] font-bold text-[11px]">{unreadCount>99?'99+':unreadCount}</span>}
                  {active&&!clientPreviewFrame&&<span aria-hidden="true" className="hidden lg:block ml-auto w-2 h-2 rounded-full bg-[#FFC809] shrink-0"/>}
                </button>;
              })}
            </div>
          </div>
          {!clientPreviewFrame&&<div className="hidden md:flex flex-col gap-2 border-t border-white/10 pt-3">
            {selectedClient&&<div className="flex flex-col lg:flex-row items-center lg:justify-start gap-2 lg:px-2 min-w-0">
              <ClientAvatar name={selectedClient.name} photoUrl={selectedClient.photoUrl} size="sm"/>
              <div className="hidden lg:block min-w-0"><p className="text-xs font-semibold truncate">{selectedClient.name}</p><p className="text-[11px] text-gray-300">Client</p></div>
            </div>}
            <button type="button" onClick={()=>setClientPreviewFrame(true)} title="Toggle mobile frame preview on desktop" className="min-h-[44px] flex flex-col lg:flex-row items-center justify-center lg:justify-start gap-1 lg:gap-2 lg:px-2 text-[11px] lg:text-xs text-gray-200 rounded-xl hover:bg-white/10 cursor-pointer"><Smartphone className="w-4 h-4"/><span>Phone frame</span></button>
            {!profile&&<button type="button" onClick={()=>setRole('coach')} className="min-h-[44px] rounded-xl bg-white/10 text-xs font-semibold">Coach</button>}
            {profile&&<div className="flex flex-col lg:flex-row items-center justify-between gap-1 lg:px-2"><SyncBadge sync={sync} railOnTablet/><button type="button" aria-label="Sign out" title="Sign out" onClick={()=>void handleSignOut()} disabled={signingOut} className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-gray-200 hover:bg-white/10 disabled:opacity-50"><LogOut className="w-4 h-4"/></button></div>}
          </div>}
        </nav>
      )}

      {/* =====================================================================
          MAIN VIEWPORT CANVAS
         ===================================================================== */}
      {role === 'coach' ? (
        <main ref={entrance} data-pf-page-panel={coachTab} className="pf-coach-main flex-1 min-w-0 pb-[calc(6rem+env(safe-area-inset-bottom))] md:pb-12">
          <div className="px-3 sm:px-5 lg:px-6 py-4 sm:py-5">
            <Suspense fallback={tabFallback}>
            {signOutWarning && (
              <div role="alert" className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-4 flex flex-wrap items-center justify-between gap-3 text-sm text-red-800">
                <span>Changes have not finished saving to the cloud. Signing out now could lose recent edits.</span>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => void handleSignOut()} className="min-h-[44px] px-4 rounded-xl bg-[#111827] text-white font-semibold text-xs cursor-pointer">
                    Retry save &amp; sign out
                  </button>
                  <button type="button" onClick={() => { setSignOutWarning(false); void signOut(); }} className="min-h-[44px] px-4 rounded-xl border border-red-300 bg-white text-red-800 font-semibold text-xs cursor-pointer">
                    Sign out anyway
                  </button>
                </div>
              </div>
            )}
            {coachTab === 'clients' && clientOpen && detailId && !selectedClient ? loadingClient : coachTab === 'clients' && clientOpen && selectedClient ? (
              <ClientDetail
                key={selectedClient.id}
                client={selectedClient}
                section={clientSection}
                onSection={setClientSection}
                onBack={() => setClientOpen(false)}
                onUpdateClient={handleUpdateClient}
                syncState={profile ? store.sync : undefined}
                onFlush={profile ? store.flush : undefined}
                onAssigned={() => void store.refreshRoster(selectedClient.id)}
                onAddExercise={handleAddExerciseToClientWorkout}
                copyTargets={clients}
                onLoadCopyTarget={loadClient}
                onCopyWorkoutSelection={handleCopyWorkoutSelection}
                onMoveWorkoutSelection={handleMoveWorkoutSelection}
              />
            ) : (
              coachTab === 'clients' && (
                <>
                  <ClientsView
                    clients={clientsWithStats}
                    fullClients={fullClients}
                    loadClient={loadClient}
                    dashboardProjections={dashboardProjections ?? undefined}
                    selectedClientId={selectedClientId}
                    onHighlightClient={setSelectedClientId}
                    onSelectClient={handleSelectClient}
                    onAddClient={handleAddClient}
                    showTestClientButton={showTestClientButton}
                    permanentDeleteEnabled={allowPermanentDelete}
                    onCreateTestClient={showTestClientButton ? handleCreateTestClient : undefined}
                    onDeleteClient={handleDeleteClient}
                    onDeleteTestClient={handleDeleteTestClient}
                    onUpdateClient={handleUpdateClient}
                    onEnsureSaved={profile ? store.flush : undefined}
                    joinedIds={joinedIds}
                    cloudMode={Boolean(supabase && profile)}
                    secondaryActions={supabase ? <ReferralsPanel clients={clients} /> : undefined}
                  />

                </>
              )
            )}

            {coachTab === 'coaches' && canManageCoaches && (
              <CoachAccounts onBeforeTransfer={store.flush}
                onOpenTemplates={() => setCoachTab('programs')}
                onTransferred={id => { void store.refreshRoster(id); }} />
            )}
            {coachTab === 'coaches' && !canManageCoaches && <p role="status" className="text-sm text-gray-500">Checking coach access…</p>}
            {coachTab === 'programs' && !!selectedIdentity && !selectedClient && loadingClient}
            {coachTab === 'programs' && !selectedIdentity && (
              <div className="space-y-4">
                <h1 className="text-2xl sm:text-[28px] font-bold tracking-tight">Programs</h1>
                <TrainerProgramLibrary clients={[]} fallback={<ProgramTemplates clients={[]} onApply={handleApplyTemplate} onFlush={profile ? store.flush : undefined} />} />
                <NoClientsYet onAdd={() => setCoachTab('clients')} />
              </div>
            )}
            {coachTab === 'programs' && selectedClient && (
              <ProgramsView
                clients={clients}
                client={selectedClient}
                onSelectClientId={setSelectedClientId}
                onUpdateClient={handleUpdateClient}
                syncState={profile ? store.sync : undefined}
                onFlush={profile ? store.flush : undefined}
                onApplyTemplate={handleApplyTemplate}
                onCopyTemplateWorkout={handleCopyTemplateWorkout}
                onCopyWorkoutSelection={handleCopyWorkoutSelection}
                onMoveWorkoutSelection={handleMoveWorkoutSelection}
                onLoadCopyTarget={loadClient}
                onAssigned={() => void store.refreshRoster(selectedClient.id)}
              />
            )}

            {coachTab === 'library' && (
              <ExerciseLibraryView
                clients={clients}
                selectedClient={selectedClient}
                onAddExerciseToClientWorkout={handleAddExerciseToClientWorkout}
              />
            )}

            {coachTab === 'messages' && <CoachMessages clients={clients} initialClientId={clientOpen ? selectedClient?.id : undefined} />}
            {/* Coaches keep account deletion (Apple 5.1.1(v)), but at the foot of the client list, not in the header. */}
            {profile && !isClientUser && coachTab === 'clients' && !clientOpen && (
              <div className="mt-10 border-t border-gray-200 pt-3 flex justify-center">
                <DeleteAccountButton onDeleted={signOut} />
              </div>
            )}
            </Suspense>
          </div>
        </main>
      ) : (
        /* CLIENT RESPONSIVE VIEWPORT */
        <main ref={entrance} data-pf-page-panel={clientTab} data-client-workspace className={`pf-client-main flex-1 min-w-0 pb-[calc(6rem+env(safe-area-inset-bottom))] pt-4 px-4 ${clientPreviewFrame ? '' : 'md:pb-8 md:px-5 md:pt-4 lg:px-6'}`}>
          <div
            className={
              clientPreviewFrame
                ? 'md:max-w-[430px] md:mx-auto md:bg-[#F7F8FA] md:rounded-[32px] md:border-[6px] md:border-[#111827] md:shadow-xl md:p-5 md:my-2'
                : 'max-w-xl md:max-w-3xl lg:max-w-7xl mx-auto w-full min-w-0'
            }
          >
            <Suspense fallback={tabFallback}>
            {clientUsesSidebar && selectedClient && <div className="hidden md:flex items-center justify-end mb-2"><ProfilePhotoButton client={selectedClient} onUpdateClient={handleUpdateClient} /></div>}
            {role === 'client' && !clientPreviewFrame && <InstallCard />}
            {signOutWarning && (
              <div role="alert" className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-4 space-y-2 text-sm text-red-800">
                <p>Recent workout changes could not be saved yet. Retry saving before signing out.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => void handleSignOut()} className="min-h-[44px] px-4 rounded-xl bg-[#111827] text-white font-semibold text-xs cursor-pointer">
                    Retry save &amp; sign out
                  </button>
                  <button type="button" onClick={() => { setSignOutWarning(false); void signOut(); }} className="min-h-[44px] px-4 rounded-xl border border-red-300 bg-white text-red-800 font-semibold text-xs cursor-pointer">
                    Sign out anyway
                  </button>
                </div>
              </div>
            )}
            {!!selectedClient && clientTab === 'today' && <div className="mb-3">
              <ClientWorkspaceNavigation variant="detail" activeSection={ownSection} onSelect={setOwnSection} />
            </div>}
            {!selectedClient ? (
              <div className="text-center text-sm text-gray-500 py-20">
                Your coach is setting up your profile. Pull to refresh in a moment.
              </div>
            ) : clientTab === 'today' && ownSection !== 'exercises' ? (
              <div className="space-y-3">
                {ownSection === 'assessment' && <PostureReports clientId={selectedClient.id} />}
                {ownSection === 'progression' && <ClientProgressView client={selectedClient} onUpdateClient={handleUpdateClient} wide={!clientPreviewFrame} />}
                {ownSection === 'goals' && <>
                  <ClientTrainingContext key={selectedClient.id} clientId={selectedClient.id} readOnly />
                  <GoalsPanel goals={selectedClient.goals ?? []} assessments={selectedClient.assessments ?? []} />
                </>}
                {ownSection === 'notes' && <CoachNotesCard key={selectedClient.id} client={selectedClient} workspace />}
                {ownSection === 'nutrition' && <>
                  <FoodDiary clientId={selectedClient.id} />
                  <NutritionTodayCard client={selectedClient} onUpdateClient={handleUpdateClient} />
                </>}
              </div>
            ) : clientTab === 'today' ? (
              <div data-client-today-layout className={`grid grid-cols-1 gap-3 items-start ${clientPreviewFrame ? '' : 'xl:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] xl:gap-4'}`}>
                <div data-client-today-workout className={`min-w-0 ${clientPreviewFrame ? '' : 'xl:order-1'}`}>
                  <ClientTodayView client={selectedClient} onUpdateClient={handleUpdateClient} wide={!clientPreviewFrame} />
                </div>
                <div data-client-today-support className={`pf-client-support space-y-3 min-w-0 ${clientPreviewFrame ? '' : 'xl:order-2'}`}>
                  <CoachNotesCard client={selectedClient} />
                  <PostureReports clientId={selectedClient.id} />
                  <FoodDiary clientId={selectedClient.id} />
                  <NutritionTodayCard client={selectedClient} onUpdateClient={handleUpdateClient} />
                  {isClientUser && <MembershipCard />}
                </div>
              </div>
            ) : clientTab === 'messages' ? (
              <ClientMessages clientId={selectedClient.id} wide={!clientPreviewFrame} />
            ) : clientTab === 'refer' ? (
              <ReferView firstName={selectedClient.name.split(' ')[0]} wide={!clientPreviewFrame} />
            ) : (
              <ClientProgressView client={selectedClient} onUpdateClient={handleUpdateClient} wide={!clientPreviewFrame} />
            )}
            </Suspense>
          </div>
        </main>
      )}

      {/* =====================================================================
          COACH MOBILE BOTTOM NAVIGATION BAR (< md)
         ===================================================================== */}
      {role === 'coach' && (
        <nav aria-label="Coach mobile navigation" className={`pf-mobile-coach-nav no-print md:hidden fixed bottom-0 inset-x-0 border-t border-white/10 z-40 grid ${canManageCoaches ? 'grid-cols-5' : 'grid-cols-4'} px-1 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]`}>
          {coachNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = coachTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  void hapticTap();
                  if (item.id === 'clients') setClientOpen(false);
                  setCoachTab(item.id);
                }}
                aria-current={isActive ? 'page' : undefined}
                className={`relative min-h-[44px] flex flex-col items-center justify-center py-1 rounded-xl pf-navigation-action cursor-pointer ${
                  isActive
                    ? 'pf-gold-action pf-glass-button bg-[#FFC809] text-[#111827] font-semibold'
                    : 'text-gray-200 font-medium'
                }`}
              >
                <div className="relative">
                  <Icon className="w-4 h-4" />
                  {isActive && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#FFC809] absolute -top-0.5 -right-1.5" />
                  )}
                </div>
                <span className="text-[11px] mt-0.5 truncate max-w-full px-0.5">
                  {item.shortLabel}
                </span>
                {item.id === 'messages' && unreadCount > 0 && (
                  <span aria-label={`${unreadCount} unread messages`} className="absolute top-0 right-1 rounded-full bg-[#FFC809] text-[#111827] min-w-5 h-5 px-1 text-[11px] font-bold">{unreadCount > 99 ? '99+' : unreadCount}</span>
                )}
              </button>
            );
          })}
        </nav>
      )}


    </div>
  );
}
