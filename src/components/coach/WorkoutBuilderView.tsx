import type { CustomExerciseClassification } from '../../lib/workouts';

import { scrollToWorkspaceControl } from '../../lib/useNavigationEntrance';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  GripVertical,
  Link2,
  Plus,
  Play,
  Search,
  Trash2,
  X,
  AlertTriangle
} from 'lucide-react';
import { BODY_PARTS, ClientProfile, EQUIPMENT, Exercise, PATTERNS, Workout, WorkoutBlock } from '../../types';
import type { SyncState } from '../../cloud/useClientsStore';
import { searchExercises, useExerciseLibrary } from '../../state/ExerciseLibrary';
import { MUSCLE_GROUPS, equipmentTypeOf, groupOf } from '../../lib/exerciseSearch';
import { WEIGHT_UNIT, roundLb } from '../../lib/units';
import { ExerciseThumb, ExerciseVideoPlayer } from '../ExerciseMedia';
import { ActionDropdown } from './ActionDropdown';
import { WeeklyWorkoutBoard } from './WeeklyWorkoutBoard';
import { WeightInput } from '../WeightInput';
import { ClientTodayView } from '../client/ClientTodayView';
import { WorkoutCoachAttribution } from '../WorkoutCoachAttribution';
import { safeCoachDisplayName } from '../../cloud/workoutCoachLabels';
import {
  addDays,
  applyBlockPatch,
  applyCustomEditor,
  blankWorkout,
  blockHasRecordedResults,
  blockIsReplaceable,
  copyWeek,
  copyWorkouts,
  dayShort,
  defaultBlockFor,
  effectiveStatus,
  formatDate,
  formatPerformance,
  formatWeekRange,
  hasDuplicateBlockName,
  hasEditedLoads,
  hasResults,
  lastPerformance,
  parseReps,
  workoutExerciseGroups,
  parseISODate,
  removeWorkout,
  resizeSets,
  startOfWeek,
  todayISO,
  transferWorkout,
  type WorkoutTransferMode,
  type WorkoutTransferStatus,
  upsertWorkout,
  weekDates,
  workoutOn
} from '../../lib/workouts';
import {
  copyWorkoutSelection,
  moveWorkoutSelection,
  type WorkoutSelectionOutcome,
  type WorkoutSelectionPair
} from '../../lib/workoutSelection';

interface WorkoutBuilderViewProps {
  clients: ClientProfile[];
  client: ClientProfile;
  onSelectClientId: (id: string) => void;
  onUpdateClient: (updated: ClientProfile) => void;
  syncState?: SyncState;
  /** An explicit user retry (Save now / Retry save) also re-attempts records held for review. */
  onFlush?: (options?: { includeHeld?: boolean }) => Promise<boolean>;
  /** Clients the batch Copy dialog may target; defaults to `clients`. */
  copyTargets?: ClientProfile[];
  /** Loads a target client's complete calendar before previewing a cross-client copy. */
  onLoadCopyTarget?: (clientId: string) => Promise<boolean>;
  /** Copies a selection into another client's calendar, loading that client first. */
  onCopyWorkoutSelection?: (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<WorkoutSelectionOutcome>;
  /** Moves a selection into another client's calendar, loading that client first. */
  onMoveWorkoutSelection?: (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<WorkoutSelectionOutcome>;
}

const card = 'bg-white rounded-2xl shadow-[0_2px_14px_rgba(0,0,0,0.04)] border border-gray-100';
const numInput =
  'w-full bg-white border border-gray-200 rounded-lg px-2.5 py-2 text-base sm:text-sm text-[#111827] tabular-nums focus:outline-none focus:border-[#111827]';
const LIST_LIMIT = 40;

const STATUS_STYLE: Record<Workout['status'], { dot: string; label: string; pill: string }> = {
  planned: { dot: 'bg-gray-300', label: 'Planned', pill: 'bg-gray-100 text-gray-700' },
  completed: { dot: 'bg-[#16A34A]', label: 'Completed', pill: 'bg-[#DCFCE7] text-[#166534]' },
  missed: { dot: 'bg-[#DC2626]', label: 'Missed', pill: 'bg-[#FEE2E2] text-[#991B1B]' }
};

/** Keep draft values editable without persisting an invalid intermediate value. */
const SetsInput: React.FC<{ value: number; onCommit: (n: number) => void }> = ({ value, onCommit }) => {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const text = draft.trim();
    const next = /^\d+$/.test(text) ? Number(text) : NaN;
    if (Number.isInteger(next) && next >= 1 && next <= 20) {
      if (next !== value) onCommit(next);
      setDraft(String(next));
    } else setDraft(String(value));
  };
  return <input aria-label="Sets" type="text" inputMode="numeric" value={draft} className={numInput}
    onChange={(event) => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />;
};
const RepsInput: React.FC<{ value: string; onCommit: (text: string) => void }> = ({ value, onCommit }) => {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  // Time prescriptions ("30s", "45 sec") drive duration inputs for the client,
  // so the placeholder teaches the format instead of showing a rep range.
  const timed = parseReps(draft).kind === 'time' || parseReps(value).kind === 'time';
  return <input aria-label="Reps" value={draft} placeholder={timed ? 'Time per set, e.g. 30s' : '8-10'} className={numInput}
    onChange={(event) => setDraft(event.target.value)}
    onBlur={() => { if (draft !== value) onCommit(draft); }}
    onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />;
};
const classificationOptions = [PATTERNS as readonly string[], BODY_PARTS as readonly string[], EQUIPMENT as readonly string[]];
function Classification({ label, value, change }: { label: string; value: CustomExerciseClassification; change: (next: CustomExerciseClassification) => void }) {
  return <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 min-w-0">
    {(['pattern', 'bodyPart', 'equipment'] as const).map((key,i) => <label key={key} className="text-xs min-w-0">{['Pattern (required for new)','Body part','Equipment'][i]}
      <select aria-label={`${label} ${key}`} className="block w-full min-w-0 min-h-[44px] text-base rounded-lg border bg-white" value={value[key] ?? ''}
        onChange={e => change({ ...value, [key]: e.target.value || undefined } as CustomExerciseClassification)}>
        <option value="">{['Choose or reuse','Full Body / reuse','Other / reuse'][i]}</option>
        {classificationOptions[i].map(option => <option key={option}>{option}</option>)}
      </select></label>)}
  </div>;
}
const CustomExerciseForm: React.FC<{
  block?: WorkoutBlock;
  /** Throws a message for a validation failure; returns false when the workout
   * changed underneath the form, so the coach can reopen it safely. */
  onSave: (draft: { name: string; notes: string; sets: number; reps: string }, fields: CustomExerciseClassification) => Promise<boolean>;
  onCancel: () => void;
}> = ({ block, onSave, onCancel }) => {
  const [fields, setFields] = useState<CustomExerciseClassification>({});
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState(block?.name ?? '');
  const [notes, setNotes] = useState(block?.notes ?? '');
  const [sets, setSets] = useState(String(block?.sets ?? 3));
  const [reps, setReps] = useState(block?.reps ?? '8-10');
  const [error, setError] = useState('');
  return (
    <form
      className="my-3 space-y-2 rounded-xl border border-gray-200 bg-gray-50 p-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        try {
          const count = Number(sets);
          const prescription = reps.trim();
          if (!Number.isInteger(count) || count < 1 || count > 20) {
            throw new Error('Enter 1–20 sets.');
          }
          if (!prescription || prescription.length > 80) {
            throw new Error('Enter a repetition or duration target, such as 8-10 or 30s.');
          }
          if (!await onSave({ name, notes, sets: count, reps: prescription }, fields)) {
            setError('The workout changed. Close this form and try again.');
            return;
          }
          setError('');
        } catch (issue) {
          setError(issue instanceof Error ? issue.message : 'Invalid exercise');
        } finally { setBusy(false); }
      }}
    >
      <fieldset disabled={busy} className="space-y-2 min-w-0">
      <p className="text-xs font-semibold text-gray-700">Names and classification are shared in Library. Instructions stay in this workout.</p>
      <Classification label="Daily" value={fields} change={setFields} />
      <label className="block text-xs font-medium text-gray-600">
        Exercise name
        <input aria-label="Custom exercise name" value={name} onChange={(e) => setName(e.target.value)}
          maxLength={120} required className={numInput} />
      </label>
      <label className="block text-xs font-medium text-gray-600">
        Instructions
        <textarea aria-label="Custom exercise instructions" value={notes} onChange={(e) => setNotes(e.target.value)}
          rows={2} className={numInput} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-xs font-medium text-gray-600">
          Sets
          <input aria-label="Custom exercise sets" value={sets} onChange={(e) => setSets(e.target.value)}
            inputMode="numeric" className={numInput} />
        </label>
        <label className="block text-xs font-medium text-gray-600">
          Reps or duration
          <input aria-label="Custom exercise reps or duration" value={reps} onChange={(e) => setReps(e.target.value)}
            placeholder="8-10 or 30s" className={numInput} />
        </label>
      </div>
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="min-h-[44px] rounded-lg bg-[#111827] px-3 text-sm font-semibold text-white">
          {block ? 'Save replacement' : 'Add custom exercise'}
        </button>
        <button type="button" onClick={onCancel} className="min-h-[44px] px-3 text-sm text-gray-600">Cancel</button>
      </div>
      </fieldset>
    </form>
  );
};

function savedWorkoutDate(clientId: string, fallback: string): string {
  try {
    const value = sessionStorage.getItem(`pf.workout.date.${clientId}`);
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
  } catch { return fallback; }
}

export const WorkoutBuilderView: React.FC<WorkoutBuilderViewProps> = ({
  clients,
  client,
  onSelectClientId,
  onUpdateClient,
  syncState,
  onFlush,
  copyTargets,
  onLoadCopyTarget,
  onCopyWorkoutSelection,
  onMoveWorkoutSelection
}) => {
  const today = todayISO();
  const { exercises, getExercise, ensureExercise } = useExerciseLibrary();
  const [selectedDate, setSelectedDate] = useState(() => savedWorkoutDate(client.id, today));
  const [weekStart, setWeekStart] = useState(() => startOfWeek(savedWorkoutDate(client.id, today)));
  /** The workout and movement the custom form belongs to; nothing is written
   * until the form is submitted and revalidated against the latest client. */
  const [customEditor, setCustomEditor] = useState<{ clientId: string; date: string; workoutId: string; blockId?: string } | null>(null);
  const [quickClass, setQuickClass] = useState<CustomExerciseClassification>({});
  const [quickBusy, setQuickBusy] = useState(false);
  const selectDate = (date: string) => {
    setSelectedDate(date);
    // A form opened on another day must never be applied to this one.
    setCustomEditor(null);
    try { sessionStorage.setItem(`pf.workout.date.${client.id}`, date); } catch { /* storage unavailable */ }
  };
  const [resultWorkoutId, setResultWorkoutId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [videoPreviewId, setVideoPreviewId] = useState<string | null>(null);
  const [bodyPart, setBodyPart] = useState('All');
  const [isDragOver, setIsDragOver] = useState(false);
  const [toast, setToast] = useState<{ text: string; warn?: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const [copyTo, setCopyTo] = useState<string | null>(null);
  /** The exact session the coach confirmed deleting. A changed client, date or
   * session makes the old confirmation stale, so it can never delete another day. */
  const [deleteTarget, setDeleteTarget] = useState<{ clientId: string; date: string; workoutId: string } | null>(null);
  /** A changed client starts on that client's own day with no stale copy or delete prompt. */
  useEffect(() => {
    const date = savedWorkoutDate(client.id, todayISO());
    setSelectedDate(date);
    setWeekStart(startOfWeek(date));
    setCustomEditor(null);
    setCopyTo(null);
    setDeleteTarget(null);
    setResultWorkoutId(null);
  }, [client.id]);
  const libraryRef = useRef<HTMLDivElement>(null);
  const latestClientRef = useRef(client);
  latestClientRef.current = client;

  const days = weekDates(weekStart);
  const workout = workoutOn(client, selectedDate);
  /** The chosen copy destination decides whether an explicit replace is offered. */
  const copyDestination = copyTo ? workoutOn(client, copyTo) : undefined;
  const copyDestinationReplaceable = Boolean(
    copyDestination && !hasResults(copyDestination) && !hasEditedLoads(copyDestination)
  );
  /** Only the exact client, day and session the coach asked to delete can be deleted. */
  const deletePending = Boolean(
    deleteTarget && workout && deleteTarget.clientId === client.id &&
    deleteTarget.date === selectedDate && deleteTarget.workoutId === workout.id
  );

  const results = useMemo(
    () => searchExercises(exercises, search, { group: bodyPart }),
    [exercises, search, bodyPart]
  );
  const customName = search.replace(/\s+/g, ' ').trim();
  const customAvailable = customName.length >= 2 && customName.length <= 120 &&
    !exercises.some((e) => e.name.trim().toLowerCase() === customName.toLowerCase());
  const previewExercise = videoPreviewId ? getExercise(videoPreviewId) : undefined;
  /** Destination choices for batch copy: only clients the coach may open here. */
  const selectionCopyTargets = useMemo(() => {
    const list = copyTargets && copyTargets.length > 0 ? copyTargets : clients;
    return list.some((c) => c.id === client.id) ? list : [client, ...list];
  }, [copyTargets, clients, client]);

  const flash = (text: string, warn = false) => {
    setToast({ text, warn });
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, 3500);
  };

  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  const goWeek = (delta: number) => {
    const ws = addDays(weekStart, delta * 7);
    setWeekStart(ws);
    const dow = (parseISODate(selectedDate).getDay() + 6) % 7;
    selectDate(addDays(ws, dow));
    setDeleteTarget(null);
    setCopyTo(null);
  };

  const goToday = () => {
    setWeekStart(startOfWeek(today));
    selectDate(today);
  };

  /* ---------------- workout edits (saved immediately) ---------------- */

  const commitClient = (next: ClientProfile) => {
    latestClientRef.current = next;
    onUpdateClient(next);
  };

  const saveWorkout = (w: Workout) => commitClient(upsertWorkout(latestClientRef.current, w));

  const patchWorkout = (patch: Partial<Workout>) => {
    const currentWorkout = workoutOn(latestClientRef.current, selectedDate);
    if (currentWorkout) saveWorkout({ ...currentWorkout, ...patch });
  };

  const patchBlock = (blockId: string, patch: Partial<WorkoutBlock>) => {
    const currentWorkout = workoutOn(latestClientRef.current, selectedDate);
    if (!currentWorkout) return;
    // applyBlockPatch keeps every completed or partially logged set (and its own
    // recorded load) intact when the prescribed sets or load change.
    saveWorkout(applyBlockPatch(currentWorkout, blockId, patch));
  };

  const addExercise = (exercise: Exercise) => {
    const latestClient = latestClientRef.current;
    const base = workoutOn(latestClient, selectedDate) ?? blankWorkout(selectedDate);
    const block = defaultBlockFor(exercise);
    const prev = lastPerformance(latestClient, exercise.id, selectedDate);
    if (prev) {
      block.reps = prev.reps;
      block.sets = prev.plannedSets;
      block.loadKg = Math.max(...prev.sets.map((s) => s.kg));
      block.loggedSets = resizeSets([], block.sets, block.loadKg || null);
    }
    saveWorkout({ ...base, blocks: [...base.blocks, block] });
    flash(`Added ${exercise.name} to ${formatDate(selectedDate, { weekday: true })}`);
  };

  const addCustomExercise = async (name: string, fields: CustomExerciseClassification) => {
    if (quickBusy || !customAvailable) return;
    setQuickBusy(true);
    try {
      const exercise = await ensureExercise(name, fields);
      const block = defaultBlockFor(exercise);
      const latestClient = latestClientRef.current;
      const base = workoutOn(latestClient, selectedDate) ?? blankWorkout(selectedDate);
      saveWorkout({ ...base, blocks: [...base.blocks, block] });
      setSearch('');
      setQuickClass({});
      flash(`Added ${block.name} to this workout and Library`);
    } catch (error) {
      flash(error instanceof Error ? error.message : 'Invalid exercise name', true);
    } finally { setQuickBusy(false); }
  };

  /** Applies the custom form to the latest client, never to the snapshot the
   * form was opened with: applyCustomEditor re-checks the workout, movement
   * and recorded results against the latest state, so a changed client, date,
   * removed workout or newly recorded result stops the write instead of
   * overwriting what arrived in between. */
  const saveCustomEditor = async (draft: { name: string; notes: string; sets: number; reps: string }, fields: CustomExerciseClassification): Promise<boolean> => {
    if (!customEditor || customEditor.clientId !== client.id || customEditor.date !== selectedDate) return false;
    const current = latestClientRef.current?.workouts?.find(w => w.id === customEditor.workoutId && w.date === customEditor.date);
    const currentBlock = current?.blocks.find(b => b.id === customEditor.blockId);
    if (!current || (customEditor.blockId && !currentBlock)) { setCustomEditor(null); return false; }
    if (currentBlock && blockHasRecordedResults(currentBlock) && !blockIsReplaceable(current, currentBlock)) {
      throw new Error('This exercise already has recorded results, so it cannot be replaced.');
    }
    if (hasDuplicateBlockName(current.blocks, draft.name, customEditor.blockId)) {
      throw new Error(`“${draft.name.trim().replace(/\s+/g, ' ')}” is already in this workout. Edit that exercise instead.`);
    }
    const resolved = await ensureExercise(draft.name, fields);
    const result = applyCustomEditor(latestClientRef.current?.workouts, customEditor, draft, resolved);
    if (!result.ok) {
      if (result.reason === 'duplicate-name') {
        throw new Error(`“${draft.name.trim().replace(/\s+/g, ' ')}” is already in this workout. Edit that exercise instead.`);
      }
      if (result.reason === 'block-has-results') {
        throw new Error('This exercise already has recorded results, so it cannot be replaced.');
      }
      return false;
    }
    saveWorkout(result.workout);
    const freshName = draft.name.trim().replace(/\s+/g, ' ');
    flash(customEditor.blockId
      ? `Replaced in this workout (${formatDate(selectedDate, { weekday: true })})`
      : `Added ${freshName} to this workout and Library`);
    setCustomEditor(null);
    return true;
  };

  const moveBlock = (index: number, dir: -1 | 1) => {
    const currentWorkout = workoutOn(latestClientRef.current, selectedDate);
    if (!currentWorkout) return;
    const to = index + dir;
    if (to < 0 || to >= currentWorkout.blocks.length) return;
    const blocks = [...currentWorkout.blocks];
    [blocks[index], blocks[to]] = [blocks[to], blocks[index]];
    if (blocks[0].supersetWithPrevious) blocks[0] = { ...blocks[0], supersetWithPrevious: false };
    saveWorkout({ ...currentWorkout, blocks });
  };

  const removeBlock = (blockId: string) => {
    const currentWorkout = workoutOn(latestClientRef.current, selectedDate);
    if (!currentWorkout) return;
    const target = currentWorkout.blocks.find((b) => b.id === blockId);
    if (!target) return;
    // Removing a movement that already carries a logged or partially logged set,
    // a timed result, an entered load, RPE, pain or a client note would erase
    // the client's record, so the movement is kept instead.
    if (blockHasRecordedResults(target)) {
      flash(`${target.name} already has recorded results — it was not removed.`, true);
      return;
    }
    const blocks = currentWorkout.blocks.filter((b) => b.id !== blockId);
    if (blocks[0]?.supersetWithPrevious) blocks[0] = { ...blocks[0], supersetWithPrevious: false };
    saveWorkout({ ...currentWorkout, blocks });
  };

  const handleCopyWeek = (replace = false) => {
    if (replace && !window.confirm('Replace next week’s planned workouts? Days with results will be kept.')) return;
    const target = addDays(weekStart, 7);
    const r = copyWeek(latestClientRef.current, weekStart, target, replace);
    if (r.copied === 0 && r.skipped === 0) {
      flash('Nothing to copy — this week has no workouts.', true);
      return;
    }
    commitClient(r.client);
    flash(
      `Copied ${r.copied} workout${r.copied === 1 ? '' : 's'} to ${formatWeekRange(target)}` +
        (r.skipped ? ` · ${r.skipped} skipped (already copied or protected)` : ''),
      r.skipped > 0
    );
  };

  /** Default copy never touches an occupied day. Only the coach's explicit
   * "Replace plan" action replaces an unlogged planned day, and results always
   * stay protected. */
  const handleCopyDay = (replace = false) => {
    const latest = latestClientRef.current;
    const currentWorkout = workoutOn(latest, selectedDate);
    if (!currentWorkout || !copyTo) return;
    const label = formatDate(copyTo, { weekday: true });
    if (copyTo === selectedDate) {
      flash('Choose another date.', true);
      return;
    }
    const existing = workoutOn(latest, copyTo);
    const r = copyWorkouts(latest, [{ from: currentWorkout, toDate: copyTo }], replace);
    if (r.copied === 0) {
      if (existing && (hasResults(existing) || hasEditedLoads(existing))) {
        flash(`${label} already has client results — nothing was overwritten.`, true);
      } else if (existing) {
        flash(`${label} already has a workout — nothing was overwritten.`, true);
      } else {
        flash('Nothing was copied.', true);
      }
      return;
    }
    commitClient(r.client);
    flash(replace ? `Replaced ${label} with a copy` : `Copied to ${label}`);
    setCopyTo(null);
  };

  const handleWeeklyTransfer = (
    fromDate: string, toDate: string, mode: WorkoutTransferMode, replaceExisting = false
  ): WorkoutTransferStatus => {
    if (syncState === 'error' || syncState === 'offline') {
      flash('Saving is unavailable. Reload or reconnect before moving workouts.', true);
      return 'blocked-sync';
    }
    const result = transferWorkout(latestClientRef.current, fromDate, toDate, mode, replaceExisting);
    const label = formatDate(toDate, { weekday: true });
    if (result.status === 'done') {
      commitClient(result.client);
      flash(`${mode === 'copy' ? 'Copied' : 'Moved'} workout to ${label} · changes saving`);
    } else if (result.status === 'destination-occupied' && mode === 'move') {
      // Moving onto an occupied day would delete that day before the moved
      // workout is confirmed. Until the transfer is one atomic operation it is
      // refused before any local change; Copy can replace a planned day instead.
      flash(`${label} already has a workout. Move to an empty day, or use Copy to replace it.`, true);
    } else if (result.status !== 'destination-occupied') {
      const explanations: Record<Exclude<WorkoutTransferStatus, 'done' | 'destination-occupied'>, string> = {
        'same-day': 'Choose another date.',
        'missing-source': 'The source workout is no longer available.',
        'source-protected': 'Completed or logged workouts cannot be moved. Use Copy to reuse the plan.',
        'destination-protected': 'This day has client results or edited loads and cannot be overwritten.',
        'blocked-sync': 'Saving is unavailable. Try again after reconnecting.'
      };
      flash(explanations[result.status], true);
    }
    return result.status;
  };

  /** Batch copy/move of the days selected on the board: same client locally,
   * another client through the parent handler (which loads that client and flushes). */
  const handleBoardCopySelection = async (
    pairs: WorkoutSelectionPair[],
    targetClientId: string
  ): Promise<WorkoutSelectionOutcome> => {
    const latest = latestClientRef.current;
    if (targetClientId === latest.id) {
      const result = copyWorkoutSelection(latest, latest, pairs);
      if (result.changed > 0) commitClient(result.client);
      return result;
    }
    if (!onCopyWorkoutSelection) return { changed: 0, skipped: pairs.length, blockers: [] };
    const result = await onCopyWorkoutSelection(latest.id, targetClientId, pairs);
    if (result.changed > 0 && onFlush) {
      const saved = await onFlush();
      if (!saved) throw new Error('Workouts could not be saved to the server yet. Retry save before leaving.');
    }
    return result;
  };

  /** All-or-nothing move: same client locally, another client through the parent
   * handler. A blocked pair leaves both clients untouched. */
  const handleBoardMoveSelection = async (
    pairs: WorkoutSelectionPair[],
    targetClientId: string
  ): Promise<WorkoutSelectionOutcome> => {
    const latest = latestClientRef.current;
    if (targetClientId === latest.id) {
      const result = moveWorkoutSelection(latest, pairs);
      if (result.changed > 0) commitClient(result.client);
      return result;
    }
    if (!onMoveWorkoutSelection) return { changed: 0, skipped: pairs.length, blockers: [] };
    const result = await onMoveWorkoutSelection(latest.id, targetClientId, pairs);
    if (result.changed > 0 && onFlush) {
      const saved = await onFlush();
      if (!saved) throw new Error('Workouts could not be saved to the server yet. Retry save before leaving.');
    }
    return result;
  };

  const groups = workout ? workoutExerciseGroups(workout.blocks) : [];
  const status = workout ? effectiveStatus(workout, today) : null;

  if (workout && resultWorkoutId === workout.id) {
    return <div className="max-w-3xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <button type="button" onClick={() => setResultWorkoutId(null)} className="min-h-[44px] px-3 rounded-xl border border-gray-200 bg-white text-sm font-semibold">Back to program</button>
        <span className="text-sm font-bold text-[#111827]">Workout results · {client.name}</span>
        {onFlush && syncState && <div role="status" aria-live="polite" className="flex items-center gap-2 text-xs">
          <span>{syncState === 'saved' ? 'All changes saved' : syncState === 'saving' ? 'Saving…' : syncState === 'offline' ? 'Offline — not saved yet' : 'Save failed — retry'}</span>
          <button type="button" disabled={syncState === 'saving'} onClick={() => void onFlush({ includeHeld: true })} className="underline font-semibold disabled:opacity-40">Save now</button>
        </div>}
      </div>
      <ClientTodayView key={`${client.id}:${workout.id}`} client={client} onUpdateClient={commitClient} fixedDate={selectedDate} wide />
    </div>;
  }

  return (
    <div className="pf-compact-workout max-w-7xl mx-auto min-w-0">
      {/* Compact header and week navigation */}
      <div className="pf-workout-toolbar">
        <div className="min-w-0">
          <h1 className="pf-workout-title text-xl sm:text-2xl font-bold tracking-tight text-[#111827] leading-tight">
            Workout Builder
          </h1>
          {clients.length > 1 && (
            <div className="flex flex-wrap items-center gap-2 mt-1.5 text-sm sm:text-base text-gray-500">
            <div className="relative inline-flex items-center">
              <select
                value={client.id}
                onChange={(e) => onSelectClientId(e.target.value)}
                aria-label="Client"
                className="appearance-none bg-transparent pr-5 font-medium text-[#111827] focus:outline-none cursor-pointer"
              >
                {clients.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-4 h-4 text-gray-400 absolute right-0 pointer-events-none" />
            </div>
            <span>·</span>
            <span>
              Phase {client.phaseNumber} ({client.phaseName})
            </span>
            </div>
          )}
        </div>

      <div className="pf-workout-week">
        <div className="flex items-center gap-1">
          <button onClick={() => goWeek(-1)} aria-label="Previous week" className="p-2 rounded-lg hover:bg-gray-100 cursor-pointer">
            <ChevronLeft className="w-5 h-5" />
          </button>
          <span className="text-sm sm:text-base font-semibold text-[#111827] tabular-nums min-w-[120px] text-center">
            {formatWeekRange(weekStart)}
          </span>
          <button onClick={() => goWeek(1)} aria-label="Next week" className="p-2 rounded-lg hover:bg-gray-100 cursor-pointer">
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
        <div className="pf-workout-save flex flex-wrap items-center gap-2">
          {onFlush && syncState ? (
            <div className="flex items-center gap-2" role="status" aria-live="polite">
              <span className={`text-xs ${syncState === 'error' ? 'text-red-600' : 'text-gray-500'}`}>
                {syncState === 'saved' ? 'All changes saved' :
                 syncState === 'saving' ? 'Saving…' :
                 syncState === 'offline' ? 'Offline — not saved yet' : 'Save failed — retry'}
              </span>
              <button type="button" disabled={syncState === 'saving'}
                onClick={() => void onFlush({ includeHeld: true })}
                className="text-xs font-semibold text-[#111827] underline disabled:opacity-40">
                {syncState === 'error' || syncState === 'offline' ? 'Retry save' : 'Save now'}
              </button>
            </div>
          ) : <span className="hidden sm:inline text-xs text-gray-400">Changes save automatically</span>}
          {weekStart !== startOfWeek(today) && (
            <button onClick={goToday} className="text-xs font-semibold text-[#111827] underline cursor-pointer">
              This week
            </button>
          )}
        </div>
      </div>
      <div className="pf-workout-actions">
          <ActionDropdown label="Workout actions" items={[
            { label: 'Copy week to next week', onSelect: () => handleCopyWeek() },
            { label: 'Replace next week with a copy', onSelect: () => handleCopyWeek(true) },
            ...(workout ? [
              { label: 'Copy workout to date', onSelect: () => setCopyTo(addDays(selectedDate, 7)) },
              {
                label: 'Delete workout',
                onSelect: () => setDeleteTarget({ clientId: client.id, date: selectedDate, workoutId: workout.id }),
                destructive: true
              }
            ] : [])
          ]} />
        </div>
      </div>

      <WeeklyWorkoutBoard
        client={client}
        days={days}
        selectedDate={selectedDate}
        today={today}
        copyTargets={selectionCopyTargets}
        onLoadCopyTarget={onLoadCopyTarget}
        onSelectDate={(d) => {
          selectDate(d);
          setDeleteTarget(null);
          setCopyTo(null);
        }}
        onTransfer={handleWeeklyTransfer}
        onCopySelection={handleBoardCopySelection}
        onMoveSelection={handleBoardMoveSelection}
      />

      {toast && (
        <div
          className={`mb-4 inline-flex items-center gap-2 text-xs font-medium px-3.5 py-2 rounded-xl ${
            toast.warn ? 'bg-[#FEF3C7] text-[#92400E]' : 'bg-[#111827] text-white'
          }`}
          role="status"
        >
          {toast.warn ? <AlertTriangle className="w-3.5 h-3.5" /> : <Check className="w-3.5 h-3.5 text-[#FFC809]" />}
          <span>{toast.text}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* ------------------------- Day editor ------------------------- */}
        <div
          className={`lg:col-span-7 lg:order-1 ${card} p-4 sm:p-6 ${isDragOver ? 'ring-2 ring-[#FFC809]' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragOver(false);
            const ex = getExercise(e.dataTransfer.getData('text/plain'));
            if (ex) addExercise(ex);
          }}
        >
          <div className="flex items-center justify-between gap-3 mb-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-gray-400">
              {formatDate(selectedDate, { weekday: true })}
              {selectedDate === today && <span className="ml-2 text-[#B45309]">Today</span>}
            </div>
            {workout && status && (
              <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ${STATUS_STYLE[status].pill}`}>
                {STATUS_STYLE[status].label}
                {status === 'missed' && workout.status === 'planned' ? ' (nothing logged)' : ''}
              </span>
            )}
          </div>

          {!workout ? (
            <div className="py-10 text-center">
              <p className="text-base font-semibold text-[#111827] mb-1">Rest day</p>
              <p className="text-sm text-gray-500 mb-5">Add exercises or create a workout.</p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  onClick={() => saveWorkout(blankWorkout(selectedDate))}
                  className="inline-flex items-center gap-2 bg-[#111827] text-white text-sm font-semibold px-4 py-2.5 rounded-xl cursor-pointer"
                >
                  <Plus className="w-4 h-4 text-[#FFC809]" /> Create workout
                </button>
                {workoutOn(client, addDays(selectedDate, -7)) && (
                  <button
                    onClick={() => {
                      const latest = latestClientRef.current;
                      const source = workoutOn(latest, addDays(selectedDate, -7));
                      if (!source) return;
                      const r = copyWorkouts(latest, [{ from: source, toDate: selectedDate }]);
                      if (r.copied === 0) {
                        flash('Nothing was copied — this day changed.', true);
                        return;
                      }
                      commitClient(r.client);
                      flash('Repeated last week’s workout');
                    }}
                    className="inline-flex items-center gap-2 bg-white border border-gray-200 text-sm font-medium px-4 py-2.5 rounded-xl cursor-pointer"
                  >
                    <Copy className="w-4 h-4 text-gray-500" /> Repeat last {dayShort(selectedDate)}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Title / focus / notes */}
              <input
                value={workout.title}
                onChange={(e) => patchWorkout({ title: e.target.value })}
                placeholder="Workout title"
                aria-label="Workout title"
                className="w-full text-xl sm:text-2xl font-bold text-[#111827] bg-transparent focus:outline-none border-b border-transparent focus:border-gray-200 pb-1 mb-1"
              />
              {workout.programSource && <p className="mb-2 text-xs text-gray-600 break-words">
                PF-{String(workout.programSource.programNumber).padStart(3,'0')} · Revision {workout.programSource.revision}
                {' · Created by '}{safeCoachDisplayName(workout.programSource.createdByName) || 'Name unavailable'}
                {' · Assigned by '}{safeCoachDisplayName(workout.programSource.assignedByName) || 'Name unavailable'}
              </p>}
              <WorkoutCoachAttribution clientId={client.id} workout={workout} coach />
              <details key={selectedDate} className="mb-4 rounded-xl border border-gray-100 bg-gray-50 px-3">
                <summary className="min-h-[44px] cursor-pointer py-3 text-xs font-semibold text-gray-600">
                  Workout details
                  {(workout.focus || workout.coachNotes) && <span className="ml-2 text-[#92400E]">· Added</span>}
                </summary>
                <div className="space-y-2 pb-3">
                  <input
                    value={workout.focus}
                    onChange={(e) => patchWorkout({ focus: e.target.value })}
                    placeholder="Focus"
                    aria-label="Workout focus"
                    className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-base sm:text-sm focus:outline-none focus:border-gray-400"
                  />
                  <textarea
                    value={workout.coachNotes ?? ''}
                    onChange={(e) => patchWorkout({ coachNotes: e.target.value })}
                    placeholder="Client notes"
                    aria-label="Client notes"
                    rows={2}
                    className="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-base sm:text-sm focus:outline-none focus:border-gray-400"
                  />
                </div>
              </details>

              {workout.blocks.length > 0 && <button type="button" onClick={() => setResultWorkoutId(workout.id)} className="mb-3 min-h-[44px] w-full sm:w-auto px-4 rounded-xl bg-[#111827] text-white text-sm font-semibold">Log workout results</button>}

              {/* Client's session feedback */}
              {(workout.sessionRpe || workout.clientFeedback) && (
                <div className="mb-4 p-3 rounded-xl bg-[#FFFDF5] border border-[#FEF3C7] text-sm">
                  <div className="font-semibold text-[#111827] mb-0.5">
                    Client feedback{workout.sessionRpe ? ` · Session RPE ${workout.sessionRpe}/10` : ''}
                  </div>
                  {workout.clientFeedback && <p className="text-gray-700">{workout.clientFeedback}</p>}
                </div>
              )}

              {/* Warm-up is part of the workout prescription, saved with the plan. */}
              <label data-editor-warm-up className="mb-3 block min-w-0 rounded-xl border border-[#FEF3C7] bg-[#FFFDF5] p-3.5">
                <span className="block text-sm font-semibold text-[#111827] mb-2">Warm-up</span>
                <textarea
                  aria-label="Warm-up instructions"
                  value={workout.warmUp ?? ''}
                  onChange={(e) => patchWorkout({ warmUp: e.target.value })}
                  placeholder="e.g. Bike 5 min; hip mobility 2 × 8 each side; core activation 2 × 30s"
                  rows={3}
                  className="block w-full min-w-0 min-h-[88px] resize-y rounded-lg border border-gray-200 bg-white px-3 py-2 text-base sm:text-sm text-[#111827] focus:outline-none focus:border-[#B45309]"
                />
              </label>

              {/* Blocks */}
              <div className="space-y-3">
                {workout.blocks.map((b, i) => {
                  const last = lastPerformance(client, b.exerciseId, selectedDate);
                  const done = b.loggedSets.filter((s) => s.completed);
                  const { label, groupLabel, groupSize, isPaired, startsSuperset, inSuperset } = groups[i];
                  return (
                    <div
                      key={b.id}
                      data-editor-exercise={label}
                      data-superset-linked={isPaired ? 'true' : undefined}
                      data-superset-member={inSuperset ? groupLabel : undefined}
                      className={`rounded-2xl border p-3.5 sm:p-4 ${b.pain ? 'border-[#FCA5A5] bg-[#FFF7F7]' : 'border-gray-200'} ${
                        inSuperset ? 'border-l-4 border-l-[#FFC809] bg-[#FFFDF5]/40' : ''
                      }`}
                    >
                      {startsSuperset && (
                        <div className="mb-3 rounded-lg bg-[#FFF4CF] px-3 py-2 text-xs font-semibold text-[#92400E]" role="note">
                          Superset {groupLabel} · {groupSize} exercises
                        </div>
                      )}
                      <div className="flex items-start justify-between gap-2 mb-3">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span className="min-w-7 h-7 px-1.5 rounded-lg bg-[#111827] text-[#FFC809] text-xs font-bold flex items-center justify-center shrink-0">
                            {label}
                          </span>
                          <div className="min-w-0">
                            <div className="text-sm sm:text-base font-semibold text-[#111827] leading-snug">{b.name}</div>
                            {(getExercise(b.exerciseId)?.isCustom || b.exerciseId.startsWith('manual:')) && <div className="text-[11px] text-gray-500 mt-0.5">Custom exercise</div>}
                            {parseReps(b.reps).kind === 'time' && (
                              <div className="mt-0.5 inline-flex items-center rounded-full bg-[#FFF4CF] px-2 py-0.5 text-[10px] font-bold text-[#92400E]" role="status">
                                Time-based — the client logs duration per set
                              </div>
                            )}
                            {last && (
                              <div className="text-[11px] text-gray-500 mt-0.5">
                                Last ({formatDate(last.date)}): {formatPerformance(last)}
                                {last.rpe ? ` · RPE ${last.rpe}` : ''}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center shrink-0 -mr-1">
                          {i > 0 && (
                            <button
                              onClick={() => patchBlock(b.id, { supersetWithPrevious: !b.supersetWithPrevious })}
                              title={isPaired ? 'Unpair from previous exercise' : 'Pair with previous exercise (superset)'}
                              aria-label="Superset with previous"
                              className={`inline-flex items-center gap-1 px-2 py-1.5 rounded-lg cursor-pointer ${isPaired ? 'text-[#92400E] bg-[#FEF3C7]' : 'text-gray-600 hover:bg-[#FEF3C7] hover:text-[#92400E]'}`}
                            >
                              <Link2 className="w-4 h-4" />
                              <span className="text-[11px] font-semibold">{isPaired ? 'Unpair' : 'Pair'}</span>
                            </button>
                          )}
                          {getExercise(b.exerciseId)?.video && (
                            <button type="button" onClick={() => setVideoPreviewId(b.exerciseId)}
                              aria-label={`Preview ${b.name} video`}
                              className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg text-xs font-medium text-gray-600 hover:bg-gray-100 cursor-pointer">
                              <Play className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Video</span>
                            </button>
                          )}
                          <button onClick={() => moveBlock(i, -1)} disabled={i === 0} aria-label="Move up" className="p-1.5 rounded-lg text-gray-400 hover:text-[#111827] disabled:opacity-30 cursor-pointer">
                            <ArrowUp className="w-4 h-4" />
                          </button>
                          <button onClick={() => moveBlock(i, 1)} disabled={i === workout.blocks.length - 1} aria-label="Move down" className="p-1.5 rounded-lg text-gray-400 hover:text-[#111827] disabled:opacity-30 cursor-pointer">
                            <ArrowDown className="w-4 h-4" />
                          </button>
                          <button onClick={() => removeBlock(b.id)} aria-label="Remove exercise"
                            title={blockHasRecordedResults(b) ? 'Recorded results protect this exercise' : 'Remove exercise'}
                            className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 cursor-pointer">
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-4 gap-2 mb-2.5">
                        {(
                          [
                            ['Sets', 'sets'],
                            ['Reps', 'reps'],
                            [WEIGHT_UNIT, 'loadKg'],
                            ['Rest s', 'restSec']
                          ] as const
                        ).map(([label, key]) => (
                          <label key={key} className="block min-w-0">
                            <span className="block text-[11px] font-medium text-gray-500 mb-1">{label}</span>
                            {key === 'reps' ? (
                              <RepsInput value={b.reps} onCommit={(reps) => patchBlock(b.id, { reps })} />
                            ) : key === 'sets' ? (
                              <SetsInput value={b.sets} onCommit={(sets) => patchBlock(b.id, { sets })} />
                            ) : key === 'loadKg' ? (
                              <WeightInput
                                min={0}
                                step={0.5}
                                kg={b.loadKg}
                                onChangeKg={(kg) => patchBlock(b.id, { loadKg: kg ?? 0 })}
                                className={numInput}
                              />
                            ) : (
                              <input
                                type="number"
                                inputMode="decimal"
                                min={0}
                                step={1}
                                value={b[key]}
                                onChange={(e) => {
                                  const v = Math.max(0, Number(e.target.value) || 0);
                                  patchBlock(b.id, {
                                    [key]: v
                                  } as Partial<WorkoutBlock>);
                                }}
                                className={numInput}
                              />
                            )}
                          </label>
                        ))}
                      </div>
                      <input
                        value={b.notes}
                        onChange={(e) => patchBlock(b.id, { notes: e.target.value })}
                        placeholder="Exercise note"
                        className="w-full text-base sm:text-xs text-gray-700 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2 focus:outline-none focus:border-gray-300"
                      />

                      {blockIsReplaceable(workout, b) && (
                        <button
                          type="button"
                          aria-label={`Edit or replace ${b.name} in this workout`}
                          onClick={() => setCustomEditor({ clientId: client.id, date: selectedDate, workoutId: workout.id, blockId: b.id })}
                          className="mt-2 min-h-[44px] rounded-lg px-2 text-xs font-semibold text-gray-700 hover:bg-gray-100"
                        >
                          Edit / replace in this workout
                        </button>
                      )}
                      {customEditor && customEditor.clientId === client.id && customEditor.date === selectedDate &&
                        customEditor.workoutId === workout.id && customEditor.blockId === b.id && (
                        <CustomExerciseForm key={b.id} block={b} onSave={saveCustomEditor} onCancel={() => setCustomEditor(null)} />
                      )}

                      {/* Client results */}
                      {(done.length > 0 || b.pain || b.clientNote) && (
                        <div className="mt-2.5 text-xs text-[#111827] bg-[#F9FAFB] rounded-lg px-3 py-2">
                          <span className="font-semibold">Logged: </span>
                          {done.length
                            ? done.map((s) => {
                                const load = s.kg == null ? '' : s.kg === 0 ? 'BW' : `${roundLb(s.kg)} ${WEIGHT_UNIT}`;
                                const duration = s.durationLeftSec != null || s.durationRightSec != null
                                  ? `L ${s.durationLeftSec ?? '–'}s / R ${s.durationRightSec ?? '–'}s`
                                  : s.durationSec != null ? `${s.durationSec}s` : '';
                                const result = [s.reps != null ? `${s.reps} reps` : '', duration].filter(Boolean).join(' / ') || '–';
                                return `${load ? `${load} · ` : ''}${result}`;
                              }).join(', ')
                            : 'no sets'}
                          {b.rpe ? ` · RPE ${b.rpe}` : ''}
                          {b.pain && <span className="ml-1 font-semibold text-red-600">· Pain reported</span>}
                          {b.clientNote && <div className="text-gray-600 mt-0.5">“{b.clientNote}”</div>}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setCustomEditor({ clientId: client.id, date: selectedDate, workoutId: workout.id })}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#FFC809] px-3 text-sm font-semibold text-[#111827]"
                >
                  <Plus className="w-4 h-4" /> Custom Exercise
                </button>
                <span className="text-[11px] text-gray-500">Name, classification and instructions · saved to your Library</span>
              </div>
              {customEditor && customEditor.clientId === client.id && customEditor.date === selectedDate &&
                customEditor.workoutId === workout.id && !customEditor.blockId && (
                <CustomExerciseForm key={`${workout.id}:${selectedDate}`} onSave={saveCustomEditor} onCancel={() => setCustomEditor(null)} />
              )}

              <button
                onClick={() => scrollToWorkspaceControl(libraryRef.current)}
                className="lg:hidden mt-3 w-full inline-flex items-center justify-center gap-2 border-2 border-dashed border-gray-300 text-sm font-semibold text-[#111827] py-3 rounded-2xl cursor-pointer"
              >
                <Plus className="w-4 h-4" /> Add exercise
              </button>

              {/* Day actions */}
              <div className="mt-5 pt-4 border-t border-gray-100 flex flex-wrap items-center gap-2">
                <label className="inline-flex min-h-[44px] items-center gap-2 text-sm font-medium text-gray-600">
                  <span>Status</span>
                  <select aria-label="Workout status" value={workout.status}
                    onChange={(event) => {
                      const next = event.target.value as Workout['status'];
                      patchWorkout(next === 'completed'
                        ? { status: next, completedAt: new Date().toISOString() }
                        : { status: next, completedAt: undefined });
                    }}
                    className="min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-sm font-semibold text-[#111827]">
                    <option value="planned">Planned</option>
                    <option value="completed">Completed</option>
                    <option value="missed">Missed</option>
                  </select>
                </label>
                {copyTo !== null && (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <input type="date" value={copyTo} onChange={(e) => setCopyTo(e.target.value)}
                      aria-label="Copy to date" className="border border-gray-200 rounded-lg px-2 py-1.5 text-base sm:text-sm" />
                    <button onClick={() => handleCopyDay(false)} disabled={!copyTo || copyTo === selectedDate}
                      className="min-h-[44px] px-3 rounded-lg text-sm font-semibold bg-[#111827] text-white disabled:opacity-40">Copy</button>
                    {copyDestinationReplaceable && (
                      <button onClick={() => handleCopyDay(true)} disabled={copyTo === selectedDate}
                        className="min-h-[44px] px-3 rounded-lg text-sm font-semibold bg-white border border-gray-200 text-[#111827] disabled:opacity-40">Replace plan</button>
                    )}
                    <button onClick={() => setCopyTo(null)} aria-label="Cancel copy"
                      className="min-h-[44px] px-2 text-gray-500"><X className="w-4 h-4" /></button>
                  </span>
                )}
                <span className="flex-1" />
                {deletePending && workout && (
                  <div className="inline-flex flex-wrap items-center gap-2">
                    {hasResults(workout) && (
                      <span className="text-xs font-semibold text-red-700">
                        This session has recorded results. Deleting removes them permanently.
                      </span>
                    )}
                    <button onClick={() => {
                      const latest = latestClientRef.current;
                      const current = workoutOn(latest, selectedDate);
                      if (!current || current.id !== deleteTarget?.workoutId) {
                        setDeleteTarget(null);
                        flash('The workout changed — nothing was deleted.', true);
                        return;
                      }
                      commitClient(removeWorkout(latest, current.id));
                      setDeleteTarget(null);
                      flash('Workout deleted');
                    }} className="min-h-[44px] rounded-xl bg-red-600 px-3 text-sm font-semibold text-white">
                      {hasResults(workout) ? 'Delete workout and its results' : 'Confirm delete workout'}
                    </button>
                    <button onClick={() => setDeleteTarget(null)}
                      className="min-h-[44px] px-2 text-sm text-gray-600">Cancel</button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* ------------------------- Library ------------------------- */}
        <div ref={libraryRef} className={`lg:col-span-5 lg:order-2 ${card} p-4 sm:p-5 scroll-mt-20`}>
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-[#111827]">Exercise Library</h2>
            <span className="text-[11px] text-gray-400">
              {results.length.toLocaleString()} exercises
            </span>
          </div>

          <div className="relative mb-3">
            <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              maxLength={120}
              aria-label="Search exercises or enter a custom exercise name"
              placeholder="Search name or muscle"
              className="w-full bg-gray-50 border border-gray-200 rounded-xl pl-9 pr-3 py-2.5 text-base sm:text-sm text-[#111827] focus:outline-none focus:bg-white focus:border-[#111827]"
            />
          </div>

          <label className={`relative mb-3 flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-xl border px-3 focus-within:ring-2 focus-within:ring-[#111827]/20 ${
            bodyPart === 'All' ? 'bg-gray-50 border-gray-200' : 'bg-[#FFF4CF] border-[#E5C65B]'
          }`}>
            <span className="text-xs font-semibold text-[#111827] shrink-0 pointer-events-none">Categories</span>
            <select
              aria-label="Categories"
              value={bodyPart}
              onChange={(e) => setBodyPart(e.target.value)}
              className="absolute inset-0 h-full w-full appearance-none rounded-xl bg-transparent text-transparent cursor-pointer focus:outline-none text-base"
            >
              {['All', ...MUSCLE_GROUPS].map((part) => (
                <option key={part} value={part} className="text-[#111827] bg-white">{part}</option>
              ))}
            </select>
            <span aria-hidden="true" className="ml-auto min-w-0 truncate text-right text-sm font-medium text-[#111827] pointer-events-none">{bodyPart}</span>
            <ChevronDown aria-hidden="true" className="w-4 h-4 text-gray-600 shrink-0 pointer-events-none" />
          </label>

            {customAvailable && (
              <>
                <Classification label="Quick" value={quickClass} change={setQuickClass} />
                <button type="button" disabled={quickBusy} onClick={() => void addCustomExercise(customName, quickClass)}
                  className="w-full mt-2 rounded-xl border border-dashed border-[#D6AC32] bg-[#FFFDF5] p-3 text-left hover:border-[#92400E] cursor-pointer"
                  aria-label={`Add custom exercise ${customName}`}>
                  <span className="flex items-center gap-2 text-sm font-semibold text-[#111827]">
                    <Plus className="w-4 h-4 text-[#92400E]" /> Add “{customName}” as a custom exercise
                  </span>
                  <span className="mt-1 block text-xs text-gray-600">Saved to your Library</span>
                </button>
              </>
            )}
          <div className="space-y-2 max-h-[560px] overflow-y-auto pr-1 -mr-1">
            {results.slice(0, LIST_LIMIT).map((ex) => (
              <div
                key={ex.id}
                data-library-group={groupOf(ex)}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/plain', ex.id);
                  e.dataTransfer.effectAllowed = 'copy';
                }}
                className="group p-2 rounded-xl border border-gray-100 hover:border-gray-300 bg-white flex items-center justify-between gap-2.5 cursor-grab active:cursor-grabbing"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <GripVertical className="hidden sm:block w-4 h-4 text-gray-300 group-hover:text-gray-500 shrink-0" />
                  <ExerciseThumb exercise={ex} compact className="w-14 h-10 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-[#111827] truncate">{ex.name}</div>
                    <div className="text-[11px] text-gray-500 truncate">
                      {[groupOf(ex), equipmentTypeOf(ex)].join(' · ')}
                    </div>
                  </div>
                </div>
                {ex.video && (
                  <button type="button" onClick={() => setVideoPreviewId(ex.id)}
                    aria-label={`Preview ${ex.name} video`}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-100 cursor-pointer shrink-0">
                    <Play className="w-3.5 h-3.5" /> <span className="hidden sm:inline">Preview</span>
                  </button>
                )}
                <button
                  onClick={() => addExercise(ex)}
                  aria-label={`Add ${ex.name}`}
                  className="w-9 h-9 rounded-lg bg-[#F3F4F6] hover:bg-[#111827] hover:text-white text-[#111827] flex items-center justify-center shrink-0 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            ))}
            {results.length > LIST_LIMIT && (
              <p className="text-[11px] text-gray-400 text-center py-2">
                Showing {LIST_LIMIT} of {results.length.toLocaleString()} 
              </p>
            )}
            {results.length === 0 && <p className="text-sm text-gray-400 text-center py-6">No matches</p>}
          </div>
        </div>
      </div>
      {previewExercise?.video && (
        <div role="presentation" className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => setVideoPreviewId(null)}>
          <div role="dialog" aria-modal="true" aria-label={`Preview ${previewExercise.name} video`}
            onClick={(event) => event.stopPropagation()}
            className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl p-5 max-h-[90dvh] overflow-y-auto">
            <div className="flex items-center justify-between gap-2 mb-3">
              <h3 className="text-base font-bold text-[#111827]">{previewExercise.name}</h3>
              <button type="button" aria-label="Close video preview" onClick={() => setVideoPreviewId(null)}
                className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 cursor-pointer"><X className="w-5 h-5" /></button>
            </div>
            <ExerciseVideoPlayer video={previewExercise.video} title={previewExercise.name} className="w-full aspect-video" />
            {previewExercise.cues.length > 0 && (
              <div className="mt-3 text-sm text-gray-600">{previewExercise.cues.join(' · ')}</div>
            )}
            <button type="button" onClick={() => setVideoPreviewId(null)}
              className="w-full mt-4 bg-[#111827] text-white text-sm font-semibold py-3 rounded-xl cursor-pointer">Close preview</button>
          </div>
        </div>
      )}
    </div>
  );
};
