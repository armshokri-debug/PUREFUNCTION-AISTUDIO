import React, { useCallback } from 'react';
import type { ClientProfile } from './types';
import type { ClientsStore } from './cloud/useClientsStore';
import { INITIAL_CLIENTS } from './data/mockData';
import { migrateClient } from './lib/workouts';
import { usePersistentState } from './lib/storage';
import { ExerciseLibraryProvider } from './state/ExerciseLibrary';
import { Workspace } from './WorkspaceApp';

/* ---------------------------------------------------------------------------
 * Local demo mode (no cloud): everything stays in this browser
 * ------------------------------------------------------------------------- */

function loadLocalClients(): ClientProfile[] {
  try {
    const old = localStorage.getItem('pf.clients.v1');
    if (old) return (JSON.parse(old) as ClientProfile[]).map((c) => migrateClient(c));
  } catch {
    /* ignore */
  }
  return INITIAL_CLIENTS.map((c) => migrateClient(c));
}

function useLocalClientsStore(): ClientsStore {
  const [clients, setClients] = usePersistentState<ClientProfile[]>('pf.clients.v2', loadLocalClients);
  const forgetClient = useCallback(
    (id: string) => {
      setClients((prev) => prev.filter((c) => c.id !== id));
    },
    [setClients]
  );
  return { clients, setClients, forgetClient, loaded: true, sync: 'saved', loadError: null, flush: async () => true, refreshRoster: async () => true, heldRecords: [], retryHeldRecord: () => {}, recoverableDraft: null, reviewDraft: null, draftStorageWarning: null, exportPendingDrafts: () => ({ clients: [], workouts: [] }), restoreDrafts: () => {}, discardDrafts: () => {} };
}

export default function LocalApp() {
  const store = useLocalClientsStore();
  return (
    <ExerciseLibraryProvider>
      <Workspace store={store} profile={null} />
    </ExerciseLibraryProvider>
  );
}
