import { describe, expect, it } from 'vitest';
import type { Workout } from '../../types';
import { createClientProfile } from '../clients';
import { blankWorkout, upsertWorkout, workoutOn } from '../workouts';
import { applyProgramTemplate, copyTemplateWorkoutToClient, postSingleTemplateWorkout, undoSingleTemplateWorkout, createProgramTemplate, duplicateProgramTemplate, templateOffsetLabel, templateScheduledDayLabel, ProgramTemplate } from '../programTemplates';

const client = (name: string) => createClientProfile({ name, email: `${name}@example.invalid`, phaseNumber: 1, phaseName: 'Reposition' });

describe('program templates', () => {
  it('anchors the first session on the chosen date and preserves offsets across a year boundary', () => {
    const athlete = client('athlete');
    const template: ProgramTemplate = {
      id: 'year', name: 'Year', scope: 'week', createdAt: '2026-01-01',
      days: [{ offset: 2, workout: blankWorkout('2026-12-23') }, { offset: 5, workout: blankWorkout('2026-12-26') }]
    };
    const applied = applyProgramTemplate([athlete], template, [athlete.id], '2026-12-30');
    expect(applied.clients[0].workouts?.map(w => w.date)).toEqual(['2026-12-30', '2027-01-02']);
    expect(applyProgramTemplate(applied.clients, template, [athlete.id], '2026-12-30').copied).toBe(0);
    expect(() => applyProgramTemplate([athlete], template, [athlete.id], '2026-02-31')).toThrow();
  });

  it('captures one week and applies fresh workouts without overwriting logged results', () => {
    const source = upsertWorkout(client('source'), { ...blankWorkout('2026-11-02'), title: 'Monday plan' });
    const template = createProgramTemplate(source, 'Basics', 'week', '2026-11-03');
    expect(template.days).toHaveLength(1);
    expect(template.days[0].offset).toBe(0);
    // An occupied destination (even completed) is skipped in the safe default.
    const target = upsertWorkout(client('target'), { ...blankWorkout('2026-11-09'), status: 'completed' });
    const skipped = applyProgramTemplate([target], template, [target.id], '2026-11-09');
    expect(skipped.skipped).toBe(1);
    expect(skipped.copied).toBe(0);
    expect(skipped.clients[0].workouts?.[0].status).toBe('completed');
    const next = applyProgramTemplate([client('another')], template, ['not-selected'], '2026-11-09');
    expect(next.copied).toBe(0);
    // An empty destination gets the template workout.
    const recipient = client('recipient');
    const applied = applyProgramTemplate([recipient], template, [recipient.id], '2026-11-09');
    expect(applied.copied).toBe(1);
    expect(applied.clients[0].workouts?.[0].date).toBe('2026-11-09');
    expect(applied.clients[0].workouts?.[0].title).toBe('Monday plan');
    expect(applied.clients[0].workouts?.[0].status).toBe('planned');
  });
  it('rejects empty source periods', () => {
    expect(() => createProgramTemplate(client('empty'), 'No workouts', 'program', '2026-11-02')).toThrow('No workouts');
  });

  it('labels previews with the actual scheduled date and editors with neutral offsets', () => {
    expect(templateOffsetLabel(0)).toBe('Day +0');
    expect(templateOffsetLabel(2)).toBe('Day +2');
    expect(templateOffsetLabel(-1)).toBe('Day -1');
    expect(templateScheduledDayLabel(0, '2027-01-07', 0)).toBe('Thu, Jan 7');
    expect(templateScheduledDayLabel(2, '2027-01-07', 0)).toBe('Sat, Jan 9');
    expect(templateScheduledDayLabel(5, '2027-01-07', 2)).toBe('Sun, Jan 10');
    expect(templateScheduledDayLabel(77, '2027-01-07', 0)).toBe('Thu, Mar 25');
    expect(templateScheduledDayLabel(0, '', 0)).toBe('Day +0');
  });

  describe('copy one template workout to a client', () => {
    const pushBlock = {
      id: 'blk-push', exerciseId: 'ex-press', name: 'Incline Press', sets: 3, reps: '8-10',
      loadKg: 20, restSec: 90, notes: 'Control the tempo', loggedSets: []
    };
    const template: ProgramTemplate = {
      id: 'tpl-1', name: 'Basics', scope: 'week', createdAt: '2026-12-01',
      days: [
        { offset: 0, workout: { ...blankWorkout('2026-12-07'), id: 'tw-mon', title: 'Upper Push', blocks: [pushBlock] } },
        { offset: 2, workout: { ...blankWorkout('2026-12-09'), id: 'tw-wed', title: 'Lower Pull', blocks: [] } }
      ]
    };

    it('posts and undoes one workout as a second session without changing the source', () => {
      const date = '2026-12-14';
      const existing = { ...blankWorkout(date), title: 'Keep this', blocks: [{ ...pushBlock, id: 'original' }] };
      const recipient = upsertWorkout(client('qa'), existing);
      const before = JSON.stringify(template);
      const result = postSingleTemplateWorkout(recipient, template, 0, date, 'add', existing);
      expect(result.receipt.posted.id).toBe(existing.id);
      expect(result.receipt.posted.blocks[0]).toEqual(existing.blocks[0]);
      expect(result.receipt.posted.blocks[1].id).not.toBe(pushBlock.id);
      expect(result.receipt.posted.copiedSessions?.[0].templateOrigin).toEqual({ programName: 'Basics', week: 1, day: 1 });
      expect(JSON.stringify(template)).toBe(before);
      expect(undoSingleTemplateWorkout(result.client, result.receipt)).toEqual(recipient);
      const edited = upsertWorkout(result.client, { ...result.receipt.posted, title: 'Changed afterwards' });
      expect(() => undoSingleTemplateWorkout(edited, result.receipt)).toThrow('changed');
      expect(() => postSingleTemplateWorkout(result.client, template, 0, date, 'replace', existing)).toThrow('calendar changed');
      const complete = { ...existing, status: 'completed' as const };
      expect(() => postSingleTemplateWorkout(upsertWorkout(recipient, complete), template, 0, date, 'add', complete)).toThrow('protected');
    });

    it('can undo an explicit replacement and a newly scheduled workout', () => {
      const date = '2026-12-14';
      const base = client('qa2');
      const existing = { ...blankWorkout(date), title: 'Restore this' };
      const recipient = upsertWorkout(base, existing);
      const replaced = postSingleTemplateWorkout(recipient, template, 0, date, 'replace', existing);
      expect(replaced.receipt.posted.templateOrigin?.programName).toBe('Basics');
      expect(undoSingleTemplateWorkout(replaced.client, replaced.receipt)).toEqual(recipient);
      const added = postSingleTemplateWorkout(base, template, 0, date, 'new', null);
      expect(undoSingleTemplateWorkout(added.client, added.receipt)).toEqual(base);
    });

    it('copies one workout to the chosen client and date with its exact prescription', () => {
      const recipient = client('recipient');
      const result = copyTemplateWorkoutToClient([recipient], template, 0, recipient.id, '2026-12-14');
      expect(result.copied).toBe(1);
      expect(result.skipped).toBe(0);
      const copied = result.clients[0].workouts?.find(w => w.date === '2026-12-14');
      expect(copied?.title).toBe('Upper Push');
      expect(copied?.status).toBe('planned');
      expect(copied?.blocks[0].name).toBe('Incline Press');
      expect(copied?.blocks[0].notes).toBe('Control the tempo');
      expect(copied?.blocks[0].loggedSets.every(s => !s.completed)).toBe(true);
      // The other client is untouched, and the template stays byte-for-byte.
      expect(JSON.stringify(template)).toBe(JSON.stringify({
        id: 'tpl-1', name: 'Basics', scope: 'week', createdAt: '2026-12-01',
        days: [
          { offset: 0, workout: { ...blankWorkout('2026-12-07'), id: 'tw-mon', title: 'Upper Push', blocks: [pushBlock] } },
          { offset: 2, workout: { ...blankWorkout('2026-12-09'), id: 'tw-wed', title: 'Lower Pull', blocks: [] } }
        ]
      }));
      // Only one client was written.
      expect(result.clients).toHaveLength(1);
    });

    it('skips an occupied destination day and never overwrites it', () => {
      const target = upsertWorkout(client('target'), { ...blankWorkout('2026-12-14'), title: 'Coach-made plan' });
      const before = JSON.stringify(target.workouts);
      const result = copyTemplateWorkoutToClient([target], template, 0, target.id, '2026-12-14');
      expect(result.copied).toBe(0);
      expect(result.skipped).toBe(1);
      expect(JSON.stringify(result.clients[0].workouts)).toBe(before);
    });

    it('does not touch other clients and refuses unknown days or invalid dates', () => {
      const a = client('a');
      const b = client('b');
      const untouched = copyTemplateWorkoutToClient([a, b], template, 2, a.id, '2026-12-16');
      expect(untouched.copied).toBe(1);
      expect(untouched.clients[1].workouts).toEqual([]);
      expect(() => copyTemplateWorkoutToClient([a], template, 5, a.id, '2026-12-16')).toThrow('Choose a workout');
      expect(() => copyTemplateWorkoutToClient([a], template, 0, a.id, '2026-2-31')).toThrow('Choose a valid date');
      const nobody = copyTemplateWorkoutToClient([a], template, 0, 'nobody', '2026-12-16');
      expect(nobody.copied).toBe(0);
      expect(nobody.skipped).toBe(0);
    });
  });

  it('captures a 12-week program with correct day offsets', () => {
    let source = client('twelve');
    source = upsertWorkout(source, { ...blankWorkout('2026-11-01'), title: 'Before window' });
    source = upsertWorkout(source, { ...blankWorkout('2026-11-02'), title: 'Week 1 Mon' });
    source = upsertWorkout(source, { ...blankWorkout('2026-11-11'), title: 'Week 2 Wed' });
    source = upsertWorkout(source, { ...blankWorkout('2027-01-24'), title: 'Week 12 Sun' });
    source = upsertWorkout(source, { ...blankWorkout('2027-01-25'), title: 'Week 13 Mon' });

    const template = createProgramTemplate(source, '12-Week Strength', 'program', '2026-11-04');
    expect(template.scope).toBe('program');
    expect(template.days.map((d) => ({ offset: d.offset, title: d.workout.title }))).toEqual([
      { offset: 0, title: 'Week 1 Mon' },
      { offset: 9, title: 'Week 2 Wed' },
      { offset: 83, title: 'Week 12 Sun' }
    ]);
  });

  it('preserves a workout containing completed logged sets', () => {
    const source = upsertWorkout(client('source'), { ...blankWorkout('2026-11-02'), title: 'Template Bench' });
    const template = createProgramTemplate(source, 'Bench Template', 'week', '2026-11-02');

    const target = upsertWorkout(client('target'), {
      ...blankWorkout('2026-11-09'),
      title: 'Existing Logged Bench',
      status: 'planned',
      blocks: [
        {
          id: 'blk-logged',
          exerciseId: 'ex-bench',
          name: 'Bench Press',
          sets: 1,
          reps: '5',
          loadKg: 70,
          restSec: 90,
          notes: '',
          loggedSets: [{ setNumber: 1, kg: 70, reps: 6, completed: true }]
        }
      ]
    });

    // An occupied destination with logged sets is skipped entirely — the
    // coach's work is never modified by a template apply.
    const result = applyProgramTemplate([target], template, [target.id], '2026-11-09');
    expect(result.skipped).toBe(1);
    expect(result.copied).toBe(0);
    expect(result.clients[0].workouts?.[0].title).toBe('Existing Logged Bench');
    expect(result.clients[0].workouts?.[0].blocks[0].loggedSets[0]).toEqual({
      setNumber: 1,
      kg: 70,
      reps: 6,
      completed: true
    });
  });

  it('preserves unselected clients unchanged', () => {
    const source = upsertWorkout(client('source'), { ...blankWorkout('2026-11-02'), title: 'Monday Plan' });
    const template = createProgramTemplate(source, 'Week Plan', 'week', '2026-11-02');

    const selected = client('selected');
    const unselected = upsertWorkout(client('unselected'), { ...blankWorkout('2026-11-09'), title: 'Keep Unselected' });
    const unselectedBefore = JSON.parse(JSON.stringify(unselected));

    const result = applyProgramTemplate([selected, unselected], template, [selected.id], '2026-11-09');
    expect(result.copied).toBe(1);
    expect(result.clients[0].workouts?.[0].title).toBe('Monday Plan');
    expect(result.clients[1]).toBe(unselected);
    expect(result.clients[1]).toEqual(unselectedBefore);
  });

  it('skips occupied days while filling empty ones, preserving the template, results and other clients', () => {
    const squat = {
      id: 'tpl-a', exerciseId: 'ex-squat', name: 'Back Squat', sets: 3, reps: '5', loadKg: 70,
      restSec: 120, notes: 'Brace hard', loggedSets: []
    };
    const row = {
      id: 'tpl-b', exerciseId: 'ex-row', name: 'Row', sets: 3, reps: '8', loadKg: 40,
      restSec: 90, notes: 'Pause at chest', supersetWithPrevious: true, loggedSets: []
    };
    const template: ProgramTemplate = {
      id: 'tpl-safe', name: 'Safe Week', scope: 'week', createdAt: '2026-12-01',
      days: [
        {
          offset: 0,
          workout: {
            ...blankWorkout('2026-12-07'), id: 'tpl-day-1', title: 'Template Push', focus: 'Strength',
            coachNotes: 'Follow the order', durationMin: 45, blocks: [squat, row]
          }
        },
        {
          offset: 2,
          workout: {
            ...blankWorkout('2026-12-09'), id: 'tpl-day-2', title: 'Template Pull',
            blocks: [{ ...squat, id: 'tpl-c', exerciseId: 'ex-rdl', name: 'RDL', reps: '8' }]
          }
        }
      ]
    };
    const occupied: Workout = {
      ...blankWorkout('2026-11-09'),
      id: 'occupied-day',
      title: 'Coach Session',
      status: 'completed',
      completedAt: '2026-11-09T18:00:00.000Z',
      sessionRpe: 9,
      clientFeedback: 'Tough but good',
      blocks: [
        {
          ...squat, id: 'occupied-block',
          loggedSets: [{ setNumber: 1, kg: 70, reps: 5, completed: true }], rpe: 9, clientNote: 'Heavy'
        },
        { ...row, id: 'occupied-block-2', loggedSets: [{ setNumber: 1, kg: 40, reps: 8, completed: true }] }
      ]
    };
    const target = upsertWorkout(client('target'), occupied);
    const other = upsertWorkout(client('other'), { ...blankWorkout('2026-11-12'), title: 'Other existing day' });
    const unselected = upsertWorkout(client('unselected'), { ...blankWorkout('2026-11-09'), title: 'Keep me' });
    const templateBefore = JSON.stringify(template);
    const occupiedBefore = JSON.stringify(workoutOn(target, '2026-11-09'));
    const otherExistingBefore = JSON.stringify(workoutOn(other, '2026-11-12'));
    const unselectedBefore = JSON.stringify(unselected);

    const applied = applyProgramTemplate([target, other, unselected], template, [target.id, other.id], '2026-11-09');
    // Target day 0 is occupied and skipped; its day 2 is empty and copied. The
    // other client receives both days. The unselected client is not processed.
    expect(applied.copied).toBe(3);
    expect(applied.skipped).toBe(1);

    const [appliedTarget, appliedOther, appliedUnselected] = applied.clients;
    expect(JSON.stringify(workoutOn(appliedTarget, '2026-11-09'))).toBe(occupiedBefore);
    expect(JSON.stringify(workoutOn(appliedOther, '2026-11-12'))).toBe(otherExistingBefore);
    expect(appliedUnselected).toBe(unselected);
    expect(JSON.stringify(appliedUnselected)).toBe(unselectedBefore);
    expect(JSON.stringify(template)).toBe(templateBefore);

    const copiedPull = workoutOn(appliedTarget, '2026-11-11')!;
    expect(copiedPull.status).toBe('planned');
    expect(copiedPull.title).toBe('Template Pull');
    expect(copiedPull.blocks).toHaveLength(1);
    expect(copiedPull.blocks[0]).toMatchObject({
      exerciseId: 'ex-rdl', name: 'RDL', sets: 3, reps: '8', loadKg: 70, restSec: 120, notes: 'Brace hard'
    });
    expect(copiedPull.blocks[0].id).not.toBe('tpl-c');
    expect(copiedPull.blocks[0].loggedSets.every((s) => !s.completed && s.reps === null)).toBe(true);

    const copiedPush = workoutOn(appliedOther, '2026-11-09')!;
    expect(copiedPush.title).toBe('Template Push');
    expect(copiedPush.focus).toBe('Strength');
    expect(copiedPush.coachNotes).toBe('Follow the order');
    expect(copiedPush.durationMin).toBe(45);
    expect(copiedPush.status).toBe('planned');
    expect(copiedPush.blocks.map((b) => [b.name, Boolean(b.supersetWithPrevious), b.notes])).toEqual([
      ['Back Squat', false, 'Brace hard'],
      ['Row', true, 'Pause at chest']
    ]);
    expect(copiedPush.blocks.map((b) => b.id)).not.toEqual(['tpl-a', 'tpl-b']);
    expect(copiedPush.blocks.every((b) => b.loggedSets.length === b.sets &&
      b.loggedSets.every((s) => !s.completed && s.reps === null))).toBe(true);

    // Repeating the same apply is a no-op: no duplicate days, no writes.
    const beforeRepeat = JSON.stringify(applied.clients);
    const again = applyProgramTemplate(applied.clients, template, [target.id, other.id], '2026-11-09');
    expect(again.copied).toBe(0);
    expect(again.skipped).toBe(4);
    expect(JSON.stringify(again.clients)).toBe(beforeRepeat);
  });

  it('applies a week template starting on any weekday, not only Monday', () => {
    const source = upsertWorkout(client('source'), { ...blankWorkout('2026-11-02'), title: 'Mon plan' });
    const template = createProgramTemplate(source, 'Any Day', 'week', '2026-11-02');
    expect(template.days).toHaveLength(1);
    expect(template.days[0].offset).toBe(0);
    // Apply starting on a Thursday: the workout lands on Thursday, not Monday.
    for (const [startDate, expectedDate] of [
      ['2026-11-05', '2026-11-05'], // Thursday
      ['2026-11-06', '2026-11-06'], // Friday
      ['2026-11-07', '2026-11-07'], // Saturday
      ['2026-11-08', '2026-11-08'], // Sunday
      ['2026-11-09', '2026-11-09'], // Monday (normal)
      ['2026-11-10', '2026-11-10'], // Tuesday
      ['2026-11-11', '2026-11-11'], // Wednesday
      // Month boundary
      ['2026-12-01', '2026-12-01'],
      // Year boundary
      ['2027-01-01', '2027-01-01'],
    ] as const) {
      const recipient = client(`r-${startDate}`);
      const result = applyProgramTemplate([recipient], template, [recipient.id], startDate);
      expect(result.copied).toBe(1);
      expect(result.clients[0].workouts?.[0].date).toBe(expectedDate);
      expect(result.clients[0].workouts?.[0].title).toBe('Mon plan');
    }
  });

  it('confirms copied workouts contain no source client results', () => {
    const source = upsertWorkout(client('source'), {
      ...blankWorkout('2026-11-02'),
      title: 'Completed Source Session',
      status: 'completed',
      completedAt: '2026-11-02T14:00:00.000Z',
      sessionRpe: 9,
      clientFeedback: 'Very heavy session',
      blocks: [
        {
          id: 'blk-src',
          exerciseId: 'ex-squat',
          name: 'Back Squat',
          sets: 2,
          reps: '5',
          loadKg: 80,
          restSec: 120,
          notes: 'Brace hard',
          loggedSets: [
            { setNumber: 1, kg: 80, reps: 5, completed: true },
            { setNumber: 2, kg: 80, reps: 5, completed: true }
          ]
        }
      ]
    });

    const template = createProgramTemplate(source, 'Clean Copy Template', 'week', '2026-11-02');
    const recipient = client('recipient');
    const result = applyProgramTemplate([recipient], template, [recipient.id], '2026-11-09');
    const copiedWorkout = result.clients[0].workouts?.[0];

    expect(copiedWorkout?.title).toBe('Completed Source Session');
    expect(copiedWorkout?.status).toBe('planned');
    expect(copiedWorkout?.completedAt).toBeUndefined();
    expect(copiedWorkout?.sessionRpe).toBeUndefined();
    expect(copiedWorkout?.clientFeedback).toBeUndefined();
    expect(copiedWorkout?.blocks[0].loggedSets).toEqual([
      { setNumber: 1, kg: 80, reps: null, completed: false },
      { setNumber: 2, kg: 80, reps: null, completed: false }
    ]);
  });

  it('duplicates a template with fresh IDs, preserved prescriptions, cleared results, and full independence', () => {
    const source: ProgramTemplate = {
      id: 'tpl-source-1',
      name: '12-Week Strength',
      scope: 'program',
      createdAt: '2026-01-01T00:00:00.000Z',
      days: [
        {
          offset: 0,
          workout: {
            id: 'wo-src-1',
            date: '2026-11-02',
            title: 'Upper Control',
            focus: 'Scapular stability',
            coachNotes: 'Keep ribs stacked',
            durationMin: 45,
            status: 'completed',
            completedAt: '2026-11-02T15:00:00.000Z',
            sessionRpe: 8,
            clientFeedback: 'Felt solid',
            blocks: [
              {
                id: 'blk-src-1',
                exerciseId: 'ex-row',
                name: 'Seated Row',
                supersetWithPrevious: false,
                sets: 3,
                reps: '10',
                loadKg: 40,
                restSec: 90,
                notes: 'Pause at chest',
                rpe: 8,
                pain: false,
                clientNote: 'Left felt tight',
                loggedSets: [
                  { setNumber: 1, kg: 40, reps: 10, completed: true },
                  { setNumber: 2, kg: 40, reps: 10, completed: true },
                  { setNumber: 3, kg: 40, reps: 10, completed: true }
                ]
              },
              {
                id: 'blk-src-2',
                exerciseId: 'ex-breath',
                name: '90-90 Breathing',
                supersetWithPrevious: true,
                sets: 0,
                reps: '0',
                loadKg: 0,
                restSec: 0,
                notes: 'Zero values preserved',
                loggedSets: []
              }
            ]
          }
        },
        {
          offset: 77,
          workout: {
            id: 'wo-src-2',
            date: '2027-01-18',
            title: 'Peak Week 12',
            focus: 'Force output',
            status: 'planned',
            blocks: [
              {
                id: 'blk-src-3',
                exerciseId: 'ex-squat',
                name: 'Back Squat',
                sets: 4,
                reps: '4',
                loadKg: 100,
                restSec: 180,
                notes: '',
                loggedSets: []
              }
            ]
          }
        }
      ]
    };
    const sourceSnapshot = JSON.parse(JSON.stringify(source));

    const copy = duplicateProgramTemplate(source, '  12-Week Strength (Copy)  ');
    const copyTwo = duplicateProgramTemplate(source, '12-Week Strength v2');

    expect(copy.id).not.toBe(source.id);
    expect(copyTwo.id).not.toBe(copy.id);
    expect(copy.name).toBe('12-Week Strength (Copy)');
    expect(copy.scope).toBe('program');
    expect(Number.isNaN(Date.parse(copy.createdAt))).toBe(false);
    expect(copy.days).toHaveLength(2);
    expect(copy.days.map((d) => d.offset)).toEqual([0, 77]);

    // Distinct IDs and zero shared nested references
    expect(copy.days).not.toBe(source.days);
    expect(copy.days[0]).not.toBe(source.days[0]);
    expect(copy.days[0].workout).not.toBe(source.days[0].workout);
    expect(copy.days[0].workout.id).not.toBe(source.days[0].workout.id);
    expect(copy.days[1].workout.id).not.toBe(source.days[1].workout.id);
    expect(copy.days[0].workout.blocks).not.toBe(source.days[0].workout.blocks);
    expect(copy.days[0].workout.blocks[0]).not.toBe(source.days[0].workout.blocks[0]);
    expect(copy.days[0].workout.blocks[0].id).not.toBe(source.days[0].workout.blocks[0].id);
    expect(copy.days[0].workout.blocks[1].id).not.toBe(source.days[0].workout.blocks[1].id);
    expect(copy.days[0].workout.blocks[0].loggedSets).not.toBe(source.days[0].workout.blocks[0].loggedSets);

    // Preserved prescriptions & exercise metadata (including zero values and ordering)
    const w0 = copy.days[0].workout;
    expect(w0.title).toBe('Upper Control');
    expect(w0.focus).toBe('Scapular stability');
    expect(w0.coachNotes).toBe('Keep ribs stacked');
    expect(w0.durationMin).toBe(45);
    expect(w0.blocks.map((b) => b.exerciseId)).toEqual(['ex-row', 'ex-breath']);
    expect(w0.blocks[0]).toMatchObject({
      exerciseId: 'ex-row',
      name: 'Seated Row',
      supersetWithPrevious: false,
      sets: 3,
      reps: '10',
      loadKg: 40,
      restSec: 90,
      notes: 'Pause at chest'
    });
    expect(w0.blocks[1]).toMatchObject({
      exerciseId: 'ex-breath',
      name: '90-90 Breathing',
      supersetWithPrevious: true,
      sets: 0,
      reps: '0',
      loadKg: 0,
      restSec: 0,
      notes: 'Zero values preserved',
      loggedSets: []
    });

    // No recorded workout results carried into copy
    expect(w0.status).toBe('planned');
    expect(w0.completedAt).toBeUndefined();
    expect(w0.sessionRpe).toBeUndefined();
    expect(w0.clientFeedback).toBeUndefined();
    expect(w0.blocks[0].rpe).toBeUndefined();
    expect(w0.blocks[0].pain).toBeUndefined();
    expect(w0.blocks[0].clientNote).toBeUndefined();
    expect(w0.blocks[0].loggedSets).toEqual([
      { setNumber: 1, kg: 40, reps: null, completed: false },
      { setNumber: 2, kg: 40, reps: null, completed: false },
      { setNumber: 3, kg: 40, reps: null, completed: false }
    ]);

    // Mutating copy does not affect source
    copy.name = 'Mutated Copy';
    copy.days[0].workout.title = 'Mutated Workout';
    copy.days[0].workout.blocks[0].sets = 99;
    copy.days[0].workout.blocks[0].loadKg = 120;
    copy.days[0].workout.blocks[0].notes = 'Changed cue';
    expect(source).toEqual(sourceSnapshot);
  });

  it('rejects blank or whitespace-only copy names', () => {
    const source = createProgramTemplate(
      upsertWorkout(client('source'), { ...blankWorkout('2026-11-02'), title: 'Session A' }),
      'Original',
      'week',
      '2026-11-02'
    );
    expect(() => duplicateProgramTemplate(source, '')).toThrow('Enter a template name.');
    expect(() => duplicateProgramTemplate(source, '   \t\n  ')).toThrow('Enter a template name.');
  });
});
