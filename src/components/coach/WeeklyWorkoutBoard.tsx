import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, Grip, MoveRight, Square, X } from 'lucide-react';
import type { ClientProfile } from '../../types';
import {
  addDays, dayShort, effectiveStatus, formatDate, formatWeekRange, hasEditedLoads, hasResults,
  parseISODate, startOfWeek, workoutExerciseGroups,
  type WorkoutTransferMode, type WorkoutTransferStatus, workoutOn
} from '../../lib/workouts';
import {
  copyWorkoutSelection, isValidWorkoutDate, moveWorkoutSelectionBetweenClients, weekSelectionPairs,
  type WorkoutSelectionBlockReason, type WorkoutSelectionBlocker, type WorkoutSelectionOutcome,
  type WorkoutSelectionPair
} from '../../lib/workoutSelection';
import { formatWeight } from '../../lib/units';
import { crossClientGroupMoveEnabled } from '../../cloud/crossClientMoveConfig';

const MIME = 'application/x-purefunction-weekly-workout';
type Clipboard = { fromDate: string; mode: WorkoutTransferMode };
type PendingReplace = Clipboard & { toDate: string };
type SelectionMode = 'copy' | 'move';

interface WeeklyWorkoutBoardProps {
  client: ClientProfile;
  days: string[];
  selectedDate: string;
  today: string;
  /** Clients the coach may copy or move a selection to; defaults to the current client only. */
  copyTargets?: ClientProfile[];
  /** Loads a target client's complete calendar before previewing a cross-client copy or move. */
  onLoadCopyTarget?: (clientId: string) => Promise<boolean>;
  onSelectDate: (date: string) => void;
  onTransfer: (
    sourceDate: string,
    targetDate: string,
    mode: WorkoutTransferMode,
    replaceExisting?: boolean
  ) => WorkoutTransferStatus;
  onCopySelection: (pairs: WorkoutSelectionPair[], targetClientId: string) => Promise<WorkoutSelectionOutcome>;
  onMoveSelection: (pairs: WorkoutSelectionPair[], targetClientId: string) => Promise<WorkoutSelectionOutcome>;
}

const BLOCKER_TEXT: Record<WorkoutSelectionBlockReason, string> = {
  'invalid-date': 'Blocked: choose a valid date',
  'source-missing': 'Blocked: the source workout is missing',
  'source-protected': 'Blocked: this workout has recorded results or edited loads',
  'same-day': 'Skip: target is the same day',
  'destination-occupied': 'Skip: already occupied',
  'destination-protected': 'Skip: destination has recorded results',
  'target-overlaps-source': 'Blocked: target is another selected day',
  'duplicate-target': 'Blocked: two workouts share this target day',
  'duplicate-source': 'Blocked: the same workout is selected twice',
  'cross-client-single-only': 'Blocked: move one workout at a time between clients'
};

function selectionBlockerText(reason: WorkoutSelectionBlockReason): string {
  return BLOCKER_TEXT[reason];
}

interface WorkoutSelectionDialogProps {
  mode: SelectionMode;
  client: ClientProfile;
  copyTargets: ClientProfile[];
  onLoadCopyTarget?: (clientId: string) => Promise<boolean>;
  sourceDates: string[];
  sourceWeekStart: string;
  onClose: () => void;
  onCopy: (pairs: WorkoutSelectionPair[], targetClientId: string) => Promise<WorkoutSelectionOutcome>;
  onMove: (pairs: WorkoutSelectionPair[], targetClientId: string) => Promise<WorkoutSelectionOutcome>;
  onFinished: (message: string, clearSelection: boolean) => void;
}

/** Batch Copy/Move preview and confirm. Copy never offers overwrite here; Move
 * keeps every destination day empty and supports moving an independent workout
 * to another client's calendar without changing its stable ID. */
const WorkoutSelectionDialog: React.FC<WorkoutSelectionDialogProps> = ({
  mode, client, copyTargets, onLoadCopyTarget, sourceDates, sourceWeekStart, onClose, onCopy, onMove, onFinished
}) => {
  const single = sourceDates.length === 1;
  const [targetClientId, setTargetClientId] = useState(client.id);
  const [weekValue, setWeekValue] = useState(() => addDays(sourceWeekStart, 7));
  const [exactDate, setExactDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedTargetId, setLoadedTargetId] = useState(client.id);
  const [targetLoadError, setTargetLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    if (targetClientId === client.id) {
      setTargetLoadError(null);
      if (loadedTargetId !== client.id) setLoadedTargetId(client.id);
      return;
    }
    if (!onLoadCopyTarget || loadedTargetId === targetClientId) {
      setTargetLoadError(null);
      return;
    }
    let active = true;
    setTargetLoadError(null);
    void onLoadCopyTarget(targetClientId).then((loaded) => {
      if (!active) return;
      if (loaded) setLoadedTargetId(targetClientId);
      else setTargetLoadError('Unable to load the selected client. Try again.');
    }).catch(() => {
      if (!active) return;
      setTargetLoadError('Unable to load the selected client. Try again.');
    });
    return () => { active = false; };
  }, [client.id, targetClientId, onLoadCopyTarget, loadedTargetId, loadAttempt]);

  const targetWeek = isValidWorkoutDate(weekValue) ? startOfWeek(weekValue) : '';
  const exactInvalid = single && exactDate !== '' && !isValidWorkoutDate(exactDate);
  const pairs: WorkoutSelectionPair[] = exactInvalid || sourceDates.length === 0
    ? []
    : single && exactDate !== ''
    ? [{ sourceDate: sourceDates[0], targetDate: exactDate }]
    : targetWeek
    ? weekSelectionPairs(sourceDates, sourceWeekStart, targetWeek)
    : [];

  const destination = copyTargets.find((c) => c.id === targetClientId) ?? client;
  // A roster summary may carry an empty workouts list even when the client has
  // workouts, so load the destination before claiming the preview is complete.
  const destinationReady = targetClientId === client.id || !onLoadCopyTarget || loadedTargetId === targetClientId;
  const destinationLoading = !destinationReady && !targetLoadError;
  const copyPreview = mode === 'copy' && destinationReady
    ? copyWorkoutSelection(client, destination, pairs)
    : null;
  const movePreview = mode === 'move' && destinationReady
    ? moveWorkoutSelectionBetweenClients(client, destination, pairs, {
      allowCrossClientGroup: crossClientGroupMoveEnabled
    })
    : null;
  const previewBlockers: WorkoutSelectionBlocker[] = copyPreview?.blockers ?? movePreview?.blockers ?? [];

  const pairStatus = (pair: WorkoutSelectionPair): string => {
    if (!destinationReady) {
      return targetLoadError ? 'Destination not loaded' : 'Loading destination…';
    }
    const blocker = previewBlockers.find(
      (b) => b.sourceDate === pair.sourceDate && b.targetDate === pair.targetDate
    );
    if (blocker) return selectionBlockerText(blocker.reason);
    if (mode === 'move') return 'Will move';
    return copyPreview ? 'Will copy' : 'Will copy to empty days (occupied days are skipped)';
  };

  const confirmDisabled = busy || pairs.length === 0 || !destinationReady || Boolean(targetLoadError) || (
    mode === 'copy'
      ? Boolean(copyPreview && copyPreview.changed === 0)
      : Boolean(movePreview && movePreview.blockers.length > 0)
  );

  const emptyHint = exactInvalid ? 'Choose a valid exact target date.' : 'Choose a valid target week.';
  const summary = pairs.length === 0
    ? emptyHint
    : !destinationReady
    ? destinationLoading
      ? 'Loading target client calendar…'
      : 'Load the destination client before moving or copying.'
    : mode === 'copy'
    ? copyPreview
      ? copyPreview.changed === 0
        ? 'No selected workout can be copied to an empty day here.'
        : `Will copy ${copyPreview.changed} workout${copyPreview.changed === 1 ? '' : 's'}` +
          (copyPreview.skipped ? ` · skip ${copyPreview.skipped}.` : '.')
      : 'Occupied destination days are skipped when the client is loaded; nothing is overwritten.'
    : movePreview && movePreview.blockers.length > 0
    ? movePreview.blockers.some((b) => b.reason === 'cross-client-single-only')
      ? 'Move between clients handles one workout at a time. Select one workout, or use Copy for several.'
      : `Move needs every destination day empty (${movePreview.blockers.length} blocked). Nothing moves until all days are clear.`
    : `Will move ${pairs.length} workout${pairs.length === 1 ? '' : 's'}` +
      (targetClientId !== client.id ? ` to ${destination.name}.` : '.');

  const confirm = async () => {
    if (confirmDisabled) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === 'copy') {
        const result = await onCopy(pairs, targetClientId);
        onFinished(`Copied ${result.changed}; skipped ${result.skipped}.`, result.changed > 0);
      } else {
        const result = await onMove(pairs, targetClientId);
        if (result.changed === 0) {
          setError('Nothing moved — a destination day changed. Review the preview and try again.');
          setBusy(false);
          return;
        }
        onFinished(`Moved ${result.changed}${targetClientId !== client.id ? ` to ${destination.name}` : ''}.`, true);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not ${mode === 'copy' ? 'copy' : 'move'} the selected workouts.`);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
      onClick={() => { if (!busy) onClose(); }}>
      <div role="dialog" aria-modal="true"
        aria-label={mode === 'copy' ? 'Copy selected workouts' : 'Move selected workouts'}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-start justify-between gap-2 mb-2">
          <h3 className="text-base font-bold text-[#111827]">
            {mode === 'copy' ? 'Copy selected workouts' : 'Move selected workouts'}
          </h3>
          <button type="button" onClick={() => { if (!busy) onClose(); }} aria-label="Close selection dialog"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl border border-gray-200">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-sm text-gray-700 mb-3 break-words">
          {mode === 'copy'
            ? 'Copied workouts become planned sessions with no client results. Occupied days are skipped, never overwritten.'
            : crossClientGroupMoveEnabled
            ? 'Move removes the selected workout(s) from their current day only when every destination is empty. Cross-client moves keep the workout ID and never overwrite an occupied day.'
            : 'Move removes the selected workout(s) from their current day only when every destination is empty. A cross-client move handles one workout at a time, keeps the workout ID and never overwrites an occupied day.'}
        </p>
        <div className="space-y-3">
          <label className="block text-sm font-semibold text-[#111827]">
            Target client
            <select aria-label="Target client" value={targetClientId}
              onChange={(e) => {
                setTargetClientId(e.target.value);
                setTargetLoadError(null);
                setError(null);
              }}
              className="mt-1 block w-full min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base sm:text-sm">
              {copyTargets.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label className="block text-sm font-semibold text-[#111827]">
            Target week
            <input type="date" aria-label="Target week" value={weekValue}
              onChange={(e) => { setWeekValue(e.target.value); setError(null); }}
              className="mt-1 block w-full min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base sm:text-sm" />
          </label>
          {targetWeek && <p className="text-xs text-gray-500">Week of {formatWeekRange(targetWeek)}</p>}
          {single && (
            <label className="block text-sm font-semibold text-[#111827]">
              Exact target date (optional)
              <input type="date" aria-label="Exact target date" value={exactDate}
                onChange={(e) => { setExactDate(e.target.value); setError(null); }}
                className="mt-1 block w-full min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base sm:text-sm" />
            </label>
          )}
        </div>
        <div className="mt-4">
          <p className="text-xs font-semibold text-gray-500 mb-1">Preview</p>
          {pairs.length === 0 ? (
            <p className="text-xs text-gray-500">{emptyHint}</p>
          ) : (
            <ul aria-label={mode === 'copy' ? 'Copy preview' : 'Move preview'} className="space-y-1">
              {pairs.map((pair, index) => {
                const statusText = pairStatus(pair);
                return (
                  <li key={`${pair.sourceDate}-${pair.targetDate}-${index}`}
                    className="flex flex-wrap items-center justify-between gap-1 rounded-lg bg-[#F7F8FA] px-2.5 py-2 text-xs min-w-0">
                    <span className="font-semibold text-[#111827] break-words">
                      {formatDate(pair.sourceDate, { weekday: true })} →{' '}
                      {isValidWorkoutDate(pair.targetDate) ? formatDate(pair.targetDate, { weekday: true }) : 'invalid date'}
                    </span>
                    <span className={statusText.startsWith('Will') ? 'text-[#166534]' : 'text-[#92400E]'}>
                      {statusText}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p role="status" className="mt-3 text-xs font-semibold text-[#111827] break-words">{summary}</p>
          {targetLoadError && (
            <div className="mt-2 rounded-xl bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 text-xs text-[#991B1B] space-y-2">
              <p role="alert" className="font-semibold break-words">{targetLoadError}</p>
              <button type="button" onClick={() => { setTargetLoadError(null); setLoadAttempt(n => n + 1); }}
                className="min-h-[44px] rounded-xl border border-[#FCA5A5] bg-white px-3 font-semibold text-[#991B1B]">
                Retry loading client
              </button>
            </div>
          )}
          {error && <p role="alert" className="mt-2 text-xs font-semibold text-red-700 break-words">{error}</p>}
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={() => { if (!busy) onClose(); }}
            className="min-h-[44px] rounded-xl border border-gray-200 px-4 text-sm font-semibold">Cancel</button>
          <button type="button" disabled={confirmDisabled} onClick={() => void confirm()}
            className="min-h-[44px] inline-flex items-center gap-2 rounded-xl bg-[#111827] px-4 text-sm font-semibold text-white disabled:opacity-40 disabled:cursor-not-allowed">
            <Check className="w-4 h-4 text-[#FFC809]" /> {mode === 'copy' ? 'Confirm copy' : 'Confirm move'}
          </button>
        </div>
      </div>
    </div>
  );
};

/** Coach-only, seven-day overview. Desktop shows the entire week; touch devices
 * swipe the horizontally scrolling row. Day editing stays in the existing builder. */
export const WeeklyWorkoutBoard: React.FC<WeeklyWorkoutBoardProps> = ({
  client, days, selectedDate, today, copyTargets, onLoadCopyTarget, onSelectDate, onTransfer, onCopySelection, onMoveSelection
}) => {
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [replace, setReplace] = useState<PendingReplace | null>(null);
  const [hoverDate, setHoverDate] = useState<string | null>(null);
  const [selectedDates, setSelectedDates] = useState<string[]>([]);
  const [selectionDialog, setSelectionDialog] = useState<SelectionMode | null>(null);
  const [selectionMessage, setSelectionMessage] = useState<string | null>(null);
  const weekKey = days[0] ?? '';

  useEffect(() => {
    setClipboard(null);
    setReplace(null);
    setHoverDate(null);
    setSelectedDates([]);
    setSelectionDialog(null);
    setSelectionMessage(null);
  }, [client.id]);

  useEffect(() => {
    setSelectedDates([]);
    setSelectionDialog(null);
  }, [weekKey]);

  /** A workout deleted or moved away removes its day from the selection, so a
   * workout created later on that same day never inherits a stale selection. */
  useEffect(() => {
    setSelectedDates((prev) => {
      const next = prev.filter((date) => days.includes(date) && Boolean(workoutOn(client, date)));
      return next.length === prev.length ? prev : next;
    });
  }, [client, days]);

  const attempt = (fromDate: string, toDate: string, mode: WorkoutTransferMode, confirm = false) => {
    const result = onTransfer(fromDate, toDate, mode, confirm);
    // Only a copy replaces an occupied planned day (one row update). A move onto
    // an occupied day is refused before any change, so it never asks to replace.
    if (result === 'destination-occupied' && mode === 'copy') {
      setReplace({ fromDate, toDate, mode });
    } else if (result === 'done') {
      setClipboard(null);
      setReplace(null);
      onSelectDate(toDate);
    } else {
      setReplace(null);
    }
  };

  const chosen = selectedDates.filter(
    (date) => days.includes(date) && Boolean(workoutOn(client, date))
  );
  const moveBlocked = chosen.some((date) => {
    const dayWorkout = workoutOn(client, date);
    return !dayWorkout || dayWorkout.status !== 'planned' || hasResults(dayWorkout) || hasEditedLoads(dayWorkout);
  });
  const targets = copyTargets && copyTargets.length > 0 ? copyTargets : [client];
  const targetList = targets.some((c) => c.id === client.id) ? targets : [client, ...targets];

  const toggleSelected = (date: string) => {
    setSelectionMessage(null);
    setSelectedDates((prev) => {
      const next = prev.includes(date) ? prev.filter((d) => d !== date) : [...prev, date];
      return [...next].sort();
    });
  };

  const openSelectionDialog = (mode: SelectionMode) => {
    if (chosen.length === 0) return;
    setSelectionMessage(null);
    setSelectionDialog(mode);
  };

  const finishSelection = (message: string, clearSelection: boolean) => {
    setSelectionDialog(null);
    setSelectionMessage(message);
    if (clearSelection) setSelectedDates([]);
  };

  return (
    <section aria-label="Weekly workout overview" className="pf-compact-week relative w-full min-w-0 max-w-full mb-3">
      <h2 className="sr-only">Weekly workout calendar</h2>
      {clipboard && (
        <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs font-semibold rounded-xl bg-[#FFF4CF] px-3 py-2 text-[#92400E]">
            <span>{clipboard.mode === 'copy' ? 'Copy' : 'Move'} {formatDate(clipboard.fromDate, { weekday: true })} → choose Paste here</span>
            <button type="button" onClick={() => setClipboard(null)} aria-label="Cancel workout transfer"
              className="inline-flex items-center gap-1 underline min-h-[30px]">
              <X className="w-3.5 h-3.5" /> Cancel
            </button>
          </div>
        </div>
      )}
      {chosen.length > 0 && (
        <div role="toolbar" aria-label="Workout selection actions"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-[#111827] px-3 py-2 text-white">
          <span role="status" className="text-xs font-semibold">{chosen.length} selected</span>
          <button type="button" onClick={() => openSelectionDialog('copy')}
            className="min-h-[44px] inline-flex items-center gap-1 rounded-xl bg-[#FFC809] px-3 text-xs font-bold text-[#111827] cursor-pointer">
            <Copy className="w-3.5 h-3.5" /> Copy selected
          </button>
          <button type="button" disabled={moveBlocked}
            title={moveBlocked ? 'Completed, logged or edited workouts cannot be moved. Use Copy to reuse them.' : 'Move the selected workouts to empty days'}
            onClick={() => openSelectionDialog('move')}
            className="min-h-[44px] inline-flex items-center gap-1 rounded-xl bg-white/10 px-3 text-xs font-semibold text-white disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer">
            <MoveRight className="w-3.5 h-3.5" /> Move selected
          </button>
          <button type="button"
            onClick={() => { setSelectedDates([]); setSelectionDialog(null); setSelectionMessage(null); }}
            className="min-h-[44px] inline-flex items-center gap-1 rounded-xl px-3 text-xs font-semibold underline cursor-pointer">
            <X className="w-3.5 h-3.5" /> Clear
          </button>
        </div>
      )}
      {selectionMessage && (
        <p role="status" className="mb-2 rounded-xl bg-[#FFF4CF] px-3 py-2 text-xs font-semibold text-[#92400E] break-words">
          {selectionMessage}
        </p>
      )}
      <p className="text-[11px] text-gray-500 mb-2 xl:hidden">Swipe for more days.</p>
      <div role="region" tabIndex={0} aria-label="Scroll the full seven-day workout calendar"
        className="pf-week-scroller relative w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain pb-2 rounded-2xl">
        <div className="pf-week-grid grid grid-cols-7 gap-2 min-w-[980px] xl:min-w-0 items-stretch">
          {days.map((date) => {
            const workout = workoutOn(client, date);
            const groups = workout ? workoutExerciseGroups(workout.blocks) : [];
            const status = workout ? effectiveStatus(workout) : null;
            const logged = Boolean(workout && hasResults(workout));
            const movingBlocked = Boolean(workout && (logged || workout.status !== 'planned'));
            const selected = date === selectedDate;
            const isChosen = chosen.includes(date);
            const isToday = date === today;
            const hovered = date === hoverDate;
            const shortDate = `${dayShort(date)} ${formatDate(date)}`;
            return (
              <article key={date}
                aria-label={`${formatDate(date, { weekday: true })} workout`}
                data-day-date={date}
                data-day-selected={selected}
                data-day-today={isToday}
                data-day-picked={isChosen}
                onClick={(e) => {
                  // Keep nested controls independent; touch scrolling and native dragging do not select a day.
                  if (e.defaultPrevented || !(e.target instanceof Element) ||
                      e.target.closest('button, a, input, select, textarea, [role="button"]')) return;
                  if (window.getSelection()?.toString()) return;
                  if (!selected) onSelectDate(date);
                }}
                draggable={Boolean(workout) && !movingBlocked}
                onDragStart={(e) => {
                  if (!workout || movingBlocked) { e.preventDefault(); return; }
                  e.dataTransfer.setData(MIME, JSON.stringify({ clientId: client.id, fromDate: date }));
                  e.dataTransfer.effectAllowed = 'move';
                }}
                onDragEnd={() => setHoverDate(null)}
                onDragOver={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes(MIME)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setHoverDate(date);
                }}
                onDragLeave={() => setHoverDate((current) => current === date ? null : current)}
                onDrop={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes(MIME)) return;
                  e.preventDefault();
                  setHoverDate(null);
                  try {
                    const value = JSON.parse(e.dataTransfer.getData(MIME)) as {clientId: string; fromDate: string};
                    if (value.clientId !== client.id || value.fromDate === date) return;
                    attempt(value.fromDate, date, 'move');
                  } catch { /* Ignore non-workout drag payloads. */ }
                }}
                data-today={isToday} data-selected={selected}
                className={`pf-day-card min-w-0 rounded-2xl border p-2.5 sm:p-3 flex flex-col cursor-pointer transition-colors ${isToday ? 'bg-[#FFF4CF]' : 'bg-white'} ${hovered ? 'ring-2 ring-[#FFC809] border-[#FFC809]' : selected ? 'border-[#111827] ring-1 ring-inset ring-[#111827] shadow-sm' : isToday ? 'border-[#D97706]' : 'border-gray-200 hover:border-gray-400'}`}
              >
                <button type="button" onClick={() => onSelectDate(date)}
                  aria-label={formatDate(date, { weekday: true })}
                  aria-pressed={selected}
                  aria-current={isToday ? 'date' : undefined}
                  title="Select day to edit workout"
                  className="w-full flex items-center justify-between gap-1 rounded-lg px-1 py-1 text-left hover:bg-gray-50 cursor-pointer">
                  <span className="text-xs font-bold text-[#111827]">{dayShort(date)} {parseISODate(date).getDate()}</span>
                  {selected && <span className="text-[10px] font-bold text-[#B45309]">Editing</span>}
                </button>
                {isToday && <div className="mt-1 self-start rounded-full bg-[#FFC809] px-2 py-0.5 text-[10px] font-bold text-[#111827]">Today</div>}
                <div className="flex items-center justify-between gap-1 mt-2 mb-2">
                  <span className="text-[10px] font-semibold text-gray-500">{workout ? status : 'Rest day'}</span>
                  {workout && !movingBlocked && <Grip className="w-3.5 h-3.5 text-gray-400" aria-label="Drag workout to another day" />}
                </div>
                {workout && (
                  <button type="button" aria-label={`Select ${shortDate} workout`} aria-pressed={isChosen}
                    onClick={() => toggleSelected(date)}
                    className={`mb-1.5 w-full min-h-[44px] inline-flex items-center justify-center gap-1 rounded-lg border text-[11px] font-semibold cursor-pointer ${isChosen ? 'bg-[#111827] border-[#111827] text-[#FFC809]' : 'bg-white border-gray-200 text-[#111827] hover:bg-gray-50'}`}>
                    {isChosen ? <Check className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5" />}
                    {isChosen ? 'Selected' : 'Select'}
                  </button>
                )}
                {workout ? (
                  <>
                    <div className="text-xs font-bold text-[#111827] leading-snug break-words mb-1">{workout.title || 'Workout'}</div>
                    
                    <div className="space-y-1.5 flex-1">
                      {workout.blocks.map((block, i) => {
                        const group = groups[i];
                        return (
                        <div key={block.id} data-weekly-exercise={group.label}
                          data-superset-member={group.inSuperset ? group.groupLabel : undefined}
                          className={`rounded-lg bg-[#F7F8FA] px-2 py-2 min-w-0 ${group.inSuperset ? 'border-l-2 border-[#FFC809]' : ''}`}>
                          {group.startsSuperset && <div className="mb-1 rounded bg-[#FFF4CF] px-1.5 py-1 text-[10px] font-semibold text-[#92400E]">
                            Superset {group.groupLabel} · {group.groupSize} exercises
                          </div>}
                          <div className="text-[11px] font-semibold text-[#111827] leading-snug break-words">
                            <span className="text-[#B45309]">{group.label}</span> {block.name}
                          </div>
                          <div className="text-[11px] text-gray-600 mt-0.5">
                            {block.sets} sets × {block.reps || '–'} reps
                          </div>
                          {block.loadKg > 0 && <div className="text-[10px] text-gray-500">{formatWeight(block.loadKg)}</div>}
                          {block.restSec > 0 && <div className="text-[10px] text-gray-500">Rest {block.restSec}s</div>}
                          
                        </div>
                        );
                      })}
                      {workout.blocks.length === 0 && <p className="text-xs text-gray-400">No exercises yet</p>}
                    </div>
                  </>
                ) : <p className="pf-workout-empty flex-1 text-xs text-gray-500 pt-1 pb-2">No workout planned</p>}
                {(workout || (clipboard && clipboard.fromDate !== date)) && (
                <div className="mt-3 pt-2 border-t border-gray-100 space-y-1.5">
                  {workout && (
                    <div className="grid grid-cols-2 gap-1">
                      <button type="button" aria-label={`Copy ${shortDate} workout`}
                        onClick={() => setClipboard({ fromDate: date, mode: 'copy' })}
                        className="min-h-[34px] inline-flex items-center justify-center gap-1 rounded-lg bg-gray-100 text-[#111827] text-[11px] font-semibold hover:bg-gray-200 cursor-pointer">
                        <Copy className="w-3 h-3" /> Copy
                      </button>
                      <button type="button" disabled={movingBlocked}
                        title={movingBlocked ? 'Completed or logged workouts cannot be moved' : 'Move this workout'}
                        aria-label={`Move ${shortDate} workout`}
                        onClick={() => setClipboard({ fromDate: date, mode: 'move' })}
                        className="min-h-[34px] inline-flex items-center justify-center gap-1 rounded-lg bg-gray-100 text-[#111827] text-[11px] font-semibold hover:bg-gray-200 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer">
                        <MoveRight className="w-3 h-3" /> Move
                      </button>
                    </div>
                  )}
                  {clipboard && clipboard.fromDate !== date && (
                    <button type="button" disabled={logged}
                      aria-label={`Paste ${clipboard.mode === 'copy' ? 'copy' : 'move'} to ${shortDate}`}
                      title={logged ? 'Client results are protected' : 'Paste the selected workout on this day'}
                      onClick={() => attempt(clipboard.fromDate, date, clipboard.mode)}
                      className="w-full min-h-[36px] rounded-lg bg-[#111827] text-[#FFC809] text-xs font-semibold disabled:opacity-40 disabled:cursor-not-allowed">
                      Paste here
                    </button>
                  )}
                </div>
                )}
              </article>
            );
          })}
        </div>
      </div>
      {replace && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          onClick={() => setReplace(null)}>
          <div role="dialog" aria-modal="true" aria-label="Replace existing planned workout"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <div className="flex items-center gap-2 text-[#92400E] mb-2">
              <AlertTriangle className="w-5 h-5" />
              <h3 className="text-base font-bold text-[#111827]">Replace planned workout?</h3>
            </div>
            <p className="text-sm text-gray-700">
              {formatDate(replace.toDate, { weekday: true })} already has an unlogged workout.
              Replacing it removes that day's existing plan. Client results are never overwritten.
            </p>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setReplace(null)}
                className="min-h-[44px] rounded-xl border border-gray-200 px-4 text-sm font-semibold">Cancel</button>
              <button type="button" onClick={() => attempt(replace.fromDate, replace.toDate, replace.mode, true)}
                className="min-h-[44px] inline-flex items-center gap-2 rounded-xl bg-[#111827] px-4 text-sm font-semibold text-white">
                <Check className="w-4 h-4 text-[#FFC809]" /> Replace plan
              </button>
            </div>
          </div>
        </div>
      )}
      {selectionDialog && chosen.length > 0 && (
        <WorkoutSelectionDialog
          key={selectionDialog}
          mode={selectionDialog}
          client={client}
          copyTargets={targetList}
          onLoadCopyTarget={onLoadCopyTarget}
          sourceDates={chosen}
          sourceWeekStart={weekKey}
          onClose={() => setSelectionDialog(null)}
          onCopy={onCopySelection}
          onMove={onMoveSelection}
          onFinished={finishSelection}
        />
      )}
    </section>
  );
};
