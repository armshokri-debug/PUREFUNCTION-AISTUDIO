import { describe, expect, it } from 'vitest';
import type { Exercise } from '../../types';
import { customExercise, defaultBlockFor, cloneWorkout } from '../workouts';
import { exerciseKey, libraryId, resolveExercise } from '../exerciseIdentity';
import { axisOf } from '../patterns';

const exercise = (name: string, ownerId?: string, extra: Partial<Exercise> = {}): Exercise => ({
  ...customExercise(name, { pattern: 'Core', bodyPart: 'Core', equipment: 'Dumbbell' }),
  ...(ownerId ? { ownerId } : {}),
  ...extra
});

describe('canonical exercise identity', () => {
  it('normalizes names and keeps a deterministic id per coach', async () => {
    expect(exerciseKey('  Pallof   PRESS ')).toBe('pallof press');
    const a = await libraryId('coach-a', 'Pallof Press');
    expect(a).toBe(await libraryId('coach-a', '  pallof press '));
    expect(a).not.toBe(await libraryId('coach-b', 'Pallof Press'));
    expect(a.startsWith('ex-custom-')).toBe(true);
  });

  it('reuses a legacy manual id and rejects a duplicate name for the same coach', () => {
    const legacy = exercise('Pallof Press', 'coach-a', { id: 'manual:pallof press' });
    const found = resolveExercise([legacy], 'coach-a', 'pallof press', { pattern: 'Core' });
    expect(found).toEqual({ existing: true, exercise: legacy });
    expect(resolveExercise([legacy], 'coach-a', 'PALLOF PRESS', { pattern: 'Core' }))
      .toEqual({ existing: true, exercise: legacy });
    expect(() => resolveExercise([legacy, exercise('Pallof Press', 'coach-a', { id: 'manual:other' })],
      'coach-a', 'Pallof Press', { pattern: 'Core' })).toThrow(/Duplicate name/);
  });

  it('keeps coaches with the same custom name isolated by owner and id', async () => {
    const legacy = exercise('Pallof Press', 'coach-a', { id: 'manual:pallof press' });
    const other = resolveExercise([legacy], 'coach-b', 'Pallof Press', { pattern: 'Core' });
    expect(other.existing).toBe(false);
    const id = await libraryId('coach-b', 'Pallof Press');
    expect(id).not.toBe(legacy.id);
  });

  it('requires a valid pattern for a new exercise and preserves explicit metadata', () => {
    expect(() => resolveExercise([], 'coach-a', 'Pallof Press', {})).toThrow(/movement pattern/);
    const result = resolveExercise([], 'coach-a', 'Pallof Press', {
      pattern: 'Core', bodyPart: 'Core', equipment: 'Dumbbell'
    });
    expect(result.existing).toBe(false);
    expect(result.exercise).toMatchObject({ pattern: 'Core', bodyPart: 'Core', equipment: 'Dumbbell', isCustom: true });
  });

  it('refuses a silent classification conflict and an edit by another coach', () => {
    const existing = exercise('Pallof Press', 'coach-a');
    expect(() => resolveExercise([existing], 'coach-a', 'Pallof Press', { pattern: 'Push', bodyPart: 'Core', equipment: 'Dumbbell' }))
      .toThrow(/Classification differs/);
    expect(() => resolveExercise([existing], 'coach-b', 'Pallof Press', { pattern: 'Core' }, existing.id))
      .toThrow(/Only the owner/);
  });

  it('keeps the id while editing a name or classification without touching other names', () => {
    const existing = exercise('Pallof Press', 'coach-a', { id: 'manual:pallof press' });
    const edited = resolveExercise([existing], 'coach-a', 'Pallof Press with Rotation',
      { pattern: 'Core', bodyPart: 'Core', equipment: 'Cable / Band' }, existing.id);
    expect(edited.existing).toBe(false);
    expect(edited.exercise.id).toBe('manual:pallof press');
    expect(edited.exercise.name).toBe('Pallof Press with Rotation');
  });

  it('carries explicit classification on a block and through a copy', () => {
    const ex = customExercise('Hindu Calisthenic Flow', { pattern: 'Push', bodyPart: 'Upper', equipment: 'Bodyweight' });
    const block = defaultBlockFor(ex);
    expect(block.classification?.pattern).toBe('Push');
    const workout = { id: 'w', date: '2026-01-05', title: '', focus: '', status: 'planned' as const, blocks: [block] };
    const copied = cloneWorkout(workout, '2026-01-12');
    expect(copied.blocks[0].classification?.pattern).toBe('Push');
    expect(axisOf(copied.blocks[0].classification, 'unknown')).toBe('Push');
  });
});
