import type { Exercise, Workout } from '../types';
import type { ProgramTemplate } from './programTemplates';
import { addDays, parseISODate, toISODate } from './workouts';

export type ProgramDuration = { value: number; unit: 'weeks' | 'months' };
export type ProgramDetails = { category: string; goal: string; status: 'draft' | 'ready'; duration: ProgramDuration; sessionsPerWeek: number };
export type TrainerProgram = ProgramTemplate & { library?: ProgramDetails };
export type ProgramLibraryRow = { data: TrainerProgram; number: number; revision: number; ownerId: string | null; designer: string | null; editable: boolean };

export type TrainingContext = {
  goals: { label: string; patterns: string[]; term?: 'short' | 'long' }[];
  limitations: { kind: 'movement' | 'exercise' | 'equipment'; value: string }[];
  goalsText?: string;
  limitationsText?: string;
};
export const emptyTrainingContext: TrainingContext = { goals: [], limitations: [] };
export type ProgramFinding = { kind: 'rule' | 'suggestion'; message: string };
export type AssignmentSelection = { start: string; weekdays: number[]; duration: ProgramDuration };
export type AssignmentPreview = { date: string; workout: Workout; conflict: boolean };

// Names stay in the local review. A provider receives only a validated schedule projection.
export interface AssignmentIntent {
  source: 'text' | 'voice';
  programQuery: string;
  clientQuery?: string;
  frequency?: number;
  chooseDays?: boolean;
  conflictingDays?: boolean;
  invalidStart?: boolean;
  invalidDuration?: boolean;
  schedule: Partial<AssignmentSelection>;
}
export interface AssignmentIntentReview {
  intent: AssignmentIntent;
  unresolved: string[];
  requiresTrainerReview: true;
  suggestedWeekdays?: number[];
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

type ProgressionEvidence = { workouts?: readonly Workout[]; before: string };

function checkProgression(plan: readonly Workout[], evidence: ProgressionEvidence): ProgramFinding[] {
  const recent = new Map<string, Workout['blocks'][]>();
  const history = (evidence.workouts ?? [])
    .filter(workout => workout.status === 'completed' && workout.date < evidence.before)
    .sort((a, b) => b.date.localeCompare(a.date));
  for (const workout of history) {
    for (const id of new Set(workout.blocks.map(block => block.exerciseId))) {
      const previous = recent.get(id) ?? [];
      if (previous.length < 2) recent.set(id, [...previous, workout.blocks.filter(block => block.exerciseId === id)]);
    }
  }
  const visited = new Set<string>();
  const findings: ProgramFinding[] = [];
  for (const workout of plan) for (const block of workout.blocks) {
    if (visited.has(block.exerciseId)) continue;
    visited.add(block.exerciseId);
    const sessions = recent.get(block.exerciseId) ?? [];
    if (sessions[0]?.some(previous => previous.pain)) {
      findings.push({ kind: 'suggestion', message: `Review ${block.name}. Pain was logged in the most recent completed session for this exercise.` });
      continue;
    }
    const measured = sessions.flat().flatMap(previous => previous.loggedSets)
      .filter(set => set.completed && typeof set.kg === 'number' && set.kg > 0 && Number.isFinite(set.kg))
      .flatMap(set => set.kg === null ? [] : [set.kg]);
    const heaviest = measured.reduce((max, load) => Math.max(max, load), 0);
    if (heaviest > 0 && block.loadKg > heaviest) {
      findings.push({ kind: 'suggestion', message: `Review ${block.name}. Its first planned load is ${block.loadKg} kg and the highest completed set across up to two recent sessions was ${heaviest} kg.` });
    }
  }
  return findings;
}

export function validateTrainingPlan(workouts: readonly Workout[], context: TrainingContext,
  exercise: (id: string) => Exercise | undefined, progression?: ProgressionEvidence): ProgramFinding[] {
  const matched = new Set<string>();
  const patterns = new Set<string>();
  let missingMetadata = false;
  for (const workout of workouts) for (const block of workout.blocks) {
    const detail = block.classification ?? exercise(block.exerciseId);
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
  if (context.goalsText?.trim()) {
    findings.push({ kind: 'suggestion', message: 'Review coverage of the written training goals manually.' });
  }
  if (context.limitationsText?.trim()) {
    findings.push({ kind: 'suggestion', message: 'Review the written limitations against the selected exercises.' });
  }
  if (progression) findings.push(...checkProgression(workouts, progression));
  return findings;
}
