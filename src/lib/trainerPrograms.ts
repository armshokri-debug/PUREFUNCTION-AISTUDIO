import type { Exercise, Workout } from '../types';
import type { ProgramTemplate } from './programTemplates';
import { addDays, parseISODate, toISODate } from './workouts';

export type ProgramDuration = { value: number; unit: 'weeks' | 'months' };
export type ProgramDetails = { category: string; goal: string; status: 'draft' | 'ready'; duration: ProgramDuration; sessionsPerWeek: number };
export type TrainerProgram = ProgramTemplate & { library?: ProgramDetails };
export type ProgramLibraryRow = { data: TrainerProgram; number: number; revision: number; ownerId: string | null; designer: string | null; editable: boolean };

export type TrainingContext = {
  goals: { label: string; patterns: string[] }[];
  limitations: { kind: 'movement' | 'exercise' | 'equipment'; value: string }[];
};
export const emptyTrainingContext: TrainingContext = { goals: [], limitations: [] };
export type ProgramFinding = { kind: 'rule' | 'suggestion'; message: string };
export type AssignmentSelection = { start: string; weekdays: number[]; duration: ProgramDuration };
export type AssignmentPreview = { date: string; workout: Workout; conflict: boolean };

// Future providers only receive an explicitly reviewed, minimal input defined by the caller.
export interface AssignmentIntent {
  source: 'text' | 'voice';
  programQuery: string;
  schedule: Partial<AssignmentSelection>;
}
export interface AssignmentIntentReview {
  intent: AssignmentIntent;
  unresolved: string[];
  requiresTrainerReview: true;
}

export function programNumber(number: number): string {
  return 'PF-' + String(number).padStart(3, '0');
}

export function durationEnd(start: string, duration: ProgramDuration): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || addDays(start, 0) !== start ||
    !Number.isInteger(duration.value) || duration.value < 1 ||
    duration.value > (duration.unit === 'weeks' ? 52 : 12)) throw Error('Enter a valid start date and duration.');
  if (duration.unit === 'weeks') return addDays(start, duration.value * 7);
  const date = parseISODate(start);
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + duration.value);
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(day, last));
  return toISODate(date);
}

export function previewProgramAssignment(program: TrainerProgram, selection: AssignmentSelection, occupied: Set<string>): AssignmentPreview[] {
  const { start, weekdays, duration } = selection;
  const end = durationEnd(start, duration);
  if (!weekdays.length || new Set(weekdays).size !== weekdays.length ||
    weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw Error('Select distinct training days.');
  const startDay = (parseISODate(start).getDay() + 6) % 7;
  const offsets = weekdays.map(day => (day - startDay + 7) % 7).sort((a, b) => a - b);
  const slots = new Map<number, number>();
  if (!program.days.length) throw Error('This program has no workouts.');
  return [...program.days].sort((a,b) => a.offset-b.offset).map(day => {
    const week = Math.floor(day.offset / 7);
    const slot = slots.get(week) ?? 0;
    slots.set(week, slot+1);
    if (slot >= offsets.length) throw Error(`Week ${week+1} needs more training days.`);
    const date = addDays(start, week*7+offsets[slot]);
    if (date >= end) throw Error('The selected duration cuts off workouts. Extend it or review the source schedule.');
    return { date, workout: day.workout, conflict: occupied.has(date) };
  });
}

const normalize = (value: string) => value.trim().toLowerCase();

export function validateTrainingPlan(workouts: readonly Workout[], context: TrainingContext,
  exercise: (id: string) => Exercise | undefined): ProgramFinding[] {
  const matched = new Set<string>();
  const patterns = new Set<string>();
  let missingMetadata = false;
  for (const workout of workouts) for (const block of workout.blocks) {
    const detail = exercise(block.exerciseId);
    if (detail?.pattern) patterns.add(normalize(detail.pattern));
    else missingMetadata = true;
    for (const limit of context.limitations) {
      const value = normalize(limit.value);
      const keys = limit.kind === 'exercise' ? [block.exerciseId, block.name] :
        [limit.kind === 'movement' ? detail?.pattern : detail?.equipment];
      if (value && keys.some(key => key !== undefined && normalize(key) === value)) {
        matched.add(`${block.name} matches recorded ${limit.kind} limitation “${limit.value}”.`);
      }
    }
  }
  const findings: ProgramFinding[] = [...matched].map(message => ({ kind: 'rule', message }));
  for (const goal of context.goals) {
    const uncovered = goal.patterns.filter(pattern => !patterns.has(normalize(pattern)));
    if (uncovered.length) findings.push({ kind: 'suggestion', message: `Review “${goal.label}”. No tagged exercise covers ${uncovered.join(', ')}.` });
    else if (!goal.patterns.length) findings.push({ kind: 'suggestion', message: `Review coverage of “${goal.label}” manually.` });
  }
  if (missingMetadata && context.limitations.some(limit => limit.kind !== 'exercise')) {
    findings.push({ kind: 'suggestion', message: 'Some exercises lack movement tags. Review those exercises against the recorded limitations.' });
  }
  return findings;
}
