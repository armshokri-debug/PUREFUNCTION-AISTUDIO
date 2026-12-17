import { describe, expect, it } from 'vitest';
import { clientRow, isClientRecordClean, workoutRow, type SyncMaps } from '../rows';
import { createClientProfile } from '../../lib/clients';
import { blankWorkout } from '../../lib/workouts';
import { stableStringify } from '../supabase';
import type { ClientProfile, Workout } from '../../types';

const makeClient = (name: string): ClientProfile => ({
  ...createClientProfile({ name, email: `${name.toLowerCase()}@example.test`, phaseNumber: 1, phaseName: 'Reposition' }),
  id: `client-${name.toLowerCase()}`
});

const makeWorkout = (id: string, date: string): Workout => ({
  ...blankWorkout(date),
  id,
  title: 'Session'
});

const makeMaps = (): SyncMaps => ({
  pushedClients: new Map(),
  pushedWorkouts: new Map(),
  clientVersions: new Map(),
  workoutVersions: new Map()
});

describe('per-client clean state isolation for roster refresh', () => {
  it('treats an untouched server-acknowledged client as clean even while another client is held', () => {
    const clean = makeClient('Clean');
    const w = makeWorkout('w1', '2026-12-16');
    clean.workouts = [w];
    const shadow = makeClient('Shadow');
    const maps = makeMaps();
    maps.pushedClients.set(clean.id, stableStringify(clientRow(clean)));
    maps.pushedWorkouts.set(w.id, stableStringify(workoutRow(clean.id, w)));

    expect(isClientRecordClean(clean, maps, new Set([shadow.id]), new Set())).toBe(true);
    expect(isClientRecordClean(shadow, maps, new Set([shadow.id]), new Set())).toBe(false);
  });

  it('protects any client with pending profile edits, held workouts, or pending workout deletions', () => {
    const client = makeClient('Alpha');
    const w1 = makeWorkout('w1', '2026-12-16');
    const w2 = makeWorkout('w2', '2026-12-17');
    client.workouts = [w1, w2];
    const maps = makeMaps();
    maps.pushedClients.set(client.id, stableStringify(clientRow(client)));
    maps.pushedWorkouts.set(w1.id, stableStringify(workoutRow(client.id, w1)));
    maps.pushedWorkouts.set(w2.id, stableStringify(workoutRow(client.id, w2)));

    expect(isClientRecordClean(client, maps)).toBe(true);
    expect(isClientRecordClean({ ...client, name: 'Edited' }, maps)).toBe(false);
    expect(isClientRecordClean(client, maps, new Set([client.id]))).toBe(false);
    expect(isClientRecordClean(client, maps, new Set(), new Set([w1.id]))).toBe(false);
    expect(isClientRecordClean({ ...client, workouts: [w1] }, maps)).toBe(false);
  });
});
