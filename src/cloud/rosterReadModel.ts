/**
 * Client transport for the roster read model (`supabase/proposals/roster_read_model.sql`).
 *
 * Two additive, SECURITY INVOKER RPCs back the Phase 1 scoped read path:
 * `pf_roster_summaries()` — one bounded summary row per RLS-visible client —
 * and `pf_client_workouts(...)` — one client's history, newest first, keyset by
 * date. This module validates the read contracts before hydrating the store.
 *
 * Availability follows the established additive-proposal contract
 * (`trainerPrograms.ts`, `secureNotes.ts`): a database without the proposal
 * reports it through `PGRST202` / `42883` / HTTP 404 / the usual
 * not-found messages, and this module answers `null` so the caller falls back.
 * Any other failure propagates: reads fail closed, never silently.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DashboardProjection } from '../lib/coachDashboard';
import { todayISO } from '../lib/workouts';
import type { ClientRow, WorkoutRow } from './rows';

export interface RosterSummary {
  id: string;
  email: string;
  /** Server version of the client row (optimistic-lock baseline). */
  updatedAt: string;
  name: string;
  avatarId: string;
  photoUrl?: string;
  archived: boolean;
  isTestClient: boolean;
  dashboard: DashboardProjection;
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
  'lastPainDate', 'lastMissedDate', 'isTestClient', 'dashboard'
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
  if (typeof row.archived !== 'boolean' || typeof row.isTestClient !== 'boolean') throw Error('Malformed roster summary. Please reload.');
  return {
    id: text('id'),
    email: text('email'),
    updatedAt: text('updatedAt'),
    name: text('name'),
    avatarId: text('avatarId'),
    photoUrl: optionalText('photoUrl'),
    archived: row.archived,
    isTestClient: row.isTestClient,
    dashboard: dashboardOf(row.dashboard),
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

function dashboardOf(value: unknown): DashboardProjection {
  const keys = ['completed', 'scheduled', 'elapsed', 'missed', 'hasProgram', 'painName', 'strengthName', 'strengthDrop'] as const;
  if (!value || typeof value !== 'object') throw Error('Malformed dashboard projection. Please reload.');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length ||
    keys.slice(0,4).some(key => !Number.isSafeInteger(row[key]) || Number(row[key]) < 0) ||
    typeof row.hasProgram !== 'boolean' ||
    (row.painName !== null && typeof row.painName !== 'string') ||
    (row.strengthName !== null && typeof row.strengthName !== 'string') ||
    (row.strengthDrop !== null && (!Number.isSafeInteger(row.strengthDrop) || Number(row.strengthDrop) < 10))) {
    throw Error('Malformed dashboard projection. Please reload.');
  }
  return row as unknown as DashboardProjection;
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
  client: SupabaseClient, today = todayISO()
): Promise<RosterSummary[] | null> {
  const { data, error, status } = await client.rpc('pf_roster_summaries', { p_today: today }, { get: true });
  if (error) {
    if (isUnavailable(error, status)) return null;
    throw error;
  }
  if (!Array.isArray(data)) throw Error('Malformed roster summary. Please reload.');
  const rows = data.map(summaryOf);
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw Error('Duplicate roster records. Please reload.');
  return rows;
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
    p_client: clientId, p_limit: bounded, ...(beforeDate ? { p_before_date: beforeDate } : {})
  }, { get: true });
  if (error) {
    if (isUnavailable(error, status)) return null;
    throw error;
  }
  if (!Array.isArray(data)) throw Error('Malformed workout history. Please reload.');
  return data.map(historyRowOf);
}

/** Publish a write baseline only after the complete scoped history arrives. */
export async function readClientSnapshot(client: SupabaseClient, id: string, cancelled: () => boolean) {
  const profile = await client.from('clients').select('id, email, data, updated_at').eq('id', id);
  if (profile.error) throw profile.error;
  if (cancelled() || !profile.data?.length) return null;
  if (profile.data.length !== 1 || profile.data[0].id !== id || !profile.data[0].updated_at ||
      !profile.data[0].data || typeof profile.data[0].data !== 'object') {
    throw Error('Malformed client record. Please reload.');
  }

  const workouts: WorkoutRow[] = [];
  const seen = new Set<string>();
  let before: string | null = null;
  while (!cancelled()) {
    const page = await fetchClientWorkoutsPage(client, id, before, HISTORY_PAGE_LIMIT);
    if (page === null || page.length > HISTORY_PAGE_LIMIT) throw Error('Unable to load complete workout history.');
    for (const row of page) {
      if (row.client_id !== id || seen.has(row.id) || (before !== null && row.date >= before) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !Array.isArray((row.data as WorkoutRow['data']).blocks)) {
        throw Error('Workout history changed while loading. Try again.');
      }
      seen.add(row.id);
      before = row.date;
      workouts.push({ id: row.id, client_id: row.client_id, date: row.date, data: row.data as WorkoutRow['data'], updated_at: row.updatedAt });
    }
    if (page.length < HISTORY_PAGE_LIMIT) {
      if (cancelled()) return null;
      const latest = await client.from('clients').select('updated_at').eq('id', id);
      if (latest.error) throw latest.error;
      if (cancelled() || !latest.data?.length) return null;
      if (latest.data.length !== 1 || latest.data[0].updated_at !== profile.data[0].updated_at) {
        throw Error('The client changed while history was loading. Try again.');
      }
      return { client: profile.data[0] as ClientRow, workouts };
    }
  }
  return null;
}
