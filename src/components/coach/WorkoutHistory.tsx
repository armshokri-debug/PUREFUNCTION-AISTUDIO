import React, { useState } from 'react';
import { AthleteAnalytics } from '../AthleteAnalytics';
import { ClientProfile, Workout } from '../../types';
import { effectiveStatus, formatDate, hasSetDuration, parseReps, todayISO } from '../../lib/workouts';
import { formatWeight } from '../../lib/units';
import { CoachAttributionText, useWorkoutCoachLabels } from '../WorkoutCoachAttribution';

const STATUS: Record<string, string> = {
  completed: 'bg-green-50 text-green-700',
  missed: 'bg-red-50 text-red-700',
  skipped: 'bg-gray-100 text-gray-500',
  planned: 'bg-gray-100 text-gray-500',
  'in-progress': 'bg-amber-50 text-amber-800'
};

/** Past sessions with what the client actually logged. */
export const WorkoutHistory: React.FC<{ client: ClientProfile }> = ({ client }) => {
  return <AthleteAnalytics key={client.id} workouts={client.workouts ?? []} coach
    history={(workouts, exercise) => <HistorySessions clientId={client.id} workouts={workouts} exercise={exercise} />} />;
};

function HistorySessions({ clientId, workouts, exercise }: { clientId: string; workouts: Workout[]; exercise?: string }) {
  const [limit,setLimit]=useState(10);
  const today = todayISO();
  const past = [...workouts].sort((a, b) => b.date.localeCompare(a.date));
  const labels = useWorkoutCoachLabels(clientId,past.slice(0,Math.min(limit,100)));
  if (!past.length) {
    return <div className="bg-white rounded-[28px] border border-gray-100 p-6 text-sm text-gray-500">No sessions yet.</div>;
  }
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-bold">Workout history</h3>
      {past.slice(0, limit).map((w) => {
        const st = effectiveStatus(w, today);
        return (
          <details key={w.id} className="pf-surface p-3 sm:p-4">
            <summary className="flex flex-wrap items-center justify-between gap-2 min-h-[44px] cursor-pointer">
              <div>
                <div className="text-sm font-bold text-[#111827]">{formatDate(w.date, { weekday: true })}</div>
                <div className="text-xs text-gray-500">{w.title || w.focus} · {w.blocks.length} exercises</div>
                <CoachAttributionText labels={labels.get(w.id)} coach completed={w.status === 'completed'} />
              </div>
              <div className="flex items-center gap-2">
                {w.sessionRpe != null && <span className="text-xs text-gray-500">RPE {w.sessionRpe}</span>}
                <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full capitalize ${STATUS[st] ?? STATUS.planned}`}>{st.replace('-', ' ')}</span>
              </div>
            </summary>
            <ul className="divide-y divide-gray-100 mt-2">
              {w.blocks.filter(b => !exercise || b.exerciseId === exercise).map((b) => {
                const done = b.loggedSets.filter((s) => s.completed || s.reps != null || hasSetDuration(s));
                return (
                  <li key={b.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                    <span className="text-[#111827] truncate">{b.name}</span>
                    <span className="text-xs text-gray-500 tabular-nums text-right">
                      {done.length
                        ? done.map((s) => [
                            s.kg == null ? null : s.kg === 0 ? 'BW' : formatWeight(s.kg),
                            parseReps(b.reps).kind === 'time' && s.durationSec === undefined
                              ? (s.reps == null ? null : `${s.reps}s`) : (s.reps == null ? null : `${s.reps} reps`),
                            s.durationSec == null ? null : `${s.durationSec}s`,
                            s.durationLeftSec == null ? null : `L ${s.durationLeftSec}s`,
                            s.durationRightSec == null ? null : `R ${s.durationRightSec}s`,
                          ].filter(Boolean).join(' · ')).join(' / ')
                        : `${b.sets} × ${b.reps} planned`}
                    </span>
                  </li>
                );
              })}
            </ul>
            {w.clientFeedback && <p className="text-xs text-gray-500 mt-2">Client: “{w.clientFeedback}”</p>}
          </details>
        );
      })}
      {past.length>limit&&<button type="button" className="min-h-[44px] px-4 rounded-full border border-gray-200 text-sm font-semibold bg-white" onClick={()=>setLimit(n=>n+10)}>Show more sessions ({past.length-limit})</button>}
    </div>
  );
};
