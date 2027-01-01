import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  Plus,
  X,
  ArrowLeft,
  ChevronRight,
  Send,
  Pencil,
  RotateCcw
} from 'lucide-react';
import { ClientInviteModal, type ClientModalMode } from './ClientInviteModal';
import { ClientActionMenu } from './ClientActionMenu';
import { ClientWorkspaceNavigation } from './ClientWorkspaceNavigation';
import { ClientDeleteModal, type DeleteClientOutcome } from './ClientDeleteModal';
import { ClientProfile, ClientSection } from '../../types';
import { useDialog } from '../../lib/useDialog';
import { ClientAvatar } from '../VisualAssets';
import { CoachDashboard } from './CoachDashboard';
import type { RosterDashboardProjection } from '../../lib/coachDashboard';
import { ClientOverview } from './ClientOverview';
import {
  duplicateClientEmailMessage,
  findDuplicateClientByEmail,
  getClientSnapshotStats
} from '../../lib/clients';
import { addDays, startOfWeek, todayISO } from '../../lib/workouts';

interface ClientsViewProps {
  clients: ClientProfile[];
  fullClients: ReadonlyMap<string, ClientProfile>;
  loadClient?: (id: string) => Promise<boolean>;
  dashboardProjections?: ReadonlyMap<string, RosterDashboardProjection>;
  selectedClientId: string;
  onHighlightClient?: (clientId: string) => void;
  onSelectClient: (clientId: string, targetTab?: ClientSection) => void;
  onAddClient: (newClient: {
    name: string;
    email: string;
    phaseNumber: 1 | 2 | 3 | 4;
    phaseName: ClientProfile['phaseName'];
  }) => string | void;
  onUpdateClient?: (updated: ClientProfile) => void;
  onEnsureSaved?: () => Promise<boolean>;
  showTestClientButton?: boolean;
  permanentDeleteEnabled?: boolean;
  onCreateTestClient?: () => void;
  onDeleteClient?: (
    id: string,
    confirmName: string
  ) => Promise<DeleteClientOutcome | string | null | void> | DeleteClientOutcome | string | null | void;
  onDeleteTestClient: (
    id: string
  ) => Promise<DeleteClientOutcome | string | null | void> | DeleteClientOutcome | string | null | void;
  /** client ids that have an account (cloud only; undefined in demo mode) */
  joinedIds?: Set<string>;
  cloudMode?: boolean;
  secondaryActions?: React.ReactNode;
}

type ClientStatusKind = 'active' | 'invited' | 'pending' | 'archived' | 'demo';

export function getClientStatus(
  client: ClientProfile,
  joinedIds?: Set<string>
): { kind: ClientStatusKind; label: string; textClass: string } {
  if (client.archived) {
    return { kind: 'archived', label: 'Archived', textClass: 'text-gray-500' };
  }
  if (client.isTestClient) {
    return { kind: 'demo', label: 'Demo', textClass: 'text-[#B45309]' };
  }
  if (joinedIds) {
    if (joinedIds.has(client.id)) {
      return { kind: 'active', label: 'Active', textClass: 'text-[#15803D]' };
    }
    if (client.invitedAt) {
      return { kind: 'invited', label: 'Invited', textClass: 'text-[#B45309]' };
    }
    return { kind: 'pending', label: 'Pending', textClass: 'text-[#B45309]' };
  }
  return { kind: 'active', label: 'Active', textClass: 'text-[#15803D]' };
}

export const ClientsView: React.FC<ClientsViewProps> = ({
  clients,
  fullClients,
  loadClient,
  dashboardProjections,
  selectedClientId,
  onHighlightClient,
  onSelectClient,
  onAddClient,
  onUpdateClient,
  onEnsureSaved,
  showTestClientButton = false,
  permanentDeleteEnabled = true,
  onCreateTestClient,
  onDeleteClient,
  onDeleteTestClient,
  joinedIds,
  cloudMode=false,
  secondaryActions
}) => {
  const [modalState, setModalState] = useState<{
    clientId: string;
    mode: ClientModalMode;
  } | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [listFilter, setListFilter] = useState<'active' | 'archived'>('active');
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const addClientDialogRef = useDialog(() => setIsAddModalOpen(false), true, isAddModalOpen);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPhase, setNewPhase] = useState<string>('1-Reposition');
  const [formError, setFormError] = useState<string | null>(null);

  const modalClient = modalState ? fullClients.get(modalState.clientId) : undefined;
  const [failedLoad, setFailedLoad] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const deleteClientTarget = clients.find((c) => c.id === deleteTargetId);

  const activeClients = useMemo(() => clients.filter((c) => !c.archived), [clients]);
  const archivedClients = useMemo(() => clients.filter((c) => Boolean(c.archived)), [clients]);

  const pool = listFilter === 'archived' ? archivedClients : activeClients;
  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredClients = useMemo(() => {
    if (!normalizedQuery) return pool;
    return pool.filter((c) => {
      const status = getClientStatus(c, joinedIds).label.toLowerCase();
      return (
        c.name.toLowerCase().includes(normalizedQuery) ||
        (c.email ?? '').toLowerCase().includes(normalizedQuery) ||
        c.phaseName.toLowerCase().includes(normalizedQuery) ||
        status.includes(normalizedQuery)
      );
    });
  }, [pool, normalizedQuery, joinedIds]);

  const activeSelection: ClientProfile | undefined =
    filteredClients.find((c) => c.id === selectedClientId) ||
    pool.find((c) => c.id === selectedClientId) ||
    filteredClients[0] ||
    pool[0];

  const detailId = modalState?.clientId ?? activeSelection?.id;
  const hasDetail = detailId !== undefined && fullClients.has(detailId);
  useEffect(() => {
    if (!detailId || hasDetail || !loadClient) return;
    let active = true;
    setFailedLoad(null);
    void loadClient(detailId).then(ok => { if (active && !ok) setFailedLoad(detailId); });
    return () => { active = false; };
  }, [detailId, hasDetail, loadClient, loadAttempt]);
  const detailStatus = <div className="p-6 text-sm text-gray-500" role="status">
    {failedLoad === detailId ? <>
      Unable to load the selected client.{' '}
      <button className="min-h-[44px] underline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Try again</button>
    </> : 'Loading client history…'}
    {modalState && <button className="block min-h-[44px] underline" onClick={() => setModalState(null)}>Back to clients</button>}
    {!modalState && mobileDetailOpen && <button className="block min-h-[44px] underline md:hidden" onClick={() => setMobileDetailOpen(false)}>Back to clients</button>}
  </div>;

  // Keep mobile view on list when there is no selected client to display.
  useEffect(() => {
    if (!activeSelection && mobileDetailOpen) {
      setMobileDetailOpen(false);
    }
  }, [activeSelection, mobileDetailOpen]);

  const handleCreateClient = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const email = newEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setFormError('Enter the email your client will sign in with.');
      return;
    }
    const duplicate = findDuplicateClientByEmail(clients, email);
    if (duplicate) {
      setFormError(duplicateClientEmailMessage(email, duplicate.email));
      return;
    }
    setFormError(null);
    const [numStr, pName] = newPhase.split('-');
    const newId = onAddClient({
      name: newName.trim(),
      email,
      phaseNumber: Number(numStr) as 1 | 2 | 3 | 4,
      phaseName: pName as ClientProfile['phaseName']
    });
    setNewName('');
    setNewEmail('');
    setIsAddModalOpen(false);
    setListFilter('active');
    // Cloud: right after adding, show the invite modal to send
    if (newId && joinedIds) setModalState({ clientId: newId, mode: 'invite' });
  };

  const isDesktopViewport = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 768px)').matches
      : true;

  const handleRowClick = (client: ClientProfile) => {
    if (!isDesktopViewport()) {
      onHighlightClient?.(client.id);
      setMobileDetailOpen(true);
      return;
    }

    if (activeSelection?.id === client.id) {
      onSelectClient(client.id, 'exercises');
    } else if (onHighlightClient) {
      onHighlightClient(client.id);
    } else {
      onSelectClient(client.id, 'exercises');
    }
  };

  const handleToggleArchive = (client: ClientProfile) => {
    const fullClient = fullClients.get(client.id);
    if (!onUpdateClient || !fullClient || fullClient.isTestClient) return;
    const nextArchived = !fullClient.archived;
    onUpdateClient({
      ...fullClient,
      archived: nextArchived,
      archivedAt: nextArchived ? new Date().toISOString() : undefined
    });
    // Persist immediately so refreshing right after Archive or Restore retains the new state.
    void onEnsureSaved?.();
    if (nextArchived) {
      setMobileDetailOpen(false);
    } else {
      setListFilter('active');
      onHighlightClient?.(client.id);
    }
  };

  const handleConfirmDelete = async (
    clientId: string,
    confirmName: string
  ): Promise<DeleteClientOutcome> => {
    const target = clients.find((c) => c.id === clientId);
    if (!target) return { ok: false, error: 'Client not found.', retryable: false };
    if (!target.isTestClient && !permanentDeleteEnabled) {
      return {
        ok: false,
        error:
          'Permanent deletion is disabled until the server deletion workflow is deployed and verified.',
        retryable: false
      };
    }
    const raw = target.isTestClient
      ? await onDeleteTestClient(clientId)
      : onDeleteClient
        ? await onDeleteClient(clientId, confirmName)
        : 'Client deletion is not available.';
    if (typeof raw === 'string') {
      return { ok: false, error: raw, retryable: false };
    }
    if (raw && typeof raw === 'object' && raw.ok === false) {
      return raw;
    }
    setMobileDetailOpen(false);
    return { ok: true };
  };

  const selectedStatus = activeSelection ? getClientStatus(activeSelection, joinedIds) : null;
  const selectedSnapshot = useMemo(
    () => (activeSelection ? getClientSnapshotStats(activeSelection) : null),
    [activeSelection]
  );

  const selectedUnjoined = Boolean(
    activeSelection &&
      joinedIds &&
      !joinedIds.has(activeSelection.id) &&
      !activeSelection.isTestClient &&
      !activeSelection.archived
  );
  const selectedInviteActionLabel = activeSelection?.invitedAt ? 'Resend Invite' : 'Send Invite';
  const selectedMenuInviteLabel = selectedUnjoined
    ? selectedInviteActionLabel
    : joinedIds
      ? 'Account Access'
      : 'Invite Link';

  const rosterHeader = (
    <div className="pf-roster-title flex items-center">
      <h1 className="text-2xl sm:text-[28px] font-bold tracking-tight text-[#111827] leading-tight">Clients</h1>
    </div>
  );
  const rosterActions = (
    <div className="pf-roster-management pf-roster-actions flex flex-wrap items-center gap-1.5">
      <button
          type="button"
          onClick={() => setIsAddModalOpen(true)}
          className="pf-gold-action pf-glass-button min-h-[44px] inline-flex items-center justify-center gap-2 bg-[#111827] hover:bg-[#1F2937] text-white text-xs font-semibold px-3 py-2 rounded-xl transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>Add client</span>
        </button>
    </div>
  );
  const today=todayISO(), weekStart=startOfWeek(today), weekEnd=addDays(weekStart,6);
  const weekWorkouts=(activeSelection?.workouts??[]).filter(w=>w.date>=weekStart&&w.date<=weekEnd);
  const weekCompleted=weekWorkouts.filter(w=>w.status==='completed').length;
  const assessmentCount=(activeSelection?.assessments??[]).filter(a=>a.date<=today).length;
  return (
    <div className="pf-reference-home max-w-[1600px] mx-auto w-full min-w-0">
      {/* Empty Workspace State (brand-new coach with zero clients) */}
      {clients.length === 0 ? (
        <div className="space-y-3">{rosterHeader}{rosterActions}<div className="bg-white rounded-2xl border border-gray-200/80 py-14 px-6 text-center">
          <p className="text-sm text-gray-600 max-w-md mx-auto mb-5 leading-relaxed">
            No clients yet.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => setIsAddModalOpen(true)}
              className="min-h-[44px] inline-flex items-center justify-center gap-2 bg-[#111827] hover:bg-[#1F2937] text-white text-sm font-semibold px-5 py-2.5 rounded-xl transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Add your first client</span>
            </button>
            {showTestClientButton && onCreateTestClient && (
              <button
                type="button"
                onClick={onCreateTestClient}
                className="min-h-[44px] px-4 py-2.5 text-sm font-medium text-gray-600 hover:text-[#111827] cursor-pointer"
              >
                Load sample client
              </button>
            )}
          </div>
        </div>{secondaryActions}</div>
      ) : (
        <>
          {/* 3. Main Content Area — Compact Client List (Left) + Selected Client Details (Right) */}
          <div className="pf-reference-layout grid grid-cols-1 md:grid-cols-[minmax(205px,24%)_minmax(0,1fr)] gap-3 lg:gap-4 items-start">
            <div className={`min-w-0 space-y-2.5 ${mobileDetailOpen ? 'hidden md:block' : ''}`}>
            {rosterHeader}
            {rosterActions}
            {/* LEFT PANEL — COMPACT CLIENT LIST */}
            <section
              aria-label="Client list"
              className={`pf-surface min-w-0 flex-col bg-white rounded-2xl border border-gray-200/80 overflow-hidden ${
                mobileDetailOpen ? 'hidden md:flex' : 'flex'
              }`}
            >
              {/* Inline Search + Always-Accessible Active / Archived Switcher */}
              <div className="p-3 border-b border-gray-100 space-y-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-gray-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search clients..."
                    aria-label="Search clients"
                    className="w-full min-h-[44px] bg-[#F7F8FA] border border-gray-200/80 rounded-xl pl-10 pr-9 py-2 text-base sm:text-sm text-[#111827] placeholder:text-gray-400 focus:bg-white focus:outline-none focus:border-[#111827] transition-colors"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                      className="w-9 h-9 inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-[#111827] absolute right-1 top-1/2 -translate-y-1/2 cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <div
                  className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#F3F4F6]"
                  role="tablist"
                  aria-label="Client list filter"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={listFilter === 'active'}
                    onClick={() => setListFilter('active')}
                    className={`min-h-[44px] sm:min-h-[38px] py-1.5 px-2.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                      listFilter === 'active'
                        ? 'bg-white text-[#111827] shadow-2xs'
                        : 'text-gray-600 hover:text-[#111827]'
                    }`}
                  >
                    Active ({activeClients.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={listFilter === 'archived'}
                    onClick={() => setListFilter('archived')}
                    className={`min-h-[44px] sm:min-h-[38px] py-1.5 px-2.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                      listFilter === 'archived'
                        ? 'bg-white text-[#111827] shadow-2xs'
                        : 'text-gray-600 hover:text-[#111827]'
                    }`}
                  >
                    Archived ({archivedClients.length})
                  </button>
                </div>
              </div>

              {/* Compact Client Rows */}
              <div className="divide-y divide-gray-100 md:max-h-[min(45dvh,460px)] md:overflow-y-auto">
                {filteredClients.length === 0 ? (
                  <div className="py-10 px-4 text-center">
                    <p className="text-sm text-gray-500 mb-3">
                      {searchQuery
                        ? `No clients match "${searchQuery}".`
                        : listFilter === 'archived'
                          ? 'No archived clients.'
                          : 'No active clients.'}
                    </p>
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="min-h-[44px] px-3 text-xs font-semibold text-[#111827] underline cursor-pointer"
                      >
                        Clear search
                      </button>
                    )}
                  </div>
                ) : (
                  filteredClients.map((client) => {
                    const isSelected = activeSelection?.id === client.id;
                    const status = getClientStatus(client, joinedIds);
                    return (
                      <button
                        key={client.id}
                        type="button"
                        onClick={() => handleRowClick(client)}
                        onDoubleClick={() => onSelectClient(client.id, 'exercises')}
                        aria-current={isSelected ? 'true' : undefined}
                        className={`w-full min-h-[56px] text-left px-3 py-2.5 flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                          isSelected
                            ? 'pf-selected-client bg-[#FFF4CF]'
                            : 'bg-white hover:bg-[#F7F8FA]'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <ClientAvatar name={client.name} photoUrl={client.photoUrl} size="sm" />
                          <div className="flex items-center justify-between gap-2 min-w-0 flex-1">
                            <span className="text-base font-semibold text-[#111827] truncate" title={client.name}>
                              {client.name}
                            </span>
                            <span className={`text-xs font-medium whitespace-nowrap shrink-0 self-center ${status.textClass}`}>
                              {status.label}
                            </span>
                          </div>
                        </div>
                        <ChevronRight
                          className={`w-4 h-4 shrink-0 transition-colors ${
                            isSelected ? 'text-[#111827]' : 'text-gray-300'
                          }`}
                          aria-hidden="true"
                        />
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            <CoachDashboard part="attention" clients={clients} projections={dashboardProjections} joinedIds={joinedIds} cloudMode={cloudMode} onSelect={onSelectClient} onAccess={onUpdateClient ? id=>setModalState({clientId:id,mode:'invite'}) : undefined}/>
            {secondaryActions}
            </div>
            {/* RIGHT PANEL — SELECTED CLIENT DETAILS */}
            <section
              aria-label="Selected client details"
              className={`pf-client-detail-panel pf-reference-panel pf-surface min-w-0 flex-col bg-white rounded-2xl border border-gray-200/80 ${
                mobileDetailOpen ? 'flex' : 'hidden md:flex'
              }`}
            >
              {activeSelection && !fullClients.has(activeSelection.id) ? detailStatus : !activeSelection || !selectedSnapshot ? (
                <div className="py-16 px-6 text-center">
                  <p className="text-sm text-gray-500 max-w-sm mx-auto leading-relaxed">
                    {listFilter === 'archived' && archivedClients.length === 0
                      ? 'No archived clients.'
                      : 'Select a client.'}
                  </p>
                </div>
              ) : (
                <div className="pf-reference-panel-body min-w-0">
                  {/* Mobile Back Navigation */}
                  <div className="md:hidden pb-3 mb-4 border-b border-gray-100 flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setMobileDetailOpen(false)}
                      className="min-h-[44px] -ml-1.5 px-2.5 inline-flex items-center gap-1.5 rounded-xl text-sm font-semibold text-[#111827] hover:bg-gray-100 transition-colors cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Back to clients</span>
                    </button>
                    {selectedStatus && (
                      <span className={`pf-person-status text-xs font-semibold ${selectedStatus.textClass}`}>
                        {selectedStatus.label}
                      </span>
                    )}
                  </div>

                  {/* Archived / Demo Notices */}
                  {activeSelection.archived && (
                    <div className="mb-5 px-4 py-3 rounded-xl bg-[#F7F8FA] border border-gray-200/80 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-gray-600">
                        This client is archived and hidden from your active roster.
                      </span>
                      {onUpdateClient && (
                        <button
                          type="button"
                          onClick={() => handleToggleArchive(activeSelection)}
                          className="min-h-[44px] sm:min-h-[36px] px-3 py-1.5 rounded-lg bg-white border border-gray-200 text-xs font-semibold text-[#111827] hover:bg-gray-50 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span>Restore Client</span>
                        </button>
                      )}
                    </div>
                  )}

                  {activeSelection.isTestClient && (
                    <div className="mb-5 px-4 py-2.5 rounded-xl bg-[#FEF3C7]/70 border border-[#F5B800]/30 text-xs font-semibold text-[#92400E]">
                      DEMO — NOT REAL · Sample client for testing workflows
                    </div>
                  )}

                  {/* Identity + Clean Action Group */}
                  <div className="pf-reference-identity flex flex-wrap items-center justify-between gap-2">
                    <div className="pf-reference-person flex items-center gap-3 min-w-0">
                      <ClientAvatar
                        name={activeSelection.name}
                        photoUrl={activeSelection.photoUrl}
                        size="lg"
                      />
                      <div className="min-w-0 pt-0.5">
                        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 min-w-0">
                          <h2 className="text-xl sm:text-[30px] font-bold tracking-tight text-[#111827] break-words">
                            {activeSelection.name}
                          </h2>
                          {selectedStatus && (
                            <span className={`text-xs font-semibold ${selectedStatus.textClass}`}>
                              {selectedStatus.label}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 mt-0.5 break-words">
                          {activeSelection.email || 'No email set'}
                        </p>
                        <p className="text-xs text-gray-500 mt-0.5 tabular-nums">
                          Week {activeSelection.currentWeek} · Phase {activeSelection.phaseNumber} ·{' '}
                          {activeSelection.phaseName}
                        </p>
                      </div>
                    </div>

                    <div className="pf-reference-header-stats" aria-label="Selected client statistics">
                      <div><b>{activeSelection.currentWeek}</b><small>Week</small></div>
                      <div><b>{weekCompleted}/{weekWorkouts.length}</b><small>Workouts</small></div>
                      <div><b>{assessmentCount}</b><small>Assessments</small></div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {selectedUnjoined && onUpdateClient && (
                        <button
                          type="button"
                          onClick={() =>
                            setModalState({ clientId: activeSelection.id, mode: 'invite' })
                          }
                          className="pf-gold-action pf-glass-button min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#FEF3C7] hover:bg-[#FDE68A] text-[#92400E] text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>{selectedInviteActionLabel}</span>
                        </button>
                      )}

                      {onUpdateClient && (
                        <button
                          type="button"
                          onClick={() =>
                            setModalState({ clientId: activeSelection.id, mode: 'edit' })
                          }
                          className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-[#111827] text-sm font-medium transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Pencil className="w-3.5 h-3.5 text-gray-500" />
                          <span>Edit Client</span>
                        </button>
                      )}

                      <ClientActionMenu
                        clientName={activeSelection.name}
                        isArchived={Boolean(activeSelection.archived)}
                        isTestClient={Boolean(activeSelection.isTestClient)}
                        showInvite={Boolean(
                          onUpdateClient &&
                          joinedIds?.has(activeSelection.id) &&
                          !activeSelection.isTestClient &&
                          !activeSelection.archived
                        )}
                        inviteLabel={selectedMenuInviteLabel}
                        onInvite={
                          onUpdateClient &&
                          joinedIds?.has(activeSelection.id) &&
                          !activeSelection.isTestClient &&
                          !activeSelection.archived
                            ? () => setModalState({ clientId: activeSelection.id, mode: 'invite' })
                            : undefined
                        }
                        onToggleArchive={
                          onUpdateClient && !activeSelection.isTestClient && !activeSelection.archived
                            ? () => handleToggleArchive(activeSelection)
                            : undefined
                        }
                        onDelete={
                          activeSelection.isTestClient || onDeleteClient
                            ? () => {
                                if (!activeSelection.isTestClient && !permanentDeleteEnabled) return;
                                setDeleteTargetId(activeSelection.id);
                              }
                            : undefined
                        }
                        deleteDisabled={!activeSelection.isTestClient && !permanentDeleteEnabled}
                        deleteDisabledReason="Permanent deletion is disabled until the server deletion workflow is deployed and verified."
                      />
                    </div>
                  </div>

                  {/* Direct Workspace Navigation (Single Action Per Section) */}
                  <div className="pf-reference-menu-wrap">
                    <ClientWorkspaceNavigation
                      variant="tiles"
                      onSelect={(section) => onSelectClient(activeSelection.id, section)}
                    />
                  </div>
                  <ClientOverview key={activeSelection.id} client={fullClients.get(activeSelection.id) ?? activeSelection} onSelect={section=>onSelectClient(activeSelection.id,section)} />
                </div>
              )}
            </section>
          </div>
        </>
      )}

      {modalState && !modalClient && detailStatus}
      {/* Separated Edit Client / Invite Client Modal */}
      {modalState && modalClient && onUpdateClient && (
        <ClientInviteModal
          key={`${modalClient.id}-${modalState.mode}`}
          client={modalClient}
          clients={clients}
          joined={joinedIds ? joinedIds.has(modalClient.id) : null}
          mode={modalState.mode}
          onSwitchMode={(nextMode) => setModalState({ clientId: modalClient.id, mode: nextMode })}
          onSave={(updated) => {
            onUpdateClient(updated);
            void onEnsureSaved?.();
          }}
          onEnsureSaved={onEnsureSaved}
          onInviteSent={() => {
            onUpdateClient({ ...modalClient, invitedAt: new Date().toISOString() });
            void onEnsureSaved?.();
          }}
          onClose={() => setModalState(null)}
        />
      )}

      {/* Safe In-App Permanent Delete Confirmation Modal */}
      {deleteClientTarget && (
        <ClientDeleteModal
          client={deleteClientTarget}
          onConfirmDelete={handleConfirmDelete}
          onClose={() => setDeleteTargetId(null)}
        />
      )}

      {/* Add Client Modal */}
      {isAddModalOpen && (
        <div
          className="pf-sheet-overlay fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px] flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => setIsAddModalOpen(false)}
        >
          <div
            ref={addClientDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Add New Client"
            className="bg-white rounded-t-3xl sm:rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-xl border border-gray-100 pf-bottom-sheet pb-[max(1.25rem,env(safe-area-inset-bottom))]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-[#111827]">Add New Client</h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setIsAddModalOpen(false)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-400 hover:text-[#111827] hover:bg-gray-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateClient} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">Full Name</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g., Jordan Taylor"
                  className="w-full border border-gray-200 rounded-xl px-3.5 py-2.5 text-base sm:text-sm text-[#111827] focus:outline-none focus:border-[#111827]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">
                  Email Address
                </label>
                <input
                  type="email"
                  required
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="jordan.taylor@example.com"
                  autoComplete="off"
                  className="w-full border border-gray-200 rounded-xl px-3.5 py-2.5 text-base sm:text-sm text-[#111827] focus:outline-none focus:border-[#111827]"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1.5">
                  Starting Phase
                </label>
                <select
                  value={newPhase}
                  onChange={(e) => setNewPhase(e.target.value as typeof newPhase)}
                  className="w-full border border-gray-200 rounded-xl px-3.5 py-2.5 text-base sm:text-sm text-[#111827] bg-white focus:outline-none focus:border-[#111827]"
                >
                  <option value="1-Reposition">Phase 1 · Reposition</option>
                  <option value="2-Integrate">Phase 2 · Integrate</option>
                  <option value="3-Strength">Phase 3 · Strength</option>
                  <option value="4-Performance">Phase 4 · Performance</option>
                </select>
                <p className="mt-2 text-xs leading-relaxed text-gray-500">
                  {newPhase === '1-Reposition'
                    ? 'Breathing, positioning and movement control.'
                    : newPhase === '2-Integrate'
                      ? 'Coordinated functional movement.'
                      : newPhase === '3-Strength'
                        ? 'Progressive strength training.'
                        : 'Sport- or goal-specific performance.'}
                </p>
              </div>

              <p className="text-xs text-gray-500 -mt-1">
                Used for client sign-in.
              </p>
              {formError && (
                <p
                  className="text-sm text-red-700 bg-red-50 border border-red-100 rounded-xl px-3 py-2"
                  role="alert"
                >
                  {formError}
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  className="min-h-[44px] px-4 py-2.5 text-sm font-medium text-gray-500 hover:text-[#111827] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="min-h-[44px] bg-[#111827] hover:bg-[#1F2937] text-white text-sm font-medium px-5 py-2.5 rounded-xl transition-colors cursor-pointer"
                >
                  Add client
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
