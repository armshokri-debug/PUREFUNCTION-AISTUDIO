import { ClientProfile, Workout } from '../types';
import { addDays, addWorkoutSession, appendWorkoutSessions, canAddWorkoutSession, cloneWorkout, formatDate, newId, removeWorkout, startOfWeek, upsertWorkout, workoutOn } from './workouts';

export interface ProgramTemplate {
  id: string;
  name: string;
  scope: 'week' | 'program';
  createdAt: string;
  days: { offset: number; workout: Workout }[];
}

/** Neutral template-relative day label for editors that have no chosen start date. */
export function templateOffsetLabel(offset: number): string {
  const safeOffset = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  return `Day ${safeOffset >= 0 ? `+${safeOffset}` : safeOffset}`;
}

/** Actual calendar date a template workout lands on for the selected start date. */
export function templateScheduledDayLabel(offset: number, startDate: string, firstOffset: number): string {
  const safeOffset = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  const safeFirst = Number.isFinite(firstOffset) ? Math.trunc(firstOffset) : 0;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || addDays(startDate, 0) !== startDate) {
    return templateOffsetLabel(safeOffset);
  }
  return formatDate(addDays(startDate, safeOffset - safeFirst), { weekday: true });
}

export function createProgramTemplate(
  client: ClientProfile, name: string, scope: 'week' | 'program', sourceDate: string
): ProgramTemplate {
  const start = startOfWeek(sourceDate);
  const length = scope === 'week' ? 7 : 84;
  const days = (client.workouts ?? [])
    .filter((w) => w.date >= start && w.date < addDays(start, length))
    .map((w) => ({
      offset: Math.round((Date.parse(`${w.date}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86400000),
      workout: cloneWorkout(w, w.date)
    }))
    .sort((a, b) => a.offset - b.offset);
  if (!name.trim()) throw new Error('Enter a template name.');
  if (!days.length) throw new Error('No workouts in the selected period.');
  return {
    id: `template-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    name: name.trim(), scope, days, createdAt: new Date().toISOString()
  };
}

/** Creates an independent copy of an existing template with fresh IDs and no recorded results. */
export function duplicateProgramTemplate(source: ProgramTemplate, name: string): ProgramTemplate {
  const trimmedName = name.trim();
  if (!trimmedName) throw new Error('Enter a template name.');
  return {
    id: newId('template'),
    name: trimmedName,
    scope: source.scope,
    createdAt: new Date().toISOString(),
    days: (source.days ?? []).map((day) => {
      const blocks = Array.isArray(day.workout.blocks) ? day.workout.blocks : [];
      const workout = cloneWorkout({ ...day.workout, blocks }, day.workout.date);
      return {
        offset: day.offset,
        workout
      };
    })
  };
}

/** Existing logged results are never overwritten; clones contain no client results. */
export function applyProgramTemplate(
  clients: ClientProfile[], template: ProgramTemplate, ids: string[], startDate: string
): { clients: ClientProfile[]; copied: number; skipped: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || addDays(startDate, 0) !== startDate) throw new Error('Choose a valid start date.');
  const firstOffset = Math.min(...template.days.map(day => day.offset));
  const selected = new Set(ids);
  let copied = 0, skipped = 0;
  const next = clients.map((client) => {
    if (!selected.has(client.id)) return client;
    const pairs = template.days.map(({ offset, workout }) => ({
      from: workout, toDate: addDays(startDate, offset - firstOffset), key: `template:${template.id}:${startDate}:${workout.id}`
    }));
    const result = appendWorkoutSessions(client, pairs);
    copied += result.copied;
    skipped += result.skipped;
    return result.client;
  });
  return { clients: next, copied, skipped };
}

/** Copies one template workout into one client's calendar on the chosen date.
 * It rides the same safe append path as a full template apply: an occupied
 * destination day is skipped and never overwritten, results on that day are
 * untouched, and the template itself stays unchanged. */
export function copyTemplateWorkoutToClient(
  clients: ClientProfile[], template: ProgramTemplate, dayOffset: number, clientId: string, date: string
): { clients: ClientProfile[]; copied: number; skipped: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date) throw new Error('Choose a valid date.');
  const day = (template.days ?? []).find(d => d.offset === dayOffset);
  if (!day) throw new Error('Choose a workout from this template.');
  let copied = 0, skipped = 0;
  const next = clients.map((client) => {
    if (client.id !== clientId) return client;
    const result = appendWorkoutSessions(client, [{
      from: day.workout, toDate: date, key: `template:${template.id}:${date}:${day.workout.id}`
    }]);
    copied += result.copied;
    skipped += result.skipped;
    return result.client;
  });
  return { clients: next, copied, skipped };
}

const sameWorkout = (a: Workout | null, b: Workout | null): boolean => {
  const canonical = (value: Workout | null) => JSON.stringify(value, (_, child: unknown) =>
    child && typeof child === 'object' && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => a.localeCompare(b))) : child);
  return canonical(a) === canonical(b);
};

export type SingleWorkoutMode = 'new' | 'replace' | 'add';
export type SingleWorkoutReceipt = { clientId: string; date: string; before: Workout | null; posted: Workout };

export function postSingleTemplateWorkout(client: ClientProfile, template: ProgramTemplate, dayOffset: number,
  date: string, mode: SingleWorkoutMode, expected: Workout | null, edited?: Workout):
  { client: ClientProfile; receipt: SingleWorkoutReceipt } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || addDays(date, 0) !== date) throw Error('Choose a valid date.');
  const day = template.days.find(d => d.offset === dayOffset);
  if (!day || client.archived) throw Error('Choose an available client and workout.');
  const existing = workoutOn(client, date) ?? null;
  if (!sameWorkout(existing, expected)) throw Error('The calendar changed. Review the date again before posting.');
  if ((existing && mode === 'new') || (!existing && mode !== 'new')) throw Error('Choose how to handle the existing workout.');
  if (existing && !canAddWorkoutSession(existing)) throw Error('Recorded or completed workouts are protected. Choose a different date.');
  const source = edited ?? day.workout;
  if (!source.blocks.length || source.blocks.some(block => !Number.isSafeInteger(block.sets) || block.sets < 0 || block.sets > 100 ||
    !Number.isFinite(block.loadKg) || block.loadKg < 0 || !Number.isSafeInteger(block.restSec) || block.restSec < 0))
    throw Error('Review the workout prescriptions before posting.');
  const copy: Workout = { ...cloneWorkout(source, date), templateOrigin: {
    programName: template.name, week: 1 + Math.floor(dayOffset / 7), day: 1 + dayOffset % 7
  } };
  const posted = existing && mode === 'add' ? addWorkoutSession(existing, copy, newId('copy')) :
    existing ? { ...copy, id: existing.id, ...(existing.programSource ? { programSource: existing.programSource } : {}) } : copy;
  return { client: upsertWorkout(client, posted), receipt: { clientId: client.id, date, before: existing, posted } };
}

/** Undo is conditional: never clobber a later edit or workout result. */
export function undoSingleTemplateWorkout(client: ClientProfile, receipt: SingleWorkoutReceipt): ClientProfile {
  if (client.id !== receipt.clientId || !sameWorkout(workoutOn(client, receipt.date) ?? null, receipt.posted))
    throw Error('The posted workout changed. Undo would erase later work, so nothing was changed.');
  return receipt.before ? upsertWorkout(client, receipt.before) : removeWorkout(client, receipt.posted.id);
}
