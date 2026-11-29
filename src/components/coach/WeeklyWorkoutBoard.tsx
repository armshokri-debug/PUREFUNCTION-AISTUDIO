import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, Copy, Grip, MoveRight, X } from 'lucide-react';
import type { ClientProfile } from '../../types';
import {
  dayShort, effectiveStatus, formatDate, hasResults, workoutExerciseGroups, parseISODate,
  type WorkoutTransferMode, type WorkoutTransferStatus, workoutOn
} from '../../lib/workouts';
import { formatWeight } from '../../lib/units';

const MIME = 'application/x-purefunction-weekly-workout';
type Clipboard = { fromDate: string; mode: WorkoutTransferMode };
type PendingReplace = Clipboard & { toDate: string };

interface WeeklyWorkoutBoardProps {
  client: ClientProfile;
  days: string[];
  selectedDate: string;
  today: string;
  onSelectDate: (date: string) => void;
  onTransfer: (
    sourceDate: string,
    targetDate: string,
    mode: WorkoutTransferMode,
    replaceExisting?: boolean
  ) => WorkoutTransferStatus;
}

/** Coach-only, seven-day overview. Desktop shows the entire week; touch devices
 * swipe the horizontally scrolling row. Day editing stays in the existing builder. */
export const WeeklyWorkoutBoard: React.FC<WeeklyWorkoutBoardProps> = ({
  client, days, selectedDate, today, onSelectDate, onTransfer
}) => {
  const [showNotes,setShowNotes]=useState(false);
  const [clipboard, setClipboard] = useState<Clipboard | null>(null);
  const [replace, setReplace] = useState<PendingReplace | null>(null);
  const [hoverDate, setHoverDate] = useState<string | null>(null);

  useEffect(() => {
    setShowNotes(false);
    setClipboard(null);
    setReplace(null);
    setHoverDate(null);
  }, [client.id]);

  const attempt = (fromDate: string, toDate: string, mode: WorkoutTransferMode, confirm = false) => {
    const result = onTransfer(fromDate, toDate, mode, confirm);
    if (result === 'destination-occupied') {
      setReplace({ fromDate, toDate, mode });
    } else if (result === 'done') {
      setClipboard(null);
      setReplace(null);
      onSelectDate(toDate);
    } else {
      setReplace(null);
    }
  };

  return (
    <section aria-label="Weekly workout overview" className="mb-3">
      <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
        <div>
          <h2 className="text-sm font-bold text-[#111827]">Weekly workout calendar</h2>
        </div>
        <button type="button" aria-pressed={showNotes} onClick={()=>setShowNotes(v=>!v)} className="min-h-[44px] rounded-full border border-gray-200 bg-white px-3 text-xs font-semibold cursor-pointer">{showNotes?"Hide notes":"Show notes"}</button>
        {clipboard && (
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs font-semibold rounded-xl bg-[#FFF4CF] px-3 py-2 text-[#92400E]">
            <span>{clipboard.mode === 'copy' ? 'Copy' : 'Move'} {formatDate(clipboard.fromDate, { weekday: true })} → choose Paste here</span>
            <button type="button" onClick={() => setClipboard(null)} aria-label="Cancel workout transfer"
              className="inline-flex items-center gap-1 underline min-h-[30px]">
              <X className="w-3.5 h-3.5" /> Cancel
            </button>
          </div>
        )}
      </div>
      <p className="text-[11px] text-gray-500 mb-1 xl:hidden">Swipe for more days.</p>
      <div role="region" tabIndex={0} aria-label="Scroll the full seven-day workout calendar"
        className="overflow-x-auto overscroll-x-contain pb-2 rounded-2xl">
        <div className="grid grid-cols-7 gap-1.5 min-w-[980px] xl:min-w-0 items-start">
          {days.map((date) => {
            const workout = workoutOn(client, date);
            const groups = workout ? workoutExerciseGroups(workout.blocks) : [];
            const status = workout ? effectiveStatus(workout) : null;
            const logged = Boolean(workout && hasResults(workout));
            const movingBlocked = Boolean(workout && (logged || workout.status !== 'planned'));
            const selected = date === selectedDate;
            const isToday = date === today;
            const hovered = date === hoverDate;
            const shortDate = `${dayShort(date)} ${formatDate(date)}`;
            return (
              <article key={date}
                aria-label={`${formatDate(date, { weekday: true })} workout`}
                data-day-date={date}
                data-day-selected={selected}
                data-day-today={isToday}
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
                className={`pf-day-card min-w-0 rounded-2xl border p-2 flex flex-col cursor-pointer transition-colors ${isToday ? 'bg-[#FFF4CF]' : 'bg-white'} ${hovered ? 'ring-2 ring-[#FFC809] border-[#FFC809]' : selected ? 'border-[#111827] ring-1 ring-inset ring-[#111827] shadow-sm' : isToday ? 'border-[#D97706]' : 'border-gray-200 hover:border-gray-400'}`}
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
                <div className="flex items-center justify-between gap-1 mt-1 mb-1">
                  <span className="text-[10px] font-semibold text-gray-500">{workout ? status : 'Rest day'}</span>
                  {workout && !movingBlocked && <Grip className="w-3.5 h-3.5 text-gray-400" aria-label="Drag workout to another day" />}
                </div>
                {workout ? (
                  <>
                    <div className="text-xs font-bold text-[#111827] leading-snug break-words mb-1">{workout.title || 'Workout'}</div>
                    {workout.focus && <div className="text-[11px] text-gray-500 mb-2 break-words">{workout.focus}</div>}
                    <div className="space-y-1">
                      {workout.blocks.map((block, i) => {
                        const group = groups[i];
                        return (
                        <div key={block.id} data-weekly-exercise={group.label}
                          data-superset-member={group.inSuperset ? group.groupLabel : undefined}
                          className={`rounded-lg bg-[#F7F8FA] px-1.5 py-1.5 min-w-0 ${group.inSuperset ? 'border-l-2 border-[#FFC809]' : ''}`}>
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
                          {showNotes && block.notes && <p className="text-[10px] text-gray-600 mt-0.5 break-words">{block.notes}</p>}
                        </div>
                        );
                      })}
                      {workout.blocks.length === 0 && <p className="text-xs text-gray-400">No exercises yet</p>}
                    </div>
                  </>
                ) : <p className="pf-compact-rest text-xs text-gray-500 pt-1 pb-2">No workout planned</p>}
                {(workout || (clipboard && clipboard.fromDate !== date)) && (
                <div className="mt-2 pt-1.5 border-t border-gray-100 space-y-1.5">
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
    </section>
  );
};
