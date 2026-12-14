/**
 * Client transport for the roster read model (`supabase/proposals/roster_read_model.sql`).
 *
 * Two additive, SECURITY INVOKER RPCs back the Phase 1 scoped read path:
 * `pf_roster_summaries()` — one bounded summary row per RLS-visible client —
 * and `pf_client_workouts(...)` — one client's history, newest first, keyset by
 * date. This module is transport only: it validates shapes, reports
 * availability and clamps its own inputs. It does not yet replace the store's
 * proven complete-load path; wiring it in is the reviewed P1-3 cutover, which
 * must first prove the offline/autosave parity invariants (pending-change
 * accounting, realtime reconciliation and draft recovery all assume a fully
 * hydrated roster today).
 *
 * Availability follows the established additive-proposal contract
 * (`trainerPrograms.ts`, `secureNotes.ts`): a database without the proposal
 * reports it through `PGRST202` / `42883` / HTTP 404 / the usual
 * not-found messages, and this module answers `null` so the caller falls back.
 * Any other failure propagates: reads fail closed, never silently.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export interface RosterSummary {
  id: string;
  email: string;
  /** Server version of the client row (optimistic-lock baseline). */
  updatedAt: string;
  name: string;
  avatarId: string;
  photoUrl?: string;
  archived: boolean;
  invitedAt?: string;
  phaseNumber: number;
  phaseName: string;
  currentWeek: number;
  adherenceCompleted: number;
  adherenceTotal: number;
  nextAssessmentDays: number;
  lastAssessmentDate?: string;
  lastSessionDate?: string;
  nextDueDate?: string;
  lastPainDate?: string;
  lastMissedDate?: string;
}

export interface HistoryRow {
  id: string;
  client_id: string;
  date: string;
  data: unknown;
  updatedAt: string;
}

export const HISTORY_PAGE_LIMIT = 60;
export const HISTORY_MAX_LIMIT = 200;

function isUnavailable(error: { code?: unknown; message?: unknown } | null, status: number): boolean {
  return error?.code === 'PGRST202' || error?.code === '42883' || status === 404 ||
    /could not find the function|does not exist|schema cache|unmocked/i.test(String(error?.message ?? ''));
}

/** The closed summary field set the server projection is allowed to ship. */
const SUMMARY_FIELDS = new Set([
  'id', 'email', 'updatedAt', 'name', 'avatarId', 'photoUrl', 'archived', 'invitedAt',
  'phaseNumber', 'phaseName', 'currentWeek', 'adherenceCompleted', 'adherenceTotal',
  'nextAssessmentDays', 'lastAssessmentDate', 'lastSessionDate', 'nextDueDate',
  'lastPainDate', 'lastMissedDate'
]);

/** A bounded, closed-shape summary; anything unexpected fails the whole load. */
function summaryOf(value: unknown): RosterSummary {
  if (!value || typeof value !== 'object') throw Error('Malformed roster summary. Please reload.');
  const row = value as Record<string, unknown>;
  for (const key of Object.keys(row)) {
    if (!SUMMARY_FIELDS.has(key)) throw Error('Malformed roster summary. Please reload.');
  }
  const text = (key: string): string => {
    const out = row[key];
    if (typeof out !== 'string') throw Error('Malformed roster summary. Please reload.');
    return out;
  };
  const optionalText = (key: string): string | undefined =>
    typeof row[key] === 'string' && (row[key] as string).length > 0 ? row[key] as string : undefined;
  const int = (key: string): number => {
    const out = row[key];
    if (typeof out !== 'number' || !Number.isSafeInteger(out)) throw Error('Malformed roster summary. Please reload.');
    return out;
  };
  if (typeof row.archived !== 'boolean') throw Error('Malformed roster summary. Please reload.');
  return {
    id: text('id'),
    email: text('email'),
    updatedAt: text('updatedAt'),
    name: text('name'),
    avatarId: text('avatarId'),
    photoUrl: optionalText('photoUrl'),
    archived: row.archived,
    invitedAt: optionalText('invitedAt'),
    phaseNumber: int('phaseNumber'),
    phaseName: text('phaseName'),
    currentWeek: int('currentWeek'),
    adherenceCompleted: int('adherenceCompleted'),
    adherenceTotal: int('adherenceTotal'),
    nextAssessmentDays: int('nextAssessmentDays'),
    lastAssessmentDate: optionalText('lastAssessmentDate'),
    lastSessionDate: optionalText('lastSessionDate'),
    nextDueDate: optionalText('nextDueDate'),
    lastPainDate: optionalText('lastPainDate'),
    lastMissedDate: optionalText('lastMissedDate')
  };
}

function historyRowOf(value: unknown): HistoryRow {
  if (!value || typeof value !== 'object') throw Error('Malformed workout history. Please reload.');
  const row = value as Record<string, unknown>;
  for (const key of ['id', 'client_id', 'date', 'updatedAt']) {
    if (typeof row[key] !== 'string' || !(row[key] as string).length) {
      throw Error('Malformed workout history. Please reload.');
    }
  }
  if (!row.data || typeof row.data !== 'object') throw Error('Malformed workout history. Please reload.');
  return row as unknown as HistoryRow;
}

/**
 * One summary row per client the caller can already read under RLS.
 * Returns null when the read model is not installed yet (caller falls back to
 * the complete load); throws on any other failure or malformed payload.
 */
export async function fetchRosterSummaries(
  client: SupabaseClient
): Promise<RosterSummary[] | null> {
  const { data, error, status } = await client.rpc('pf_roster_summaries', {}, { get: true });
  if (error) {
    if (isUnavailable(error, status)) return null;
    throw error;
  }
  if (!Array.isArray(data)) throw Error('Malformed roster summary. Please reload.');
  return data.map(summaryOf);
}

/**
 * One page of one client's history, newest first. `beforeDate` is the keyset
 * cursor (the client's (client_id, date) uniqueness makes the date sufficient);
 * a null cursor starts at the newest workout. `limit` is clamped to the
 * server-side bounds here as well, so a caller bug cannot exceed them.
 */
export async function fetchClientWorkoutsPage(
  client: SupabaseClient,
  clientId: string,
  beforeDate: string | null,
  limit: number
): Promise<HistoryRow[] | null> {
  if (!clientId) throw Error('Client is required.');
  const bounded = Math.max(1, Math.min(Math.trunc(limit) || HISTORY_PAGE_LIMIT, HISTORY_MAX_LIMIT));
  const { data, error, status } = await client.rpc('pf_client_workouts', {
    p_client: clientId, p_before_date: beforeDate, p_limit: bounded
  }, { get: true });
  if (error) {
    if (isUnavailable(error, status)) return null;
    throw error;
  }
  if (!Array.isArray(data)) throw Error('Malformed workout history. Please reload.');
  return data.map(historyRowOf);
}
