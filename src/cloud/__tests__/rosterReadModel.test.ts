import { describe, expect, it } from 'vitest';
import {
  fetchClientWorkoutsPage,
  fetchRosterSummaries,
  HISTORY_MAX_LIMIT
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
  archived: false, phaseNumber: 1, phaseName: 'Reposition', currentWeek: 2,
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
    expect(calls[0].args.p_limit).toBe(60, 'a non-positive limit falls back to the default');
    calls.length = 0;
    await fetchClientWorkoutsPage(fakeClient({ data: [] }), 'client-2', null, 10_000);
    expect(calls[0].args.p_limit).toBe(HISTORY_MAX_LIMIT);
  });

  it('requires a client for the history page', async () => {
    await expect(fetchClientWorkoutsPage(fakeClient({ data: [] }), '', null, 60)).rejects.toThrow('Client is required.');
  });
});
