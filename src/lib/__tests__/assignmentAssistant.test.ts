import { describe, expect, it, vi } from 'vitest';
import { interpretAssignment, type AssignmentAssistantProvider } from '../assignmentAssistant';
import { matchAssignmentNames, parseAssignmentIntent, resolveProgramQuery } from '../assignmentIntent';
import type { ProgramLibraryRow } from '../trainerPrograms';

const today = '2026-12-09';
const sample = 'Assign PF-024 to Synthetic Athlete starting next Monday on Mon, Wed and Fri for 2 calendar months';
const row = (name: string, number: number): ProgramLibraryRow => ({
  data: { id: 'p-' + number, name, scope: 'program', createdAt: today, days: [] },
  designer: null, ownerId: null, editable: false, revision: 1, number,
});

describe('assignment assistant', () => {
  it('extracts local program and client, a relative start, exact week days and calendar months', () => {
    const review = parseAssignmentIntent(sample, 'text', today);
    expect(review).toEqual({
      intent: { source: 'text', programQuery: 'PF-024', clientQuery: 'Synthetic Athlete',
        schedule: { start: '2026-12-14', weekdays: [0, 2, 4], duration: { value: 2, unit: 'months' } } },
      unresolved: [], requiresTrainerReview: true,
    });
  });

  it('accepts quoted names and spoken program numbers without guessing weekdays', () => {
    const review = parseAssignmentIntent('Schedule "Strength for Runners" for "Alex on Track" starting in two weeks, three times per week for eight weeks.', 'voice', today);
    expect(review.intent).toMatchObject({ programQuery: 'Strength for Runners', clientQuery: 'Alex on Track',
      source: 'voice', frequency: 3, chooseDays: true, schedule: { start: '2026-12-23', duration: { value: 8, unit: 'weeks' } } });
    expect(review.intent.schedule.weekdays).toBeUndefined();
    expect(resolveProgramQuery('PF 024', [row('Jump', 24)])).toHaveLength(1);
    expect(resolveProgramQuery('P F oh two four', [row('Jump', 24)])).toHaveLength(1);
  });

  it('keeps duplicate matches explicit and prefers exact matches over partial ones', () => {
    const programs = [row('Jump', 24), row('Jump', 25), row('Jump advanced', 26)];
    expect(resolveProgramQuery('Jump', programs).map(x => x.number)).toEqual([24, 25]);
    expect(resolveProgramQuery('PF-025', programs).map(x => x.number)).toEqual([25]);
    const clients = [{ name: 'Jo Lee' }, { name: 'Jo Brown' }];
    expect(matchAssignmentNames('Jo', clients, c => c.name)).toEqual(clients);
    expect(matchAssignmentNames('', clients, c => c.name)).toEqual([]);
    expect(matchAssignmentNames('Jo Lee', clients, c => c.name)).toEqual([clients[0]]);
  });

  it('leaves invalid or conflicting constraints for explicit review', () => {
    const review = parseAssignmentIntent('PF-024 for Alex starting 2027-02-30 on Tue and Thu, 3x/week for 18 months', 'text', today);
    expect(review.intent).toMatchObject({ invalidStart: true, invalidDuration: true,
      frequency: 3, chooseDays: true, conflictingDays: true, schedule: {} });
    expect(review.unresolved).toHaveLength(3);
    const alternatives = parseAssignmentIntent('PF-024 to Alex starting tomorrow or next Monday for 8 weeks', 'text', today);
    expect(alternatives.intent.invalidStart).toBe(true);
    expect(alternatives.intent.schedule.start).toBeUndefined();
    expect(parseAssignmentIntent('PF-024 to Alex on Mon, Wed and Fri except Friday', 'text', today).intent.chooseDays).toBe(true);
    expect(parseAssignmentIntent('PF-024 to Alex on Mon or Wed', 'text', today).intent.schedule.weekdays).toBeUndefined();
  });

  it('sends only numeric scheduling data and keeps a valid provider response advisory', async () => {
    const suggestWeekdays = vi.fn(async () => ({ weekdays: [4, 0, 2] }));
    const provider: AssignmentAssistantProvider = { onDevice: true, suggestWeekdays };
    const review = await interpretAssignment('PF-024 to PRIVATE NAME starting tomorrow 3 times weekly for 2 months',
      'text', today, new AbortController().signal, provider);
    expect(suggestWeekdays).toHaveBeenCalledWith({ frequency: 3, duration: { value: 2, unit: 'months' } }, expect.any(AbortSignal));
    expect(review.suggestedWeekdays).toEqual([0, 2, 4]);
    expect(review.intent.schedule.weekdays).toBeUndefined();
    expect(review.requiresTrainerReview).toBe(true);
  });

  it.each([{ weekdays: [0, 0, 2] }, { weekdays: [0, 2, 7] }, { weekdays: [0, 2, 4], action: 'write' }, { weekdays: ['0', 2, 4] }, { weekdays: [0, , 4] }])(
    'rejects malformed structured output and preserves deterministic results', async (output) => {
      const input = 'PF-024 to Alex 3 times per week';
      const provider: AssignmentAssistantProvider = { onDevice: true, suggestWeekdays: async () => output };
      expect(await interpretAssignment(input, 'text', today, new AbortController().signal, provider))
        .toEqual(parseAssignmentIntent(input, 'text', today));
    });

  it('cancels pending work and falls back on failure or timeout', async () => {
    vi.useFakeTimers();
    try {
      const input = 'PF-024 to Alex 3 times per week';
      const waiting: AssignmentAssistantProvider = { onDevice: true, suggestWeekdays: () => new Promise(() => {}) };
      const controller = new AbortController();
      const canceled = interpretAssignment(input, 'text', today, controller.signal, waiting);
      const expectation = expect(canceled).rejects.toMatchObject({ name: 'AbortError' });
      controller.abort();
      await expectation;
      const fallback = interpretAssignment(input, 'text', today, new AbortController().signal, waiting);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await fallback).toEqual(parseAssignmentIntent(input, 'text', today));
      expect(await interpretAssignment(input, 'text', today, new AbortController().signal, {
        onDevice: true, suggestWeekdays: async () => { throw Error('Provider unavailable'); },
      })).toEqual(parseAssignmentIntent(input, 'text', today));
    } finally {
      vi.useRealTimers();
    }
  });
});
