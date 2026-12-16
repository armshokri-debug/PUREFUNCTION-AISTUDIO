import { describe, expect, it } from 'vitest';
import {
  fetchClientWorkoutsPage,
  fetchRosterSummaries,
  HISTORY_MAX_LIMIT,
  readClientSnapshot
} from '../rosterReadModel';

type RpcResult = { data?: unknown; error?: { code?: string; message?: string }; status?: number };
const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];

function fakeClient(result: RpcResult | ((fn: string, args: Record<string, unknown>) => RpcResult)) {
  return {
    rpc: (fn: string, args: Record<string, unknown>, _options: unknown) => {
      calls.push({ fn, args });
      const outcome = typeof result === 'function' ? result(fn, args) : result;
      return Promise.resolve(outcome);
    }
  } as never;
}

const summary = {
  id: 'client-1', email: 'a@b.c', updatedAt: '2026-12-14T00:00:00Z', name: 'One', avatarId: 'a',
  archived: false, isTestClient: false,
  dashboard: { completed: 5, scheduled: 6, elapsed: 5, missed: 0, hasProgram: true, painName: null, strengthName: null, strengthDrop: null },
  phaseNumber: 1, phaseName: 'Reposition', currentWeek: 2,
  adherenceCompleted: 5, adherenceTotal: 6, nextAssessmentDays: 3,
  lastAssessmentDate: '2026-10-30', lastSessionDate: '2026-12-14', nextDueDate: '2026-12-16'
};
const historyRow = {
  id: 'w1', client_id: 'client-1', date: '2026-12-14',
  data: { id: 'w1', date: '2026-12-14', title: 'T', focus: '', status: 'planned', blocks: [] },
  updatedAt: '2026-12-14T01:00:00Z'
};

describe('roster read model transport', () => {
  it('parses a valid summary batch into closed shapes', async () => {
    const rows = await fetchRosterSummaries(fakeClient({ data: [summary] }));
    expect(rows).toEqual([summary]);
  });

  it('reports the read model as unavailable exactly through the established probe contract', async () => {
    for (const outcome of [
      { error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 },
      { error: { code: '42883', message: 'function public.pf_roster_summaries() does not exist' }, status: 404 },
      { error: { message: 'schema cache' }, status: 404 }
    ]) {
      expect(await fetchRosterSummaries(fakeClient(outcome))).toBeNull();
      expect(await fetchClientWorkoutsPage(fakeClient(outcome), 'client-1', null, 60)).toBeNull();
    }
  });

  it('propagates real failures instead of falling back silently', async () => {
    await expect(fetchRosterSummaries(fakeClient({ error: { code: '42501', message: 'permission denied' }, status: 403 })))
      .rejects.toThrow('permission denied');
    await expect(fetchClientWorkoutsPage(fakeClient({ error: { code: '500', message: 'boom' }, status: 500 }), 'client-1', null, 60))
      .rejects.toThrow('boom');
  });

  it('fails closed on any malformed summary rather than guessing fields', async () => {
    for (const broken of [
      [null],
      [{ ...summary, id: 7 }],
      [{ ...summary, updatedAt: null }],
      [{ ...summary, archived: 'no' }],
      [{ ...summary, phaseNumber: 'two' }],
      [{ ...summary, adherenceTotal: 1.5 }],
      [{ ...summary, name: undefined }],
      [{ ...summary, extraField: 'not in the closed set' } as typeof summary]
    ]) {
      await expect(fetchRosterSummaries(fakeClient({ data: broken as unknown[] }))).rejects.toThrow('Malformed roster summary');
    }
  });

  it('fails closed on a malformed history page', async () => {
    for (const broken of [
      [null],
      [{ ...historyRow, id: '' }],
      [{ ...historyRow, client_id: null }],
      [{ ...historyRow, data: 'not an object' }],
      [{ ...historyRow, updatedAt: undefined }]
    ]) {
      await expect(fetchClientWorkoutsPage(fakeClient({ data: broken as unknown[] }), 'client-1', null, 60))
        .rejects.toThrow('Malformed workout history');
    }
  });

  it('passes the keyset cursor and clamps the limit to the server bounds', async () => {
    calls.length = 0;
    await fetchClientWorkoutsPage(fakeClient({ data: [historyRow] }), 'client-1', '2026-12-14', 25);
    expect(calls[0]).toEqual({ fn: 'pf_client_workouts', args: { p_client: 'client-1', p_before_date: '2026-12-14', p_limit: 25 } });
    calls.length = 0;
    await fetchClientWorkoutsPage(fakeClient({ data: [] }), 'client-2', null, 0);
    expect(calls[0].args.p_limit).toBe(60);
    calls.length = 0;
    await fetchClientWorkoutsPage(fakeClient({ data: [] }), 'client-2', null, 10_000);
    expect(calls[0].args.p_limit).toBe(HISTORY_MAX_LIMIT);
  });

  it('requires a client for the history page', async () => {
    await expect(fetchClientWorkoutsPage(fakeClient({ data: [] }), '', null, 60)).rejects.toThrow('Client is required.');
  });
});

describe('authoritative scoped hydration', () => {
  const page = Array.from({ length: 60 }, (_, i) => ({
    ...historyRow, id: 'w-' + i, date: new Date(Date.UTC(2026, 11, 14 - i)).toISOString().slice(0, 10)
  }));
  const tail = { ...historyRow, id: 'older', date: '2026-10-01' };
  const clientRow = { id: 'client-1', email: 'a@b.c', data: {}, updated_at: '2026-12-14T00:00:00Z' };
  function transport(respond: (args: Record<string, unknown>) => RpcResult) {
    return {
      ...(fakeClient((_, args) => respond(args)) as object),
      from: () => ({ select: () => ({ eq: () => Promise.resolve({ data: [clientRow] }) }) })
    } as never;
  }

  it('returns exact versions and workout rows only after walking the scoped keyset', async () => {
    const result = await readClientSnapshot(transport(args => ({ data: args.p_before_date ? [tail] : page })),
      'client-1', () => false);
    expect(result?.client).toEqual(clientRow);
    expect(result?.workouts.map(({ id }) => id)).toEqual([...page.map(({ id }) => id), tail.id]);
    expect(result?.workouts.at(-1)?.updated_at).toBe(tail.updatedAt);
  });

  it('refuses partial baselines from failed, repeated, out-of-scope, or unordered later pages', async () => {
    for (const response of [
      { error: { code: 'PGRST202' }, status: 404 },
      { data: [page[0]] },
      { data: [{ ...tail, client_id: 'other' }] },
      { data: [tail, { ...tail, id: 'out-of-order', date: '2026-10-02' }] }
    ]) {
      await expect(readClientSnapshot(transport(args => args.p_before_date ? response : { data: page }),
        'client-1', () => false)).rejects.toThrow();
    }
  });

  it('rechecks authorization and the profile write version before publishing a paginated snapshot', async () => {
    for (const latest of [[], [{ updated_at: 'newer-version' }]]) {
      const api = {
        ...(fakeClient(() => ({ data: [tail] })) as object),
        from: () => ({ select: (columns: string) => ({
          eq: () => Promise.resolve({ data: columns === 'updated_at' ? latest : [clientRow] })
        }) })
      } as never;
      const snapshot = readClientSnapshot(api, clientRow.id, () => false);
      if (latest.length) await expect(snapshot).rejects.toThrow('The client changed while history was loading');
      else await expect(snapshot).resolves.toBeNull();
    }
  });

  it('drops an in-flight read after its auth or scope was invalidated', async () => {
    let cancelled = false;
    const result = await readClientSnapshot(transport(() => {
      cancelled = true;
      return { data: [tail] };
    }), 'client-1', () => cancelled);
    expect(result).toBeNull();
  });
});
