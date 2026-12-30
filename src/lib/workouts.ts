import {
  ClientProfile,
  DayWorkout,
  Equipment,
  Exercise,
  MovementPattern,
  PlaneOfMotion,
  ProgramPhase,
  BodyPart,
  SetLog,
  Workout,
  WorkoutBlock,
  WorkoutExerciseBlock
} from '../types';
import { WEIGHT_UNIT, formatWeight, kgToLb, lbToKg, roundLb } from './units';

/* ===========================================================================
 * Dates (local calendar days as YYYY-MM-DD, weeks start on Monday)
 * ======================================================================== */

export function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseISODate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(iso: string, days: number): string {
  const d = parseISODate(iso);
  d.setDate(d.getDate() + days);
  return toISODate(d);
}

export function todayISO(now: Date = new Date()): string {
  return toISODate(now);
}

/** Monday of the week containing `iso`. */
export function startOfWeek(iso: string): string {
  const d = parseISODate(iso);
  const dow = (d.getDay() + 6) % 7; // Mon=0 … Sun=6
  return addDays(iso, -dow);
}

export function weekDates(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function dayShort(iso: string): string {
  return DOW[parseISODate(iso).getDay()];
}

export function formatDate(iso: string, opts: { weekday?: boolean } = {}): string {
  const d = parseISODate(iso);
  const base = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return opts.weekday ? `${DOW[d.getDay()]}, ${base}` : base;
}

/** Exact server-recorded time of day, shown beside a note's date. */
export function formatTimeOfDay(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function formatWeekRange(weekStart: string): string {
  const end = addDays(weekStart, 6);
  const s = parseISODate(weekStart);
  const e = parseISODate(end);
  return s.getMonth() === e.getMonth()
    ? `${MONTHS[s.getMonth()]} ${s.getDate()} – ${e.getDate()}`
    : `${formatDate(weekStart)} – ${formatDate(end)}`;
}

/* ===========================================================================
 * Ids
 * ======================================================================== */

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ===========================================================================
 * Prescriptions
 * ======================================================================== */

export interface RepTarget {
  kind: 'reps' | 'time' | 'amrap';
  min: number;
  max: number;
}

/** "8" → 8–8, "8-10" / "8–10" → 8–10, "30s" / "45 sec" → time, "AMRAP" → amrap. */
export function parseReps(text: string): RepTarget {
  const t = (text || '').trim().toLowerCase();
  if (t.includes('amrap') || t === 'max') return { kind: 'amrap', min: 1, max: Infinity };
  const time = t.match(/^(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|")(?:(?:\s*\/?\s*(?:each\s+)?side)|(?:\s+per\s+side))?$/);
  if (time) {
    const seconds = Number(time[1]) * (time[2].startsWith('m') ? 60 : 1);
    return { kind: 'time', min: seconds, max: seconds };
  }
  const range = t.match(/^(\d+)\s*[-–to]+\s*(\d+)/);
  if (range) {
    const a = Number(range[1]);
    const b = Number(range[2]);
    return { kind: 'reps', min: Math.min(a, b), max: Math.max(a, b) };
  }
  const single = t.match(/^(\d+)/);
  if (single) return { kind: 'reps', min: Number(single[1]), max: Number(single[1]) };
  return { kind: 'reps', min: 0, max: 0 };
}

/** A1, A2, B, C1, C2 … — exercises paired with the previous one share a letter. */
export function orderLabels(blocks: Pick<WorkoutBlock, 'supersetWithPrevious'>[]): string[] {
  const letters: number[] = [];
  blocks.forEach((b, i) => {
    letters.push(i > 0 && b.supersetWithPrevious ? letters[i - 1] : (letters[i - 1] ?? -1) + 1);
  });
  return blocks.map((_, i) => {
    const letter = String.fromCharCode(65 + (letters[i] % 26));
    const group = letters.filter((l) => l === letters[i]).length;
    if (group === 1) return letter;
    const pos = letters.slice(0, i + 1).filter((l) => l === letters[i]).length;
    return `${letter}${pos}`;
  });
}

/** Shared presentation model: the first exercise is a member of its group too. */
export function workoutExerciseGroups(blocks: Pick<WorkoutBlock, 'supersetWithPrevious'>[]) {
  const labels = orderLabels(blocks);
  return blocks.map((_, index) => {
    let start = index;
    while (start > 0 && blocks[start].supersetWithPrevious) start--;
    let end = index;
    while (end + 1 < blocks.length && blocks[end + 1].supersetWithPrevious) end++;
    const groupSize = end - start + 1;
    return {
      label: labels[index],
      groupLabel: labels[start].replace(/\d+$/, ''),
      groupSize,
      isPaired: index > start,
      startsSuperset: index === start && groupSize > 1,
      inSuperset: groupSize > 1
    };
  });
}

export function emptySets(count: number, kg: number | null): SetLog[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => ({
    setNumber: i + 1,
    kg,
    reps: null,
    completed: false
  }));
}

/** Keeps logged sets in step with the prescribed set count. */
export function resizeSets(sets: SetLog[], count: number, kg: number | null): SetLog[] {
  if (sets.length === count) return sets;
  if (sets.length > count) return sets.slice(0, count);
  return [...sets, ...emptySets(count - sets.length, kg).map((s, i) => ({ ...s, setNumber: sets.length + i + 1 }))];
}

export function defaultBlockFor(exercise: Exercise): WorkoutBlock {
  const light = exercise.equipment === 'Bodyweight' || exercise.equipment === 'Foam Roller';
  const reps =
    exercise.pattern === 'Breathing' || exercise.phase === 'Reposition'
      ? '5'
      : exercise.pattern === 'Mobility'
      ? '8'
      : '8-10';
  return {
    id: newId('blk'),
    exerciseId: exercise.id,
    ...(exercise.isCustom && exercise.pattern ? { classification: { pattern: exercise.pattern, bodyPart: exercise.bodyPart, equipment: exercise.equipment, plane: exercise.plane, phase: exercise.phase } } : {}),
    name: exercise.name,
    sets: 3,
    reps,
    loadKg: 0,
    restSec: light ? 45 : 90,
    notes: exercise.cues[0] ?? '',
    loggedSets: emptySets(3, light ? 0 : null)
  };
}


/** A rest interval in a superset starts after its final exercise, not between
 * back-to-back movements. Independent exercises keep their normal rest timer. */
export function restAfterExercise(
  blocks: Pick<WorkoutBlock, 'id' | 'supersetWithPrevious'>[],
  blockId: string
): boolean {
  const index = blocks.findIndex((b) => b.id === blockId);
  return index >= 0 && !blocks[index + 1]?.supersetWithPrevious;
}

/** Classification reuses the existing taxonomy: an explicit pattern keeps
 * progression analytics (axisOf / patternSpectrum) classifying the movement,
 * while an empty pattern keeps the existing name-based fallback. */
export interface CustomExerciseClassification {
  bodyPart?: BodyPart;
  pattern?: MovementPattern;
  equipment?: Equipment;
  plane?: PlaneOfMotion;
  phase?: ProgramPhase;
}

/** A coach-created exercise with a deterministic ID. Same name → same ID,
 * so repeated creation never produces duplicates in the exercise library and
 * every logged result of that name stays attached to it. Classification never
 * changes the ID: editing the classification updates future uses only. */
export function customExercise(input: string, classification?: CustomExerciseClassification): Exercise {
  const name = input.replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 120 || /[\u0000-\u001F\u007F]/.test(input)) {
    throw new Error('Enter a movement name between 2 and 120 characters.');
  }
  const c = classification ?? {};
  return {
    id: `manual:${name.toLocaleLowerCase('en-US')}`,
    name,
    bodyPart: c.bodyPart ?? 'Full Body',
    equipment: c.equipment ?? 'Other',
    ...(c.pattern ? { pattern: c.pattern } : {}),
    ...(c.plane ? { plane: c.plane } : {}),
    ...(c.phase ? { phase: c.phase } : {}),
    cues: [],
    isCustom: true,
    source: 'coach'
  };
}

/** A free-text exercise lives in the workout itself; it is not added to the
 * coach's shared exercise library. Deterministic names keep workout history
 * meaningful across sessions and copied workout dates. */
export function customWorkoutBlock(input: string, classification?: CustomExerciseClassification): WorkoutBlock {
  return defaultBlockFor(customExercise(input, classification));
}

export function blankWorkout(date: string): Workout {
  return { id: newId('wo'), date, title: 'Workout', focus: '', blocks: [], status: 'planned' };
}

/** Fresh copy for another day: new ids, results cleared. */
export function cloneWorkout(w: Workout, date: string): Workout {
  const ids = new Map(w.blocks.map(block => [block.id, newId('blk')]));
  return {
    id: newId('wo'),
    date,
    title: w.title,
    focus: w.focus,
    coachNotes: w.coachNotes,
    durationMin: w.durationMin,
    status: 'planned',
    ...(w.templateOrigin ? { templateOrigin: { ...w.templateOrigin } } : {}),
    copiedSessions: w.copiedSessions?.map(session => ({ ...session, key: newId('copied'), id: newId('wo'),
      blockIds: session.blockIds.flatMap(id => ids.has(id) ? [ids.get(id)!] : []) })),
    blocks: w.blocks.map((b) => ({
      id: ids.get(b.id)!,
      exerciseId: b.exerciseId,
      name: b.name,
      ...(b.classification ? { classification: { ...b.classification } } : {}),
      supersetWithPrevious: b.supersetWithPrevious,
      sets: b.sets,
      reps: b.reps,
      loadKg: b.loadKg,
      restSec: b.restSec,
      notes: b.notes,
      loggedSets: emptySets(b.sets, b.loadKg || null)
    }))
  };
}

/* ===========================================================================
 * Client workout list helpers
 * ======================================================================== */

export const hasSetDuration = (s: SetLog) =>
  s.durationSec != null || s.durationLeftSec != null || s.durationRightSec != null;

/** A set already carries a client result: completed, reps entered or a duration. */
export const setHasLoggedData = (s: SetLog): boolean =>
  s.completed || s.reps != null || hasSetDuration(s);

/** One movement carries a recorded result when any set has client data, an
 * entered load differs from the prescribed one, or the coach recorded RPE, pain
 * or a client note. A bodyweight zero (loadKg 0 with kg 0) matches its own
 * prescription and is therefore not an edit. */
export function blockHasRecordedResults(block: WorkoutBlock): boolean {
  return (
    !!block.rpe ||
    !!block.pain ||
    !!block.clientNote?.trim() ||
    block.loggedSets.some((s) => setHasLoggedData(s) || (s.kg != null && s.kg !== block.loadKg))
  );
}

export function hasResults(w: Workout): boolean {
  return (
    w.status === 'completed' ||
    w.sessionRpe != null ||
    !!w.clientFeedback?.trim() ||
    w.blocks.some(
      (b) =>
        b.rpe != null ||
        !!b.pain ||
        !!b.clientNote?.trim() ||
        b.loggedSets.some((s) => s.completed || s.reps != null || hasSetDuration(s))
    )
  );
}

/** Client-entered loads that differ from the prescription are a client edit even
 * when no set is completed yet. A zero bodyweight load equals its own
 * prescription and is never mistaken for an edit. */
export function hasEditedLoads(w: Workout): boolean {
  return w.blocks.some((b) => b.loggedSets.some((s) => s.kg != null && s.kg !== b.loadKg));
}

/** One movement may be relabelled only while it carries no result of any kind:
 * no completed or partially logged set, no timed result, no changed load, no
 * RPE, pain or client note, and no session-level result that would then
 * describe a different movement. Everything else keeps its recorded history. */
export function blockIsReplaceable(workout: Workout, block: WorkoutBlock): boolean {
  return (
    workout.status === 'planned' &&
    !workout.completedAt &&
    workout.sessionRpe == null &&
    !workout.clientFeedback?.trim() &&
    !blockHasRecordedResults(block)
  );
}

/** Applies one coach edit to a movement without rewriting anything the client
 * already recorded. A completed or partially logged set, or a set whose entered
 * load differs from the prescription, keeps its own values when the prescribed
 * sets or load change; a set with no client data follows the new load. */
export function applyBlockPatch(workout: Workout, blockId: string, patch: Partial<WorkoutBlock>): Workout {
  return {
    ...workout,
    blocks: workout.blocks.map((block) => {
      if (block.id !== blockId) return block;
      const next = { ...block, ...patch };
      if (patch.sets === undefined && patch.loadKg === undefined) return next;
      const lastLogged = next.loggedSets.reduce(
        (max, s, index) => (setHasLoggedData(s) ? index + 1 : max),
        0
      );
      const resized = resizeSets(next.loggedSets, Math.max(next.sets, lastLogged), next.loadKg || null);
      next.loggedSets =
        patch.loadKg !== undefined
          ? resized.map((s) =>
              setHasLoggedData(s) || (s.kg != null && s.kg !== block.loadKg)
                ? s
                : { ...s, kg: next.loadKg || null }
            )
          : resized;
      return next;
    })
  };
}

/** Two movements sharing one display name would make the client's history and
 * the coach's log ambiguous, so a custom name must be unique in a workout. */
const normalizeBlockName = (name: string) => name.replace(/\s+/g, ' ').trim().toLocaleLowerCase('en-US');

export function hasDuplicateBlockName(blocks: WorkoutBlock[], name: string, exceptId?: string): boolean {
  const key = normalizeBlockName(name);
  if (!key) return false;
  return blocks.some((b) => b.id !== exceptId && normalizeBlockName(b.name) === key);
}

export type CustomEditorRefusal = 'workout-changed' | 'block-removed' | 'block-has-results' | 'duplicate-name';
export interface CustomEditorDraft { name: string; notes: string; sets: number; reps: string }
export interface CustomEditorTarget { clientId: string; date: string; workoutId: string; blockId?: string }

export type CustomEditorResult =
  | { ok: true; workout: Workout }
  | { ok: false; reason: CustomEditorRefusal };

/** Decides whether an open custom-exercise editor may still write. Pure: it
 * never mutates anything and never invents IDs, so the caller can apply the
 * result through the ordinary save path or stop with a refusal. The workout
 * must still exist under the editor's own date and id — a changed client,
 * date, removed or re-created workout all refuse as 'workout-changed' — and a
 * replacement refuses when the movement recorded any result in between. */
export function applyCustomEditor(
  clientWorkouts: readonly Workout[] | undefined,
  editor: CustomEditorTarget,
  draft: CustomEditorDraft,
  resolved?: Exercise
): CustomEditorResult {
  const existing = (clientWorkouts ?? []).find(w => w.date === editor.date && w.id === editor.workoutId);
  if (!existing) return { ok: false, reason: 'workout-changed' };
  if (editor.blockId) {
    const current = existing.blocks.find(b => b.id === editor.blockId);
    if (!current) return { ok: false, reason: 'block-removed' };
    if (hasDuplicateBlockName(existing.blocks, draft.name, editor.blockId)) return { ok: false, reason: 'duplicate-name' };
    if (!blockIsReplaceable(existing, current)) return { ok: false, reason: 'block-has-results' };
    const fresh = resolved ? defaultBlockFor(resolved) : customWorkoutBlock(draft.name);
    return { ok: true, workout: { ...existing, blocks: existing.blocks.map(b => b.id === current.id ? {
      ...fresh,
      id: current.id,
      supersetWithPrevious: current.supersetWithPrevious,
      sets: draft.sets,
      reps: draft.reps,
      notes: draft.notes,
      loadKg: current.loadKg,
      restSec: current.restSec,
      loggedSets: resizeSets([], draft.sets, current.loadKg || null)
    } : b) } };
  }
  if (hasDuplicateBlockName(existing.blocks, draft.name)) return { ok: false, reason: 'duplicate-name' };
  const fresh = resolved ? defaultBlockFor(resolved) : customWorkoutBlock(draft.name);
  return { ok: true, workout: { ...existing, blocks: [...existing.blocks, {
    ...fresh, sets: draft.sets, reps: draft.reps, notes: draft.notes,
    loggedSets: resizeSets([], draft.sets, null) }] } };
}

export function workoutOn(client: ClientProfile, date: string): Workout | undefined {
  return (client.workouts ?? []).find((w) => w.date === date);
}

/** Status for display: a planned workout in the past with nothing logged counts as missed. */
export function effectiveStatus(w: Workout, today: string = todayISO()): Workout['status'] {
  if (w.status !== 'planned') return w.status;
  if (w.date < today && !hasResults(w)) return 'missed';
  return 'planned';
}

function sortByDate(list: Workout[]): Workout[] {
  return [...list].sort((a, b) => a.date.localeCompare(b.date));
}

/** Insert or replace the workout for its date (one workout per day). */
export function upsertWorkout(client: ClientProfile, workout: Workout): ClientProfile {
  const others = (client.workouts ?? []).filter((w) => w.id !== workout.id && w.date !== workout.date);
  return { ...client, workouts: sortByDate([...others, workout]) };
}

export function removeWorkout(client: ClientProfile, workoutId: string): ClientProfile {
  return { ...client, workouts: (client.workouts ?? []).filter((w) => w.id !== workoutId) };
}

export interface CopyResult {
  client: ClientProfile;
  copied: number;
  skipped: number;
}

/**
 * Copies workouts to other dates.
 *
 * The safe default never modifies a day that already has a workout: it is
 * skipped byte-for-byte. An explicit replace (the coach's own confirmation) may
 * overwrite a planned day, keeping its row ID so cloud sync replaces that row,
 * but a destination holding any recorded result or edited load is always
 * protected. Recorded results are never overwritten in any mode.
 */
export function copyWorkouts(
  client: ClientProfile,
  pairs: { from: Workout; toDate: string }[],
  replace = false
): CopyResult {
  let next = client;
  let copied = 0;
  let skipped = 0;
  for (const { from, toDate } of pairs) {
    if (from.date === toDate) {
      skipped++;
      continue;
    }
    const existing = workoutOn(next, toDate);
    if (existing && (hasResults(existing) || hasEditedLoads(existing))) {
      skipped++;
      continue;
    }
    if (existing && !replace) {
      skipped++;
      continue;
    }
    const copy = cloneWorkout(from, toDate);
    // Keep the destination row so cloud sync can replace it with a versioned update.
    next = upsertWorkout(next, existing ? { ...copy, id: existing.id } : copy);
    copied++;
  }
  return { client: next, copied, skipped };
}

/**
 * Transfer a single scheduled workout between calendar days.
 *
 * Refuses to erase logged results or silently replace an existing planned day.
 * A move keeps the stable ID (one row update changes only its date) and is only
 * accepted onto an empty day: replacing an occupied day in a move would delete
 * the destination row before the move is confirmed. Copying creates independent
 * IDs and clears client logs, while preserving all exercise prescriptions,
 * notes, loads, rep targets and superset links; an explicit replace of a planned
 * day reuses that day's row ID.
 */
export type WorkoutTransferMode = 'move' | 'copy';
export type WorkoutTransferStatus =
  | 'done' | 'same-day' | 'missing-source' | 'source-protected'
  | 'destination-protected' | 'destination-occupied' | 'blocked-sync';

export interface WorkoutTransferResult {
  client: ClientProfile;
  status: WorkoutTransferStatus;
}

export function transferWorkout(
  client: ClientProfile,
  sourceDate: string,
  targetDate: string,
  mode: WorkoutTransferMode,
  replaceExisting = false
): WorkoutTransferResult {
  if (sourceDate === targetDate) return { client, status: 'same-day' };
  const source = workoutOn(client, sourceDate);
  if (!source) return { client, status: 'missing-source' };
  if (mode === 'move' && (hasResults(source) || source.status !== 'planned')) {
    return { client, status: 'source-protected' };
  }
  const existing = workoutOn(client, targetDate);
  if (existing && (hasResults(existing) || hasEditedLoads(existing))) {
    return { client, status: 'destination-protected' };
  }
  // Moving onto an occupied day would delete the destination row before the
  // moved row is confirmed, which is not one atomic server operation. Until it
  // is, only an empty day accepts a move; Copy (with the coach's confirmation)
  // is the safe way to replace a planned day, because it updates one row only.
  if (existing && (mode === 'move' || !replaceExisting)) {
    return { client, status: 'destination-occupied' };
  }

  const targetWorkout: Workout = mode === 'copy'
    ? { ...cloneWorkout(source, targetDate), ...(existing ? { id: existing.id } : {}) }
    : { ...source, date: targetDate };
  const remaining = (client.workouts ?? []).filter((w) =>
    w.id !== existing?.id && !(mode === 'move' && w.id === source.id)
  );
  return {
    client: { ...client, workouts: sortByDate([...remaining, targetWorkout]) },
    status: 'done'
  };
}

/** Copy a session into the one-workout-per-day calendar slot without losing its instructions.
 * P0 fix: when replace is false (the default and the safe path), a destination day
 * that already has any workout — whether previously copied or manually created —
 * is skipped entirely. The coach can explicitly use "replace" when they want to
 * overwrite, and that is still blocked when the destination holds client results.
 */
/** Only unused planned days can be changed as a whole. Logged results, even
 * a weight-only entry, or completed/missed status must remain untouched. */
export function canAddWorkoutSession(workout: Workout): boolean {
  return workout.status === 'planned' && !workout.completedAt && !hasResults(workout) &&
    !hasEditedLoads(workout) && !workout.blocks.some(blockHasRecordedResults);
}

/** Put a fresh independent session into the existing daily row, without
 * touching the original workout's metadata, block IDs or results. */
export function addWorkoutSession(existing: Workout, copy: Workout, key: string): Workout {
  if (existing.date !== copy.date || !canAddWorkoutSession(existing)) throw Error('This day has recorded results. Choose an unused planned day.');
  const blocks = copy.blocks.map((block, i) => i === 0 && block.supersetWithPrevious
    ? { ...block, supersetWithPrevious: false } : block);
  const session = {
    key, id: copy.id, title: copy.title, focus: copy.focus, coachNotes: copy.coachNotes,
    durationMin: copy.durationMin, templateOrigin: copy.templateOrigin,
    blockIds: blocks.filter(block => !copy.copiedSessions?.some(nested => nested.blockIds.includes(block.id))).map(block => block.id)
  };
  return { ...existing, blocks: [...existing.blocks, ...blocks],
    copiedSessions: [...(existing.copiedSessions ?? []), session, ...(copy.copiedSessions ?? [])] };
}

export function templateOriginLabel(origin: NonNullable<Workout['templateOrigin']>): string {
  return `From ${origin.programName} · Wk ${origin.week}, Day ${origin.day}`;
}

export function appendWorkoutSessions(
  client: ClientProfile,
  pairs: { from: Workout; toDate: string; key: string }[],
  replace = false,
  addOccupied = false,
): CopyResult {
  let next = client;
  let copied = 0;
  let skipped = 0;
  for (const { from, toDate, key } of pairs) {
    const existing = workoutOn(next, toDate);
    if (existing?.copiedSessions?.some(session => session.key === key)) {
      skipped++;
      continue;
    }
    if (replace && existing && (hasResults(existing) || hasEditedLoads(existing))) {
      skipped++;
      continue;
    }
    // The original copy mode is always non-destructive. Adding a second
    // session requires a separate explicit action and an unused planned day.
    if (!replace && existing && (!addOccupied || !canAddWorkoutSession(existing))) {
      skipped++;
      continue;
    }
    const copy = cloneWorkout(from, toDate);
    if (existing && addOccupied && !replace) {
      next = upsertWorkout(next, addWorkoutSession(existing, copy, key));
      copied++;
      continue;
    }
    const blocks = copy.blocks.map((block, i) => i === 0 && block.supersetWithPrevious
      ? { ...block, supersetWithPrevious: false } : block);
    const session = { key, id: copy.id, title: copy.title, focus: copy.focus,
      coachNotes: copy.coachNotes, durationMin: copy.durationMin,
      ...(copy.templateOrigin ? { templateOrigin: copy.templateOrigin } : {}),
      blockIds: blocks.filter(block => !copy.copiedSessions?.some(nested => nested.blockIds.includes(block.id))).map(block => block.id) };
    const workout = existing && replace
      ? { ...copy, id: existing.id, blocks, copiedSessions: [session, ...(copy.copiedSessions ?? [])] }
      : { ...copy, blocks, copiedSessions: [session, ...(copy.copiedSessions ?? [])] };
    next = upsertWorkout(next, workout);
    copied++;
  }
  return { client: next, copied, skipped };
}

export function copyWeek(client: ClientProfile, fromWeekStart: string, toWeekStart: string, replace = false, addOccupied = false): CopyResult {
  const pairs = weekDates(fromWeekStart).flatMap((date, offset) => {
    const from = workoutOn(client, date);
    return from ? [{ from, toDate: addDays(toWeekStart, offset), key: `week:${from.id}:${toWeekStart}:${replace ? 'replace' : 'append'}` }] : [];
  });
  return appendWorkoutSessions(client, pairs, replace, addOccupied);
}

/* ===========================================================================
 * History & progression
 * ======================================================================== */

export interface Performance {
  date: string;
  sets: { kg: number; reps: number }[];
  rpe?: number;
  pain?: boolean;
  /** prescription at the time */
  reps: string;
  plannedSets: number;
}

/** Most recent logged performance of an exercise before `beforeDate`. */
export function lastPerformance(
  client: ClientProfile,
  exerciseId: string,
  beforeDate: string
): Performance | null {
  const list = (client.workouts ?? []).filter((w) => w.date < beforeDate).sort((a, b) => b.date.localeCompare(a.date));
  for (const w of list) {
    for (const b of w.blocks) {
      if (b.exerciseId !== exerciseId) continue;
      const done = b.loggedSets.filter((s) => s.completed && s.reps != null);
      if (!done.length) continue;
      return {
        date: w.date,
        sets: done.map((s) => ({ kg: s.kg ?? 0, reps: s.reps ?? 0 })),
        rpe: b.rpe,
        pain: b.pain,
        reps: b.reps,
        plannedSets: b.sets
      };
    }
  }
  return null;
}

export function formatPerformance(p: Performance): string {
  const sameKg = p.sets.every((s) => s.kg === p.sets[0].kg);
  if (sameKg) {
    const kg = p.sets[0].kg;
    return `${kg > 0 ? formatWeight(kg) : 'Bodyweight'} × ${p.sets.map((s) => s.reps).join(', ')}`;
  }
  return p.sets.map((s) => `${s.kg > 0 ? roundLb(s.kg) : 'BW'}×${s.reps}`).join(', ');
}

export interface LoadSuggestion {
  action: 'increase' | 'hold' | 'reduce';
  kg: number;
  /** short reason shown to the client and coach */
  reason: string;
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

/**
 * Double progression (computed in lb, saved in kg):
 * - every planned set done at the TOP of the rep range, effort RPE ≤ 8, no pain
 *   → add load in lb: ~5% for lower body (min 5 lb), ~2.5% for upper body / small loads (min 2.5 lb),
 *   round suggested load to nearest 2.5 lb, then save as kg.
 * - pain last time → hold the load and tell the coach
 * - 2+ sets below the BOTTOM of the range → hold; if that happened at RPE ≥ 9.5,
 *   drop ~5% (rounded to nearest 2.5 lb, saved as kg)
 * - otherwise → same load, add reps first
 * Returns null when there is nothing to suggest (bodyweight, time or no history).
 */
export function suggestLoad(
  block: Pick<WorkoutBlock, 'reps' | 'sets'>,
  last: Performance | null,
  bodyPart?: Exercise['bodyPart']
): LoadSuggestion | null {
  if (!last) return null;
  const target = parseReps(block.reps);
  if (target.kind !== 'reps' || target.max === 0) return null;
  const top = Math.max(...last.sets.map((s) => s.kg));
  if (!(top > 0)) return null;

  if (last.pain) {
    return { action: 'hold', kg: top, reason: 'Pain reported last time — same load, tell your coach how it feels.' };
  }

  const atTop = last.sets.filter((s) => s.kg >= top);
  const allSetsDone = atTop.length >= block.sets;
  const allAtTopOfRange = atTop.every((s) => s.reps >= target.max);
  const effortOk = last.rpe == null || last.rpe <= 8;

  const topLb = kgToLb(top);
  const lower = bodyPart === 'Lower' || bodyPart === 'Hips' || bodyPart === 'Full Body';
  const stepLb = topLb < 45 || !lower ? 2.5 : 5;

  if (allSetsDone && allAtTopOfRange && effortOk) {
    const incLb = Math.max(stepLb, roundTo(topLb * (lower ? 0.05 : 0.025), stepLb));
    const nextLb = roundTo(topLb + incLb, 2.5);
    const kg = lbToKg(nextLb);
    return {
      action: 'increase',
      kg,
      reason: `Hit ${target.max} reps on every set${last.rpe ? ` at RPE ${last.rpe}` : ''} → +${incLb} ${WEIGHT_UNIT}`
    };
  }

  const missed = last.sets.filter((s) => s.reps < target.min).length;
  if (missed >= 2 && (last.rpe ?? 0) >= 9.5) {
    const nextLb = Math.max(2.5, roundTo(topLb * 0.95, 2.5));
    const kg = lbToKg(nextLb);
    return { action: 'reduce', kg, reason: `Missed reps at max effort last time → ${formatWeight(kg)} to rebuild quality reps` };
  }
  if (missed >= 2) {
    return { action: 'hold', kg: top, reason: `Missed reps last time — stay at ${formatWeight(top)} and own the range.` };
  }
  if (allSetsDone && allAtTopOfRange && !effortOk) {
    return { action: 'hold', kg: top, reason: `Reps were there but effort was high (RPE ${last.rpe}) — same load.` };
  }
  return { action: 'hold', kg: top, reason: `Add reps before adding weight (aim for ${target.max}).` };
}

/** Epley estimate, used for strength charts. */
export function estimated1RM(kg: number, reps: number): number {
  if (kg <= 0 || reps <= 0) return 0;
  return reps === 1 ? kg : kg * (1 + reps / 30);
}

/* ===========================================================================
 * Adherence
 * ======================================================================== */

/** Completed vs scheduled workouts between two dates (inclusive), up to today. */
export function adherence(
  client: ClientProfile,
  from: string,
  to: string,
  today: string = todayISO()
): { completed: number; scheduled: number } {
  const list = (client.workouts ?? []).filter((w) => w.date >= from && w.date <= to);
  const completed = list.filter((w) => w.status === 'completed').length;
  return { completed, scheduled: list.length };
}

/* ===========================================================================
 * Migration from the old Mon–Sun template (sample data / older saves)
 * ======================================================================== */

const DAY_INDEX: Record<DayWorkout['dayKey'], number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function legacyBlock(b: WorkoutExerciseBlock): WorkoutBlock {
  return {
    id: b.id,
    exerciseId: b.exerciseId,
    name: b.name,
    sets: b.sets,
    reps: String(b.targetReps),
    loadKg: b.loadKg,
    restSec: b.restSec,
    notes: b.cue,
    loggedSets: b.loggedSets.map((s) => ({
      setNumber: s.setNumber,
      kg: s.kg,
      reps: s.completed ? s.reps : null,
      completed: s.completed
    }))
  };
}

/**
 * Converts the old template into dated workouts for the coming week, plus
 * the previous week's sessions rebuilt from the "last time" numbers so the
 * history-based "Last time" and load suggestions have something to show.
 */
export function migrateClient(client: ClientProfile, today: string = todayISO()): ClientProfile {
  if (client.workouts) return client;
  const template = client.weeklyWorkouts ?? [];
  // Plan from this week early in the week, otherwise from next week, so the
  // week before is the (completed) history rather than a row of missed days.
  const dow = (parseISODate(today).getDay() + 6) % 7;
  const thisWeek = dow <= 2 ? startOfWeek(today) : addDays(startOfWeek(today), 7);
  const workouts: Workout[] = [];

  for (const day of template) {
    if (day.isRestDay || !day.blocks.length) continue;
    const date = addDays(thisWeek, DAY_INDEX[day.dayKey]);
    const prevDate = addDays(date, -7);

    workouts.push({
      id: `wo-${client.id}-${prevDate}`,
      date: prevDate,
      title: day.title,
      focus: day.focus,
      durationMin: day.durationMin,
      status: 'completed',
      completedAt: `${prevDate}T18:00:00.000Z`,
      blocks: day.blocks.map((b) => ({
        ...legacyBlock(b),
        id: `${b.id}-prev`,
        loadKg: b.lastTimeLoadKg,
        loggedSets: b.lastTimeRepsPerSet.map((reps, i) => ({
          setNumber: i + 1,
          kg: b.lastTimeLoadKg,
          reps,
          completed: true
        }))
      }))
    });

    workouts.push({
      id: `wo-${client.id}-${date}`,
      date,
      title: day.title,
      focus: day.focus,
      durationMin: day.durationMin,
      status: 'planned',
      blocks: day.blocks.map(legacyBlock)
    });
  }

  const { weeklyWorkouts: _drop, ...rest } = client;
  return { ...rest, workouts: sortByDate(workouts) };
}
