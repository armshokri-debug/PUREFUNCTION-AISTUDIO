import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ClientProfile, Workout } from '../../types';
import { createClientProfile } from '../../lib/clients';
import { blankWorkout } from '../../lib/workouts';
import { refreshTarget, startLiveSync } from '../liveSync';
import { clientRow, workoutRow } from '../rows';
import type { RosterSummary } from '../rosterReadModel';

/**
 * End-to-end workflow tests driving the real `useCloudClientsStore` + `startLiveSync`
 * hooks together against an in-memory RLS-scoped Supabase mock.
 */

interface MockServerState {
  summariesEnabled: boolean;
  clients: Array<{ id: string; email: string; coach_id: string; org_id: string; visibleTo: Set<string>; data: Record<string, unknown>; updated_at: string }>;
  workouts: Array<{ id: string; client_id: string; date: string; data: Record<string, unknown>; updated_at: string }>;
  failClientCreatesWith23505: Set<string>;
  dropInitialChannelAttempts: number;
}

function createFakeEnvironment() {
  const listeners = new Map<string, Set<(event?: unknown) => void>>();
  const storeMap = new Map<string, string>();
  const makeNode = (type: number, tag = ''): Record<string, unknown> => {
    const children: unknown[] = [];
    const node: Record<string, unknown> = {
      nodeType: type,
      nodeName: tag || '#comment',
      tagName: tag,
      childNodes: children,
      firstChild: null,
      lastChild: null,
      parentNode: null,
      ownerDocument: null,
      textContent: '',
      nodeValue: '',
      style: {},
      appendChild(child: Record<string, unknown>) {
        child.parentNode = node;
        children.push(child);
        node.firstChild = children[0] ?? null;
        node.lastChild = children[children.length - 1] ?? null;
        return child;
      },
      insertBefore(child: Record<string, unknown>, ref: Record<string, unknown> | null) {
        child.parentNode = node;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        node.firstChild = children[0] ?? null;
        node.lastChild = children[children.length - 1] ?? null;
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        node.firstChild = children[0] ?? null;
        node.lastChild = children[children.length - 1] ?? null;
        return child;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setAttribute: () => undefined,
      removeAttribute: () => undefined
    };
    return node;
  };
  const doc: Record<string, unknown> = {
    nodeType: 9,
    visibilityState: 'visible',
    activeElement: null,
    body: makeNode(1, 'BODY'),
    createElement: (tag: string) => makeNode(1, tag.toUpperCase()),
    createTextNode: (text: string) => ({ ...makeNode(3, '#text'), nodeValue: text, textContent: text }),
    createComment: (text: string) => ({ ...makeNode(8, '#comment'), nodeValue: text, textContent: text }),
    addEventListener: (type: string, fn: (event?: unknown) => void) => {
      if (!listeners.has(`doc:${type}`)) listeners.set(`doc:${type}`, new Set());
      listeners.get(`doc:${type}`)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: unknown) => void) => {
      listeners.get(`doc:${type}`)?.delete(fn);
    }
  };
  let online = true;
  const HTMLIFrameElementStub = function HTMLIFrameElement() {};
  const win: Record<string, unknown> = {
    document: doc,
    HTMLIFrameElement: HTMLIFrameElementStub,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: (type: string, fn: (event?: unknown) => void) => {
      if (!listeners.has(`win:${type}`)) listeners.set(`win:${type}`, new Set());
      listeners.get(`win:${type}`)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: unknown) => void) => {
      listeners.get(`win:${type}`)?.delete(fn);
    },
    dispatchEvent: (type: string) => {
      for (const fn of listeners.get(`win:${type}`) ?? []) fn();
    }
  };
  const localStorage = {
    get length() { return storeMap.size; },
    key: (index: number) => [...storeMap.keys()][index] ?? null,
    getItem: (k: string) => storeMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storeMap.set(k, v); },
    removeItem: (k: string) => { storeMap.delete(k); }
  };
  win.localStorage = localStorage;
  doc.defaultView = win;
  const container = makeNode(1, 'DIV');
  container.ownerDocument = doc;
  return {
    win,
    doc,
    localStorage,
    container,
    setOnline: (value: boolean) => {
      online = value;
      for (const fn of listeners.get(value ? 'win:online' : 'win:offline') ?? []) fn();
    },
    isOnline: () => online,
    fireFocus: () => {
      for (const fn of listeners.get('win:focus') ?? []) fn();
    },
    setVisibility: (state: 'visible' | 'hidden') => {
      doc.visibilityState = state;
      for (const fn of listeners.get('doc:visibilitychange') ?? []) fn();
    }
  };
}

function createMockSupabase(state: MockServerState, actorId: string) {
  let channelAttempts = 0;
  const activeChannels: Array<{
    topic: string;
    channel: unknown;
    fire: (payload: unknown) => void;
    emitState: (s: string) => void;
    closed: boolean;
  }> = [];
  const removedChannels: unknown[] = [];

  const summaryFor = (c: MockServerState['clients'][number]): RosterSummary => {
    const ws = state.workouts.filter(w => w.client_id === c.id);
    const completed = ws.filter(w => w.data.status === 'completed').length;
    return {
      id: c.id,
      email: c.email,
      updatedAt: c.updated_at,
      name: String(c.data.name ?? ''),
      avatarId: String(c.data.avatarId ?? 'a'),
      photoUrl: undefined,
      archived: Boolean(c.data.archived),
      isTestClient: Boolean(c.data.isTestClient),
      invitedAt: typeof c.data.invitedAt === 'string' ? c.data.invitedAt : undefined,
      phaseNumber: Number(c.data.phaseNumber ?? 1),
      phaseName: String(c.data.phaseName ?? 'Reposition'),
      currentWeek: Number(c.data.currentWeek ?? 0),
      adherenceCompleted: completed,
      adherenceTotal: ws.length,
      nextAssessmentDays: 0,
      lastAssessmentDate: undefined,
      lastSessionDate: ws[ws.length - 1]?.date ?? undefined,
      nextDueDate: undefined,
      lastPainDate: undefined,
      lastMissedDate: undefined,
      dashboard: {
        completed,
        scheduled: ws.length,
        elapsed: ws.length,
        missed: 0,
        hasProgram: ws.length > 0,
        painName: null,
        strengthName: null,
        strengthDrop: null
      }
    };
  };

  const buildQuery = (table: string) => {
    const filters: Array<{ col: string; op: 'eq' | 'gt'; val: unknown }> = [];
    let selectedCols = '*';
    let isMaybeSingle = false;
    let isInsert = false;
    let insertPayload: Record<string, unknown> | null = null;
    let isUpdate = false;
    let updatePayload: Record<string, unknown> | null = null;

    const execute = async () => {
      if (table === 'clients') {
        if (isInsert && insertPayload) {
          const id = String(insertPayload.id);
          if (state.failClientCreatesWith23505.has(id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
          const row = {
            id,
            email: String(insertPayload.email ?? ''),
            coach_id: actorId,
            org_id: 'org-1',
            visibleTo: new Set([actorId]),
            data: (insertPayload.data ?? {}) as Record<string, unknown>,
            updated_at: new Date().toISOString()
          };
          state.clients.push(row);
          return { data: [row], error: null };
        }
        if (isUpdate && updatePayload) {
          const idFilter = filters.find(f => f.col === 'id' && f.op === 'eq')?.val;
          const verFilter = filters.find(f => f.col === 'updated_at' && f.op === 'eq')?.val;
          const row = state.clients.find(c => c.id === idFilter && c.visibleTo.has(actorId) && (!verFilter || c.updated_at === verFilter));
          if (!row) return { data: [], error: null };
          if (updatePayload.data) row.data = updatePayload.data as Record<string, unknown>;
          if (updatePayload.email) row.email = String(updatePayload.email);
          row.updated_at = `v-${Date.now()}-${Math.random()}`;
          return { data: [{ id: row.id, updated_at: row.updated_at }], error: null };
        }
        let rows = state.clients.filter(c => c.visibleTo.has(actorId));
        for (const f of filters) {
          if (f.op === 'eq' && f.col === 'id') rows = rows.filter(r => r.id === f.val);
          if (f.op === 'gt' && f.col === 'id') rows = rows.filter(r => r.id > String(f.val));
        }
        rows = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        const mapped = rows.map(r => {
          if (selectedCols === 'id') return { id: r.id };
          if (selectedCols === 'updated_at') return { updated_at: r.updated_at };
          return { id: r.id, email: r.email, data: r.data, coach_id: r.coach_id, updated_at: r.updated_at };
        });
        if (isMaybeSingle) return { data: mapped[0] ?? null, error: null };
        return { data: mapped, error: null, count: mapped.length };
      }

      if (table === 'workouts') {
        if (isInsert && insertPayload) {
          const row = {
            id: String(insertPayload.id),
            client_id: String(insertPayload.client_id),
            date: String(insertPayload.date),
            data: (insertPayload.data ?? {}) as Record<string, unknown>,
            updated_at: `wv-${Date.now()}-${Math.random()}`
          };
          state.workouts.push(row);
          return { data: [{ id: row.id, updated_at: row.updated_at }], error: null };
        }
        if (isUpdate && updatePayload) {
          const idFilter = filters.find(f => f.col === 'id' && f.op === 'eq')?.val;
          const verFilter = filters.find(f => f.col === 'updated_at' && f.op === 'eq')?.val;
          const row = state.workouts.find(w => w.id === idFilter && (!verFilter || w.updated_at === verFilter));
          if (!row) return { data: [], error: null };
          if (updatePayload.data) row.data = updatePayload.data as Record<string, unknown>;
          if (updatePayload.date) row.date = String(updatePayload.date);
          row.updated_at = `wv-${Date.now()}-${Math.random()}`;
          return { data: [{ id: row.id, updated_at: row.updated_at }], error: null };
        }
        const visibleClientIds = new Set(state.clients.filter(c => c.visibleTo.has(actorId)).map(c => c.id));
        let rows = state.workouts.filter(w => visibleClientIds.has(w.client_id));
        for (const f of filters) {
          if (f.op === 'eq' && f.col === 'id') rows = rows.filter(r => r.id === f.val);
          if (f.op === 'gt' && f.col === 'id') rows = rows.filter(r => r.id > String(f.val));
        }
        rows = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        return { data: rows, error: null, count: rows.length };
      }
      return { data: [], error: null };
    };

    const builder: Record<string, unknown> = {
      select: (cols = '*') => { selectedCols = cols; return builder; },
      eq: (col: string, val: unknown) => { filters.push({ col, op: 'eq', val }); return builder; },
      gt: (col: string, val: unknown) => { filters.push({ col, op: 'gt', val }); return builder; },
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => { isMaybeSingle = true; return execute(); },
      insert: (payload: Record<string, unknown>) => { isInsert = true; insertPayload = payload; return builder; },
      update: (payload: Record<string, unknown>) => { isUpdate = true; updatePayload = payload; return builder; },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => execute().then(resolve, reject)
    };
    return builder;
  };

  const client = {
    auth: {
      getSession: async () => ({ data: { session: { access_token: `tok-${actorId}` } } })
    },
    realtime: { setAuth: async () => undefined },
    from: (table: string) => buildQuery(table),
    rpc: async (fn: string, args: Record<string, unknown> = {}) => {
      if (fn === 'pf_roster_summaries') {
        if (!state.summariesEnabled) {
          return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 };
        }
        const rows = state.clients.filter(c => c.visibleTo.has(actorId)).map(summaryFor);
        return { data: rows, error: null };
      }
      if (fn === 'pf_client_workouts') {
        const cid = String(args.p_client ?? '');
        const c = state.clients.find(row => row.id === cid && row.visibleTo.has(actorId));
        if (!c) return { data: [], error: null };
        const rows = state.workouts
          .filter(w => w.client_id === cid)
          .sort((a, b) => b.date.localeCompare(a.date))
          .map(w => ({ id: w.id, client_id: w.client_id, date: w.date, data: w.data, updatedAt: w.updated_at }));
        return { data: rows, error: null };
      }
      if (fn === 'save_coach_workout_batch') {
        const changes = (args.p_changes ?? []) as Array<{ id: string; client_id: string; date: string; data: Record<string, unknown>; expected_version: string | null }>;
        const acks = [];
        for (const ch of changes) {
          const existing = state.workouts.find(w => w.id === ch.id);
          if (existing) {
            if (ch.expected_version && existing.updated_at !== ch.expected_version) {
              acks.push({ workout_id: ch.id, updated_version: null, conflict: true });
              continue;
            }
            existing.data = ch.data;
            existing.date = ch.date;
            existing.updated_at = `wv-${Date.now()}-${Math.random()}`;
            acks.push({ workout_id: ch.id, updated_version: existing.updated_at });
          } else {
            const ver = `wv-${Date.now()}-${Math.random()}`;
            state.workouts.push({ id: ch.id, client_id: ch.client_id, date: ch.date, data: ch.data, updated_at: ver });
            acks.push({ workout_id: ch.id, updated_version: ver });
          }
        }
        return { data: acks, error: null };
      }
      return { data: null, error: null };
    },
    channel: (topic: string) => {
      let broadcastHandler: ((msg: { payload?: unknown }) => void) | null = null;
      let stateCb: ((s: string) => void) | null = null;
      const entry = {
        topic,
        closed: false,
        channel: null as unknown,
        fire: (payload: unknown) => {
          if (!entry.closed) broadcastHandler?.({ payload });
        },
        emitState: (s: string) => stateCb?.(s)
      };
      const ch = {
        on(_type: string, _filter: unknown, cb: (msg: { payload?: unknown }) => void) {
          if (topic.startsWith('user:')) broadcastHandler = cb;
          return ch;
        },
        subscribe(cb?: (s: string) => void) {
          if (cb) stateCb = cb;
          if (topic.startsWith('user:')) {
            channelAttempts += 1;
            activeChannels.push(entry);
            const shouldFail = channelAttempts <= state.dropInitialChannelAttempts;
            queueMicrotask(() => cb?.(shouldFail ? 'CHANNEL_ERROR' : 'SUBSCRIBED'));
          } else {
            queueMicrotask(() => cb?.('SUBSCRIBED'));
          }
          return ch;
        }
      };
      entry.channel = ch;
      return ch;
    },
    removeChannel: async (ch: unknown) => {
      removedChannels.push(ch);
      for (const a of activeChannels) {
        if (a.channel === ch) a.closed = true;
      }
    }
  };

  return {
    client: client as unknown as SupabaseClient,
    activePrivateChannels: () => activeChannels.filter(c => c.topic.startsWith('user:') && !c.closed),
    allPrivateChannelsCount: () => activeChannels.filter(c => c.topic.startsWith('user:')).length,
    removedChannels
  };
}

const makeClientRow = (id: string, name: string, owner: string, visibleTo: string[]) => {
  const doc = createClientProfile({ name, email: `${id}@example.test`, phaseNumber: 1, phaseName: 'Reposition' });
  const row = clientRow({ ...doc, id });
  return { id, email: row.email, coach_id: owner, org_id: 'org-1', visibleTo: new Set(visibleTo), data: row.data as Record<string, unknown>, updated_at: 'v-1' };
};

const makeWorkout = (id: string, clientId: string, date: string, title: string) => {
  const w: Workout = { ...blankWorkout(date), id, title };
  const row = workoutRow(clientId, w);
  return { ...row, data: { ...row.data } as unknown as Record<string, unknown>, updated_at: 'wv-1' };
};

const flushMicrotasks = async (ms = 25) => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, ms));
  });
};

describe('shared-client synchronization workflows', () => {
  let env: ReturnType<typeof createFakeEnvironment>;
  let root: Root | null = null;
  const originals: Record<string, PropertyDescriptor | undefined> = {};

  beforeEach(() => {
    vi.resetModules();
    env = createFakeEnvironment();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    for (const [k, v] of [
      ['window', env.win],
      ['document', env.doc],
      ['localStorage', env.localStorage]
    ] as const) {
      originals[k] = Object.getOwnPropertyDescriptor(globalThis, k);
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
    }
    originals.navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get: () => ({
        onLine: env.isOnline(),
        locks: {
          request: async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<void>) => cb({})
        }
      })
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    vi.doUnmock('../supabase');
    for (const [k, desc] of Object.entries(originals)) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  });

  async function mountWorkspaceStore(server: MockServerState, userId: string, retryDelayMs = 15) {
    const mock = createMockSupabase(server, userId);
    vi.doMock('../supabase', async () => {
      const actual = await vi.importActual<typeof import('../supabase')>('../supabase');
      return { ...actual, supabase: mock.client };
    });
    const { useCloudClientsStore } = await import('../useClientsStore');
    type Store = ReturnType<typeof useCloudClientsStore>;
    const storeRef: { current: Store | null } = { current: null };

    function Harness() {
      const store = useCloudClientsStore({ id: userId, email: `${userId}@example.test`, displayName: userId, role: 'coach', clientId: null });
      storeRef.current = store;
      const storeLive = React.useRef(store);
      storeLive.current = store;
      React.useEffect(() => {
        const live = startLiveSync({
          client: mock.client,
          userId,
          retryDelayMs,
          onReconnect: () => { void storeLive.current.refreshRoster(); },
          onChange: change => {
            if (change.table === 'coach_client_assignments') {
              void mock.client.from('clients').select('id').eq('id', change.clientId).maybeSingle().then(({ data, error }) => {
                if (!error && !data) storeLive.current.forgetClient(change.clientId);
                void storeLive.current.refreshRoster(change.clientId);
              });
            } else if (refreshTarget(change) === 'roster') {
              void storeLive.current.refreshRoster(change.clientId);
            }
          }
        });
        return () => { live.stop(); };
      }, []);
      return null;
    }

    await act(async () => {
      root = createRoot(env.container as unknown as Element);
      root.render(React.createElement(Harness));
    });
    await flushMicrotasks(40);
    return { store: () => storeRef.current!, mock };
  }

  it('reconnects Realtime after initial refusal and reconciles missed shared clients for contributing trainers', async () => {
    const server: MockServerState = {
      summariesEnabled: true,
      clients: [],
      workouts: [],
      failClientCreatesWith23505: new Set(),
      dropInitialChannelAttempts: 1
    };
    const { store, mock } = await mountWorkspaceStore(server, 'trainer-1', 80);
    expect(store().loaded).toBe(true);
    expect(store().rosterSummaries).toEqual([]);

    // Head Coach shares a client while trainer's private channel is retrying after initial refusal.
    server.clients.push(makeClientRow('shared-1', 'Shared Athlete', 'head-1', ['head-1', 'trainer-1']));
    server.workouts.push(makeWorkout('w-shared', 'shared-1', '2026-12-18', 'Day 1'));

    await flushMicrotasks(120);
    expect(mock.allPrivateChannelsCount()).toBe(2);
    expect(mock.activePrivateChannels()).toHaveLength(1);
    expect(store().rosterSummaries?.map(r => r.id)).toEqual(['shared-1']);

    let loadedOk = false;
    await act(async () => {
      loadedOk = await (store().loadClient?.('shared-1') ?? Promise.resolve(false));
    });
    expect(loadedOk).toBe(true);
    expect(store().clients.find(c => c.id === 'shared-1')?.workouts?.map(w => w.title)).toEqual(['Day 1']);
  });

  it('syncs newly shared clients and clean updates independently while preserving held duplicates and unsaved edits', async () => {
    const server: MockServerState = {
      summariesEnabled: true,
      clients: [
        makeClientRow('c-clean', 'Clean Athlete', 'head-1', ['head-1', 'trainer-1']),
        makeClientRow('c-dirty', 'Dirty Athlete', 'trainer-1', ['head-1', 'trainer-1'])
      ],
      workouts: [makeWorkout('w-clean', 'c-clean', '2026-12-17', 'Original Plan')],
      failClientCreatesWith23505: new Set(['c-shadow']),
      dropInitialChannelAttempts: 0
    };
    const { store, mock } = await mountWorkspaceStore(server, 'trainer-1');
    await act(async () => {
      await store().loadClient?.('c-clean');
      await store().loadClient?.('c-dirty');
    });

    // Create a held duplicate create (23505 -> sync becomes 'error') and keep an unsaved edit on c-dirty.
    const shadowProfile: ClientProfile = {
      ...createClientProfile({ name: 'Duplicate Shadow', email: 'c-clean@example.test', phaseNumber: 1, phaseName: 'Reposition' }),
      id: 'c-shadow'
    };
    await act(async () => {
      store().setClients(prev => [
        ...prev.map(c => (c.id === 'c-dirty' ? { ...c, name: 'Unsaved Local Name' } : c)),
        shadowProfile
      ]);
    });
    // Flush only the create/dirty update; let c-shadow fail 23505 and keep sync === 'error', then create a new local edit while offline on c-dirty.
    await flushMicrotasks(40);
    await act(async () => {
      await store().flush();
    });
    expect(store().heldRecords.some(r => r.id === 'c-shadow')).toBe(true);
    expect(store().sync).toBe('error');

    // Add a workout on c-dirty while offline; it must flush safely on reconnect without losing held c-shadow or blocking c-clean / c-new-shared.
    const localDraftWorkout: Workout = { ...blankWorkout('2026-12-19'), id: 'w-local-draft', title: 'Unsaved Coach Session' };
    await act(async () => {
      env.setOnline(false);
    });
    await act(async () => {
      store().setClients(prev => prev.map(c => (c.id === 'c-dirty' ? { ...c, workouts: [localDraftWorkout] } : c)));
    });
    expect(store().sync).toBe('offline');

    // Head Coach updates clean client on server and shares a brand-new client while trainer was offline.
    server.workouts[0].data = { ...server.workouts[0].data, title: 'Updated By Head Coach' };
    server.workouts[0].updated_at = 'wv-2';
    server.clients.push(makeClientRow('c-new-shared', 'New Shared Client', 'head-1', ['head-1', 'trainer-1']));

    // Reconnect: go online (triggers flush + refreshRoster), verify dirty workout & held shadow stay safe while clean & new shared sync.
    await act(async () => {
      env.setOnline(true);
    });
    await flushMicrotasks(80);
    await act(async () => {
      mock.activePrivateChannels()[0]?.fire({ table: 'workouts', operation: 'UPDATE', client_id: 'c-clean' });
    });
    await flushMicrotasks(60);

    expect(store().rosterSummaries?.map(r => r.id).sort()).toEqual(['c-clean', 'c-dirty', 'c-new-shared']);
    expect(store().clients.find(c => c.id === 'c-clean')?.workouts?.map(w => w.title)).toEqual(['Updated By Head Coach']);
    expect(store().clients.find(c => c.id === 'c-dirty')?.workouts?.map(w => w.title)).toEqual(['Unsaved Coach Session']);
    expect(store().clients.some(c => c.id === 'c-shadow')).toBe(true);
    expect(store().heldRecords.some(r => r.id === 'c-shadow')).toBe(true);
  });

  it('revokes access immediately upon assignment removal while preserving unsaved local work for review', async () => {
    const server: MockServerState = {
      summariesEnabled: true,
      clients: [makeClientRow('c-shared', 'Revoked Soon', 'head-1', ['head-1', 'trainer-1'])],
      workouts: [],
      failClientCreatesWith23505: new Set(),
      dropInitialChannelAttempts: 0
    };
    const { store, mock } = await mountWorkspaceStore(server, 'trainer-1');
    await act(async () => {
      await store().loadClient?.('c-shared');
    });
    expect(store().clients.map(c => c.id)).toEqual(['c-shared']);

    // Trainer has a pending unsaved edit on c-shared (in 600ms debounce window) when Head Coach revokes assignment.
    await act(async () => {
      store().setClients(prev => prev.map(c => (c.id === 'c-shared' ? { ...c, name: 'Local Unsaved Note' } : c)));
    });
    server.clients[0].visibleTo.delete('trainer-1');

    await act(async () => {
      mock.activePrivateChannels()[0]?.fire({ table: 'coach_client_assignments', operation: 'DELETE', client_id: 'c-shared' });
    });
    await flushMicrotasks(60);

    expect(store().clients.some(c => c.id === 'c-shared')).toBe(false);
    expect(store().rosterSummaries?.some(r => r.id === 'c-shared')).toBe(false);
    expect(store().reviewDraft?.clients.some(entry => entry.id === 'c-shared')).toBe(true);
  });

  it('handles legacy non-read-model roster sync with held records and new shared clients intact', async () => {
    const server: MockServerState = {
      summariesEnabled: false,
      clients: [makeClientRow('c-1', 'Legacy One', 'trainer-1', ['head-1', 'trainer-1'])],
      workouts: [],
      failClientCreatesWith23505: new Set(['c-held']),
      dropInitialChannelAttempts: 0
    };
    const { store, mock } = await mountWorkspaceStore(server, 'trainer-1');
    expect(store().rosterSummaries).toBeNull();
    expect(store().clients.map(c => c.id)).toEqual(['c-1']);

    const shadow: ClientProfile = {
      ...createClientProfile({ name: 'Held Shadow', email: 'c-1@example.test', phaseNumber: 1, phaseName: 'Reposition' }),
      id: 'c-held'
    };
    await act(async () => {
      store().setClients(prev => [...prev, shadow]);
    });
    await flushMicrotasks(30);
    await act(async () => {
      await store().flush();
    });
    expect(store().sync).toBe('error');

    // Head Coach shares a second client; focus / online / broadcast should merge it without dropping c-held.
    server.clients.push(makeClientRow('c-2', 'Shared Two', 'head-1', ['head-1', 'trainer-1']));
    await act(async () => {
      mock.activePrivateChannels()[0]?.fire({ table: 'coach_client_assignments', operation: 'INSERT', client_id: 'c-2' });
    });
    await flushMicrotasks(60);

    expect(store().clients.map(c => c.id).sort()).toEqual(['c-1', 'c-2', 'c-held']);
    expect(store().heldRecords.map(r => r.id)).toEqual(['c-held']);
  });

  it('prevents stale refresh snapshots from overwriting concurrent local edits and exposes trainer-created clients to Head Coach', async () => {
    const server: MockServerState = {
      summariesEnabled: true,
      clients: [makeClientRow('c-1', 'Athlete One', 'head-1', ['head-1', 'trainer-1'])],
      workouts: [makeWorkout('w-1', 'c-1', '2026-12-17', 'Server Plan')],
      failClientCreatesWith23505: new Set(),
      dropInitialChannelAttempts: 0
    };
    const { store, mock } = await mountWorkspaceStore(server, 'head-1');
    await act(async () => {
      await store().loadClient?.('c-1');
    });

    // Delay pf_client_workouts during refresh so a local edit happens mid-flight.
    const origRpc = mock.client.rpc.bind(mock.client) as unknown as (fn: string, args?: Record<string, unknown>, opts?: unknown) => Promise<unknown>;
    let delayNextWorkoutPage = true;
    (mock.client as unknown as { rpc: (fn: string, args?: Record<string, unknown>, opts?: unknown) => Promise<unknown> }).rpc = async (fn, args, opts) => {
      const res = await origRpc(fn, args, opts);
      if (fn === 'pf_client_workouts' && delayNextWorkoutPage) {
        delayNextWorkoutPage = false;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return res;
    };

    await act(async () => {
      void store().refreshRoster('c-1');
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    // Local coach edit arrives mid-refresh while offline so it stays unsaved locally.
    await act(async () => {
      env.setOnline(false);
    });
    await act(async () => {
      store().setClients(prev => prev.map(c => (c.id === 'c-1'
        ? { ...c, workouts: [{ ...blankWorkout('2026-12-17'), id: 'w-1', title: 'Concurrent Coach Edit' }] }
        : c)));
    });
    await flushMicrotasks(50);
    expect(store().clients.find(c => c.id === 'c-1')?.workouts?.map(w => w.title)).toEqual(['Concurrent Coach Edit']);

    // Contributing trainer creates a client visible to Head Coach; reconnect flushes local edit and reconciles new shared client.
    server.clients.push(makeClientRow('c-by-trainer', 'Trainer Added Client', 'trainer-1', ['head-1', 'trainer-1']));
    await act(async () => {
      env.setOnline(true);
    });
    await flushMicrotasks(60);
    expect(store().rosterSummaries?.map(r => r.id).sort()).toEqual(['c-1', 'c-by-trainer']);
    expect(store().clients.find(c => c.id === 'c-1')?.workouts?.map(w => w.title)).toEqual(['Concurrent Coach Edit']);
  });

  it('clears stale error status when the only held client is revoked', async () => {
    const server: MockServerState = {
      summariesEnabled: true,
      clients: [makeClientRow('c-revoked', 'Held Then Revoked', 'head-1', ['head-1', 'trainer-1'])],
      workouts: [],
      failClientCreatesWith23505: new Set(),
      dropInitialChannelAttempts: 0
    };
    const { store, mock } = await mountWorkspaceStore(server, 'trainer-1');
    await act(async () => {
      await store().loadClient?.('c-revoked');
    });

    // Simulate a held failure on c-revoked by making clients.update fail deterministically (40001).
    const origFrom = mock.client.from.bind(mock.client);
    (mock.client as unknown as { from: typeof mock.client.from }).from = (table: string) => {
      const q = origFrom(table) as unknown as Record<string, unknown>;
      if (table === 'clients') {
        const origUpdate = q.update as (...a: unknown[]) => unknown;
        q.update = () => ({
          eq: () => ({
            eq: () => ({
              select: async () => ({ data: null, error: { code: '40001', message: 'version mismatch' } })
            })
          })
        });
        void origUpdate;
      }
      return q as never;
    };

    await act(async () => {
      store().setClients(prev => prev.map(c => (c.id === 'c-revoked' ? { ...c, name: 'Stale Local Edit' } : c)));
    });
    await flushMicrotasks(30);
    await act(async () => {
      await store().flush();
    });
    expect(store().sync).toBe('error');
    expect(store().heldRecords.map(r => r.id)).toEqual(['c-revoked']);

    // Restore normal from() and revoke trainer's access.
    (mock.client as unknown as { from: typeof mock.client.from }).from = origFrom;
    server.clients[0].visibleTo.delete('trainer-1');
    await act(async () => {
      mock.activePrivateChannels()[0]?.fire({ table: 'coach_client_assignments', operation: 'DELETE', client_id: 'c-revoked' });
    });
    await flushMicrotasks(60);

    expect(store().clients).toEqual([]);
    expect(store().heldRecords).toEqual([]);
    expect(store().sync).toBe('saved');
    expect(store().reviewDraft?.clients.some(entry => entry.id === 'c-revoked')).toBe(true);
  });
});
