import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Play,
  X,
  TrendingUp,
  TrendingDown,
  Minus,
  AlertTriangle,
  MessageSquare,
  PartyPopper
} from 'lucide-react';
import { ClientProfile, SetLog, Workout, WorkoutBlock } from '../../types';
import { useExerciseLibrary } from '../../state/ExerciseLibrary';
import { isNewRecord } from '../../lib/records';
import { WEIGHT_UNIT, formatWeight, roundLb } from '../../lib/units';
import { DurationInput } from '../DurationInput';
import { WeightInput } from '../WeightInput';
import { ExerciseVideoPlayer } from '../ExerciseMedia';
import { WorkoutCoachAttribution } from '../WorkoutCoachAttribution';
import {
  addDays,
  dayShort,
  effectiveStatus,
  formatDate,
  formatPerformance,
  lastPerformance,
  orderLabels,
  parseISODate,
  parseReps,
  restAfterExercise,
  startOfWeek,
  suggestLoad,
  todayISO,
  upsertWorkout,
  weekDates,
  workoutOn
} from '../../lib/workouts';

interface ClientTodayViewProps {
  wide?: boolean;
  /** Coach result-entry mode for the selected, existing workout only. */
  fixedDate?: string;
  client: ClientProfile;
  onUpdateClient: (updated: ClientProfile) => void;
}

const card = 'pf-surface bg-white rounded-2xl p-3 sm:p-4 shadow-[0_2px_14px_rgba(0,0,0,0.04)] border border-gray-100';
const cellInput =
  'w-full min-w-0 bg-white border border-gray-200 rounded-xl px-3 py-2.5 text-base text-[#111827] tabular-nums text-center focus:outline-none focus:border-[#111827] disabled:bg-gray-50 disabled:text-gray-500';

export const ClientTodayView: React.FC<ClientTodayViewProps> = ({ client, onUpdateClient, wide = false, fixedDate }) => {
  const coachMode = fixedDate !== undefined;
  const today = todayISO();
  const { getExercise } = useExerciseLibrary();
  const [weekStart, setWeekStart] = useState(startOfWeek(fixedDate ?? today));
  const [date, setDate] = useState(fixedDate ?? today);
  const [rest, setRest] = useState<{ endsAt: number; total: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [videoFor, setVideoFor] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [sessionRpe, setSessionRpe] = useState<number | null>(null);
  const [feedback, setFeedback] = useState('');
  const latestClientRef = useRef(client);
  latestClientRef.current = client;

  const workout = workoutOn(client, date);

  // If the app stays open past midnight while viewing "today", roll to the new day.
  useEffect(() => {
    if (coachMode) return;
    const t = window.setInterval(() => {
      const current = todayISO();
      setDate((d) => (d < current && d === today ? current : d));
    }, 60_000);
    return () => window.clearInterval(t);
  }, [coachMode, today]);

  useEffect(() => {
    if (!rest) return;
    const t = window.setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= rest.endsAt) setRest(null);
    }, 500);
    return () => window.clearInterval(t);
  }, [rest]);

  /* ---------------- saving ---------------- */

  const save = (w: Workout) => {
    const next = upsertWorkout(latestClientRef.current, w);
    latestClientRef.current = next;
    onUpdateClient(next);
  };

  const patchBlock = (blockId: string, patch: Partial<WorkoutBlock>) => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    if (!currentWorkout) return;
    save({ ...currentWorkout, blocks: currentWorkout.blocks.map((b) => (b.id === blockId ? { ...b, ...patch } : b)) });
  };

  const patchSet = (block: WorkoutBlock, setNumber: number, patch: Partial<SetLog>) => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    const currentBlock = currentWorkout?.blocks.find((b) => b.id === block.id) ?? block;
    patchBlock(block.id, {
      loggedSets: currentBlock.loggedSets.map((s) => (s.setNumber === setNumber ? { ...s, ...patch } : s))
    });
  };

  const latestSet = (block: WorkoutBlock, setNumber: number) => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    const currentBlock = currentWorkout?.blocks.find((b) => b.id === block.id) ?? block;
    return { currentBlock, currentSet: currentBlock.loggedSets.find((s) => s.setNumber === setNumber) };
  };

  const patchReps = (block: WorkoutBlock, s: SetLog, reps: number | null) => {
    const { currentBlock, currentSet } = latestSet(block, s.setNumber);
    const legacyTime = parseReps(currentBlock.reps).kind === 'time' && currentSet?.durationSec === undefined;
    patchSet(currentBlock, s.setNumber, {
      reps,
      ...(legacyTime ? { durationSec: currentSet?.reps ?? null } : {})
    });
  };

  const patchDuration = (block: WorkoutBlock, s: SetLog, durationSec: number | null) => {
    const { currentBlock, currentSet } = latestSet(block, s.setNumber);
    const legacyTime = parseReps(currentBlock.reps).kind === 'time' && currentSet?.durationSec === undefined;
    patchSet(currentBlock, s.setNumber, {
      durationSec,
      ...(legacyTime ? { reps: null } : {})
    });
  };

  const patchSideDuration = (
    block: WorkoutBlock,
    s: SetLog,
    field: 'durationLeftSec' | 'durationRightSec',
    durationSec: number | null
  ) => {
    const { currentBlock, currentSet } = latestSet(block, s.setNumber);
    const legacyTime = parseReps(currentBlock.reps).kind === 'time' && currentSet?.durationSec === undefined;
    const sidePatch = field === 'durationLeftSec' ? { durationLeftSec: durationSec } : { durationRightSec: durationSec };
    patchSet(currentBlock, s.setNumber, {
      ...sidePatch,
      ...(legacyTime ? { reps: null, durationSec: currentSet?.reps ?? null } : {})
    });
  };

  const toggleSet = (block: WorkoutBlock, s: SetLog) => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    const currentBlock = currentWorkout?.blocks.find((b) => b.id === block.id) ?? block;
    const currentSet = currentBlock.loggedSets.find((x) => x.setNumber === s.setNumber) ?? s;
    if (currentSet.completed) {
      patchSet(currentBlock, currentSet.setNumber, { completed: false });
      return;
    }
    if (coachMode) {
      // A coach can attest completion, but prescribed numbers are not actual results.
      patchSet(currentBlock, currentSet.setNumber, { completed: true });
      return;
    }
    const target = parseReps(currentBlock.reps);
    const reps = currentSet.reps ?? (target.kind === 'reps' && target.max > 0 ? target.max : null);
    patchSet(currentBlock, currentSet.setNumber, { completed: true, reps, kg: currentSet.kg ?? (currentBlock.loadKg || 0) });
    if (currentBlock.restSec > 0 && restAfterExercise(currentWorkout?.blocks ?? [], currentBlock.id)) {
      setRest({ endsAt: Date.now() + currentBlock.restSec * 1000, total: currentBlock.restSec });
      setNow(Date.now());
    }
  };

  const useSuggested = (block: WorkoutBlock, kg: number) => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    const currentBlock = currentWorkout?.blocks.find((b) => b.id === block.id) ?? block;
    patchBlock(block.id, {
      loggedSets: currentBlock.loggedSets.map((s) => (s.completed ? s : { ...s, kg }))
    });
  };

  const openFinish = () => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    if (!currentWorkout) return;
    setSessionRpe(currentWorkout.sessionRpe ?? null);
    setFeedback(currentWorkout.clientFeedback ?? '');
    setFinishing(true);
  };

  const finish = () => {
    const currentWorkout = workoutOn(latestClientRef.current, date);
    if (!currentWorkout) return;
    save({
      ...currentWorkout,
      status: 'completed',
      completedAt: currentWorkout.status === 'completed' && currentWorkout.completedAt
        ? currentWorkout.completedAt : new Date().toISOString(),
      sessionRpe: sessionRpe ?? undefined,
      clientFeedback: feedback.trim() || undefined
    });
    setFinishing(false);
    setRest(null);
  };

  /* ---------------- derived ---------------- */

  const totalSets = workout?.blocks.reduce((a, b) => a + b.loggedSets.length, 0) ?? 0;
  const doneSets = workout?.blocks.reduce((a, b) => a + b.loggedSets.filter((s) => s.completed).length, 0) ?? 0;
  const pct = totalSets ? Math.round((doneSets / totalSets) * 100) : 0;
  const labels = workout ? orderLabels(workout.blocks) : [];
  const status = workout ? effectiveStatus(workout, today) : null;
  const nextWorkout = (client.workouts ?? []).find((w) => w.date > date && w.status === 'planned');
  const restLeft = rest ? Math.max(0, Math.ceil((rest.endsAt - now) / 1000)) : 0;
  const videoExercise = videoFor ? getExercise(videoFor) : undefined;

  return (
    <div className={`w-full min-w-0 mx-auto pb-3 ${wide ? 'max-w-lg md:max-w-none' : 'max-w-lg'}`}>
      {/* Header */}
      <div className="mb-3">
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <span className="text-xs font-semibold text-gray-500">
            {date === today ? 'Today' : formatDate(date, { weekday: true })}
          </span>
          <span className="inline-flex items-center bg-[#F3F4F6] text-[#111827] text-xs font-medium px-3 py-1 rounded-full">
            Phase {client.phaseNumber} · {client.phaseName}
          </span>
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-[#111827]">{workout ? workout.title : 'Rest day'}</h1>
        {workout && <WorkoutCoachAttribution clientId={client.id} workout={workout} coach={coachMode} />}
        {workout?.focus && (
          <p className="text-xs text-gray-500 mt-0.5">
            {workout.focus}
            {workout.durationMin ? ` · ${workout.durationMin} min` : ''}
          </p>
        )}
      </div>

      {/* Week strip */}
      {!coachMode && <div className="pf-client-week flex items-center gap-1 mb-3">
        <button
          onClick={() => {
            const ws = addDays(weekStart, -7);
            setWeekStart(ws);
            setDate(ws);
          }}
          aria-label="Previous week"
          className="min-h-[44px] min-w-[32px] flex items-center justify-center rounded-lg text-gray-600 hover:bg-gray-100 cursor-pointer shrink-0"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>
        <div className="grid grid-cols-7 gap-1 flex-1">
          {weekDates(weekStart).map((d) => {
            const w = workoutOn(client, d);
            const st = w ? effectiveStatus(w, today) : null;
            const active = d === date;
            return (
              <button
                key={d}
                onClick={() => {
                  setDate(d);
                  setFinishing(false);
                }}
                aria-label={formatDate(d, { weekday: true })}
                aria-pressed={active}
                data-today={d===today}
                className={`min-h-[44px] py-1.5 rounded-xl text-center cursor-pointer ${
                  active ? 'pf-glass-button pf-gold-action bg-[#FFC809] text-[#111827]' : d === today ? 'bg-[#FEF3C7] text-[#111827]' : 'text-gray-600'
                }`}
              >
                <div className="text-[10px] font-semibold">{dayShort(d)}</div>
                <div className="text-sm font-bold tabular-nums">{parseISODate(d).getDate()}</div>
                <div className="h-1.5 flex justify-center mt-0.5">
                  {st && (
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        st === 'completed' ? 'bg-[#16A34A]' : st === 'missed' ? 'bg-[#DC2626]' : active ? 'bg-[#FFC809]' : 'bg-gray-400'
                      }`}
                    />
                  )}
                </div>
              </button>
            );
          })}
        </div>
        <button
          onClick={() => {
            const ws = addDays(weekStart, 7);
            setWeekStart(ws);
            setDate(ws);
          }}
          aria-label="Next week"
          className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 cursor-pointer shrink-0"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>}

      {!workout ? (
        <div className={`${card} text-center py-6`}>
          <p className="text-base font-semibold text-[#111827] mb-1">No workout scheduled</p>
          {!coachMode && nextWorkout && (
            <button
              onClick={() => {
                setWeekStart(startOfWeek(nextWorkout.date));
                setDate(nextWorkout.date);
              }}
              className="mt-5 inline-flex items-center gap-2 bg-[#111827] text-white text-sm font-semibold px-4 py-2.5 rounded-xl cursor-pointer"
            >
              Next: {formatDate(nextWorkout.date, { weekday: true })} · {nextWorkout.title}
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Completed banner */}
          {workout.status === 'completed' && (
            <div className="mb-4 flex items-center gap-3 p-4 rounded-2xl bg-[#DCFCE7] text-[#166534]">
              <PartyPopper className="w-5 h-5 shrink-0" />
              <div className="text-sm">
                <div className="font-semibold">Workout completed</div>
                <div className="text-xs">
                  {workout.sessionRpe ? `Session RPE ${workout.sessionRpe}/10 · ` : ''}{coachMode ? 'You can still correct the recorded results below.' : 'You can still correct your numbers below.'}
                </div>
              </div>
            </div>
          )}
          {status === 'missed' && workout.status !== 'completed' && (
            <div className="mb-4 p-3 rounded-2xl bg-[#FEF2F2] text-[#991B1B] text-xs font-medium">
              This day was missed. You can still log it if you trained.
            </div>
          )}

          {/* Progress + rest timer */}
          <div className={`${card} mb-3 !p-3`}>
            <div className="flex items-center justify-between text-xs font-medium mb-2">
              <span className="text-gray-600">
                {doneSets}/{totalSets} sets
              </span>
              <span className="font-bold text-[#111827] tabular-nums">{pct}%</span>
            </div>
            <div className="h-2 w-full bg-[#E5E7EB] rounded-full overflow-hidden">
              <div className="h-full bg-[#FFC809] transition-all rounded-full" style={{ width: `${pct}%` }} />
            </div>
          </div>

          {workout.coachNotes && (
            <div className="mb-4 p-3.5 rounded-2xl bg-[#FFFDF5] border border-[#FEF3C7] text-sm text-gray-700">
              <span className="font-semibold text-[#111827]">Coach: </span>
              {workout.coachNotes}
            </div>
          )}

          {/* Exercises */}
          <div className="space-y-3">
            {workout.blocks.map((block, i) => {
              const exercise = getExercise(block.exerciseId);
              const last = lastPerformance(client, block.exerciseId, date);
              const suggestion = suggestLoad(block, last, exercise?.bodyPart);
              const target = parseReps(block.reps);
              const section = workout.copiedSessions?.find(session =>
                workout.blocks.find(candidate => session.blockIds.includes(candidate.id))?.id === block.id);
              const perSide = target.kind === 'time' && /side/i.test(block.reps);
              const anyDone = block.loggedSets.some((s) => s.completed);
              const allDone = block.loggedSets.length > 0 && block.loggedSets.every((s) => s.completed);
              const paired = !!block.supersetWithPrevious;
              const startsSuperset = !paired && !!workout.blocks[i + 1]?.supersetWithPrevious;
              const inSuperset = paired || startsSuperset;

              return (
                <div key={block.id} className={`${card} ${inSuperset ? 'border-l-4 border-l-[#FFC809]' : ''} ${allDone ? 'opacity-90' : ''}`}>
                  {section && <div className="mb-3 border-b border-gray-100 pb-2 text-sm">
                    <div className="font-semibold">{section.title}{section.durationMin ? ` · ${section.durationMin} min` : ''}</div>
                    {section.focus && <div>{section.focus}</div>}
                    {section.coachNotes && <div className="whitespace-pre-wrap">{section.coachNotes}</div>}
                  </div>}
                  {startsSuperset && (
                    <div role="note" className="mb-3 rounded-xl bg-[#FFF4CF] px-3 py-2 text-xs font-semibold text-[#92400E]">
                      Superset {labels[i].replace(/\d+$/, '')} · Alternate these exercises before resting
                    </div>
                  )}
                  {/* Header */}
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span
                        className={`min-w-7 h-7 px-1.5 rounded-lg text-xs font-bold flex items-center justify-center shrink-0 ${
                          allDone ? 'bg-[#16A34A] text-white' : 'bg-[#111827] text-[#FFC809]'
                        }`}
                      >
                        {allDone ? <Check className="w-4 h-4" /> : labels[i]}
                      </span>
                      <div className="min-w-0">
                        <h2 className="text-base font-bold text-[#111827] leading-snug">{block.name}</h2>
                        <p className="text-xs text-gray-500 mt-0.5">
                          {block.sets} × {block.reps || '–'}
                          {block.loadKg > 0 ? ` @ ${formatWeight(block.loadKg)}` : ''}
                          {block.restSec ? ` · ${block.restSec}s rest` : ''}
                          {inSuperset ? ' · superset' : ''}
                        </p>
                      </div>
                    </div>
                    {exercise?.video ? (
                      <button
                        onClick={() => setVideoFor(block.exerciseId)}
                        className="inline-flex items-center gap-1 bg-gray-100 hover:bg-gray-200 text-[#111827] text-xs font-medium px-2.5 py-2 rounded-lg cursor-pointer shrink-0"
                      >
                        <Play className="w-3 h-3 fill-[#111827]" />
                        <span>Demo</span>
                      </button>
                    ) : (
                      <span className="text-[11px] text-gray-400 shrink-0">No demo video</span>
                    )}
                  </div>

                  {block.notes && (
                    <p className="text-xs text-gray-600 bg-gray-50 rounded-xl px-3 py-2 mb-3">{block.notes}</p>
                  )}

                  {/* Last time + suggestion */}
                  {(last || suggestion) && (
                    <div className="flex flex-wrap items-center gap-2 mb-3 text-xs">
                      {last && (
                        <span className="text-gray-500">
                          Last time <span className="font-semibold text-[#111827]">{formatPerformance(last)}</span>
                        </span>
                      )}
                      {!coachMode && suggestion && !allDone && (
                        <button
                          onClick={() => useSuggested(block, suggestion.kg)}
                          title={suggestion.reason}
                          className={`inline-flex items-center gap-1.5 font-semibold px-2.5 py-1 rounded-full cursor-pointer ${
                            suggestion.action === 'increase'
                              ? 'bg-[#FFC809] text-[#111827]'
                              : suggestion.action === 'reduce'
                              ? 'bg-[#FEE2E2] text-[#991B1B]'
                              : 'bg-[#F3F4F6] text-[#111827]'
                          }`}
                        >
                          {suggestion.action === 'increase' ? (
                            <TrendingUp className="w-3.5 h-3.5" />
                          ) : suggestion.action === 'reduce' ? (
                            <TrendingDown className="w-3.5 h-3.5" />
                          ) : (
                            <Minus className="w-3.5 h-3.5" />
                          )}
                          Use {formatWeight(suggestion.kg)}
                        </button>
                      )}
                      {!coachMode && suggestion && !allDone && <p className="basis-full text-[11px] text-gray-500">{suggestion.reason}</p>}
                    </div>
                  )}

                  {/* Sets */}
                  <div className={`grid ${target.kind === 'time' ? 'grid-cols-[2rem_1fr_1fr_1fr_2.75rem]' : 'grid-cols-[2rem_1fr_1fr_2.75rem]'} gap-2 items-center text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-1.5 px-0.5`}>
                    <span>Set</span>
                    <span className="text-center">Actual load ({WEIGHT_UNIT})</span>
                    <span className="text-center">Reps</span>
                    {target.kind === 'time' && <span className="text-center">{perSide ? 'Time / side' : 'Time / set'}</span>}
                    <span />
                  </div>
                  <div className="space-y-2">
                    {block.loggedSets.map((s) => {
                      const hasSideDuration = s.durationLeftSec != null || s.durationRightSec != null;
                      const showPerSideDuration = perSide || hasSideDuration;
                      const legacyTime = target.kind === 'time' && s.durationSec === undefined;
                      const actualReps = legacyTime ? null : s.reps;
                      const fullSpan = target.kind === 'time' ? 'col-span-5' : 'col-span-4';
                      return (
                      <div key={s.setNumber} className={`grid ${target.kind === 'time' ? 'grid-cols-[2rem_1fr_1fr_1fr_2.75rem]' : 'grid-cols-[2rem_1fr_1fr_2.75rem]'} gap-2 items-center`}>
                        <span className="text-sm font-semibold text-gray-500 tabular-nums text-center">{s.setNumber}</span>
                        <WeightInput
                          min={0}
                          step={0.5}
                          allowEmpty
                          kg={s.kg}
                          placeholder={block.loadKg ? String(roundLb(block.loadKg)) : 'BW'}
                          onChangeKg={(kg) => patchSet(block, s.setNumber, { kg })}
                          aria-label={`Set ${s.setNumber} weight`}
                          className={cellInput}
                        />
                        <input
                          type="number"
                          inputMode="numeric"
                          min={0}
                          value={actualReps ?? ''}
                          placeholder={target.kind === 'reps' && target.max ? String(target.max) : '–'}
                          onChange={(e) => patchReps(block, s, e.target.value === '' ? null : Math.max(0, Math.round(Number(e.target.value))))}
                          aria-label={`Set ${s.setNumber} reps`}
                          className={cellInput}
                        />
                        {target.kind === 'time' && (
                          showPerSideDuration ? (
                            <span className="text-center text-xs text-gray-500">Left / right below</span>
                          ) : (
                            <DurationInput
                              label={`Set ${s.setNumber} ${coachMode ? 'duration' : 'time'}`}
                              value={s.durationSec === undefined ? s.reps : s.durationSec}
                              onChange={durationSec => patchDuration(block, s, durationSec)}
                            />
                          )
                        )}
                        <button
                          onClick={() => toggleSet(block, s)}
                          aria-label={s.completed ? `Undo set ${s.setNumber}` : `Complete set ${s.setNumber}`}
                          aria-pressed={s.completed}
                          className={`w-11 h-11 rounded-xl flex items-center justify-center cursor-pointer transition-colors ${
                            s.completed ? 'bg-[#111827] text-[#FFC809]' : 'bg-white border-2 border-gray-200 text-gray-300 hover:border-[#111827]'
                          }`}
                        >
                          <Check className="w-5 h-5" />
                        </button>
                        {showPerSideDuration ? (
                          <div className={`${fullSpan} flex flex-wrap gap-2`}>
                            <DurationInput label={`Set ${s.setNumber} left duration`} value={s.durationLeftSec}
                              onChange={durationLeftSec => patchSideDuration(block, s, 'durationLeftSec', durationLeftSec)} />
                            <DurationInput label={`Set ${s.setNumber} right duration`} value={s.durationRightSec}
                              onChange={durationRightSec => patchSideDuration(block, s, 'durationRightSec', durationRightSec)} />
                          </div>
                        ) : target.kind !== 'time' ? (
                          <div className={`${fullSpan} flex flex-wrap gap-2`}>
                            <DurationInput label={`Set ${s.setNumber} duration`} value={s.durationSec}
                              onChange={durationSec => patchDuration(block, s, durationSec)} />
                          </div>
                        ) : null}
                        {s.completed && target.kind !== 'time' && isNewRecord(client, block.exerciseId, block.name, date, s.kg, s.reps) && (
                          <span className={`${fullSpan} -mt-1 justify-self-end inline-flex items-center gap-1 text-[11px] font-bold text-[#92400E] bg-[#FEF3C7] px-2 py-0.5 rounded-full`} role="status">
                            🏆 New PR — set {s.setNumber}
                          </span>
                        )}
                      </div>
                      );
                    })}
                  </div>

                  {/* Effort, pain, note */}
                  {anyDone && (
                    <div className="mt-4 pt-3 border-t border-gray-100">
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="text-xs font-semibold text-[#111827]">How hard was it? (RPE)</span>
                        <span className="text-[11px] text-gray-400">10 = nothing left</span>
                      </div>
                      <div className="grid grid-cols-5 gap-1.5 mb-3">
                        {[6, 7, 8, 9, 10].map((r) => (
                          <button
                            key={r}
                            onClick={() => patchBlock(block.id, { rpe: block.rpe === r ? undefined : r })}
                            aria-pressed={block.rpe === r}
                            className={`py-2 rounded-lg text-sm font-semibold tabular-nums cursor-pointer ${
                              block.rpe === r ? 'bg-[#111827] text-white' : 'bg-[#F3F4F6] text-[#111827]'
                            }`}
                          >
                            {r}
                          </button>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          onClick={() => patchBlock(block.id, { pain: !block.pain })}
                          aria-pressed={!!block.pain}
                          className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold cursor-pointer ${
                            block.pain ? 'bg-[#DC2626] text-white' : 'bg-[#F3F4F6] text-[#111827]'
                          }`}
                        >
                          <AlertTriangle className="w-3.5 h-3.5" /> {block.pain ? 'Pain reported' : coachMode ? 'Record reported pain' : 'I felt pain'}
                        </button>
                        <button
                          onClick={() => setNoteOpen(noteOpen === block.id ? null : block.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-[#F3F4F6] text-[#111827] cursor-pointer"
                        >
                          <MessageSquare className="w-3.5 h-3.5" /> {block.clientNote ? 'Edit note' : coachMode ? 'Record session note' : 'Note for coach'}
                        </button>
                      </div>
                      {(noteOpen === block.id || block.pain) && (
                        <textarea
                          value={block.clientNote ?? ''}
                          onChange={(e) => patchBlock(block.id, { clientNote: e.target.value })}
                          placeholder={block.pain ? 'Where and when did it hurt?' : 'Coach note'}
                          rows={2}
                          className="mt-2 w-full text-base bg-white border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:border-[#111827]"
                        />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Finish */}
          {workout.blocks.length > 0 && (
            <button
              onClick={openFinish}
              disabled={!coachMode && doneSets === 0 && workout.status !== 'completed'}
              className="mt-3 w-full bg-[#111827] disabled:bg-gray-300 text-white pf-glass-button text-sm font-semibold py-3.5 rounded-2xl cursor-pointer"
            >
              {workout.status === 'completed' ? 'Edit session results' : coachMode ? 'Mark workout complete' : doneSets === 0 ? 'Log at least one set to finish' : 'Finish workout'}
            </button>
          )}
        </>
      )}

      {/* Rest timer */}
      {rest && (
        <div className={`fixed left-1/2 -translate-x-1/2 bottom-24 z-40 w-[calc(100%-2rem)] max-w-sm bg-[#111827] text-white rounded-2xl shadow-xl px-4 py-3 flex items-center gap-3 ${wide ? 'md:bottom-6' : ''}`}>
          <Clock className="w-5 h-5 text-[#FFC809] shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-semibold tabular-nums">
              Rest {Math.floor(restLeft / 60)}:{String(restLeft % 60).padStart(2, '0')}
            </div>
            <div className="h-1 bg-white/20 rounded-full mt-1.5 overflow-hidden">
              <div className="h-full bg-[#FFC809]" style={{ width: `${(restLeft / rest.total) * 100}%` }} />
            </div>
          </div>
          <button onClick={() => setRest({ ...rest, endsAt: rest.endsAt + 15000, total: rest.total + 15 })} className="text-xs font-semibold px-2 py-1.5 rounded-lg bg-white/10 cursor-pointer">
            +15s
          </button>
          <button onClick={() => setRest(null)} className="text-xs font-semibold px-2 py-1.5 rounded-lg bg-white/10 cursor-pointer">
            Skip
          </button>
        </div>
      )}

      {/* Finish sheet */}
      {finishing && workout && (
        <div className="pf-sheet-overlay fixed inset-0 z-50 bg-black/50 flex items-end sm:items-center justify-center sm:p-4">
          <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl p-5 pf-bottom-sheet pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-bold text-[#111827]">{workout.status === 'completed' ? 'Edit session results' : coachMode ? 'Confirm workout completion' : 'Nice work 👏'}</h3>
              <button onClick={() => setFinishing(false)} aria-label="Close" className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-gray-400 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            {coachMode && doneSets === 0 && workout.status !== 'completed' && <p className="text-sm text-amber-800 mb-3">No sets are logged. Completing this session will not create any set results.</p>}
            <p className="text-sm font-semibold text-[#111827] mb-2">{coachMode ? 'Reported session RPE (optional)' : 'How hard was the whole session?'}</p>
            <div className="grid grid-cols-5 gap-1.5 mb-1">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((r) => (
                <button
                  key={r}
                  onClick={() => setSessionRpe(r)}
                  aria-pressed={sessionRpe === r}
                  className={`py-2.5 rounded-lg text-sm font-semibold tabular-nums cursor-pointer ${
                    sessionRpe === r ? 'bg-[#111827] text-white' : 'bg-[#F3F4F6] text-[#111827]'
                  }`}
                >
                  {r}
                </button>
              ))}
            </div>
            <div className="flex justify-between text-[11px] text-gray-400 mb-4">
              <span>Very easy</span>
              <span>Max effort</span>
            </div>
            <textarea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              aria-label="Session feedback"
              placeholder="Session feedback"
              rows={3}
              className="w-full text-base bg-white border border-gray-200 rounded-xl px-3 py-2 focus:outline-none focus:border-[#111827] mb-4"
            />
            <button onClick={finish} className="w-full bg-[#111827] text-white text-sm font-semibold py-3.5 rounded-2xl pf-glass-button cursor-pointer">
              {workout.status === 'completed' ? 'Save session results' : `Finish workout (${doneSets}/${totalSets} sets)`}
            </button>
          </div>
        </div>
      )}

      {/* Demo video */}
      {videoFor && (
        <div className="pf-sheet-overlay fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4" onClick={() => setVideoFor(null)}>
          <div className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl p-5 pf-bottom-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-bold text-[#111827]">{videoExercise?.name ?? 'Exercise'}</h3>
              <button onClick={() => setVideoFor(null)} aria-label="Close" className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-gray-400 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <ExerciseVideoPlayer video={videoExercise?.video} title={videoExercise?.name ?? 'Exercise'} className="w-full aspect-video mb-4" />
            {videoExercise && videoExercise.cues.length > 0 && (
              <ol className="space-y-2 mb-4">
                {videoExercise.cues.map((cue, idx) => (
                  <li key={idx} className="flex items-start gap-2 text-sm text-gray-700">
                    <span className="w-5 h-5 rounded-full bg-[#111827] text-[#FFC809] text-[11px] font-bold flex items-center justify-center shrink-0 mt-0.5">
                      {idx + 1}
                    </span>
                    <span>{cue}</span>
                  </li>
                ))}
              </ol>
            )}
            <button onClick={() => setVideoFor(null)} className="w-full bg-[#111827] text-white text-sm font-semibold py-3 rounded-xl cursor-pointer">
              Got it
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
