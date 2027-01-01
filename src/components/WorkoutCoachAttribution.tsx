import { useEffect, useState } from 'react';
import type { Workout } from '../types';
import { useSession } from '../cloud/Session';
import { supabase } from '../cloud/supabase';
import { subscribeWorkspaceChanges } from '../cloud/liveSync';
import { fetchWorkoutCoachLabels, safeCoachFirstName, type WorkoutCoachLabels } from '../cloud/workoutCoachLabels';

/** One bounded scoped lookup per visible page; never caches across accounts. */
export function useWorkoutCoachLabels(clientId: string, workouts: readonly Workout[]) {
  const { profile, status } = useSession();
  const actor = status === 'ready' ? profile?.id : undefined;
  const idKey = JSON.stringify([...new Set(workouts.map(w => w.id))].sort());
  const stateKey = JSON.stringify(workouts.map(w => [w.id,w.status,w.completedAt]));
  const firstNameOnly = profile?.role !== 'coach';
  const scope = JSON.stringify([actor,clientId,idKey,stateKey,firstNameOnly]);
  const [epoch,setEpoch] = useState(0);
  const [snapshot,setSnapshot] = useState<{ scope: string; epoch: number; rows: WorkoutCoachLabels[] }>();
  useEffect(() => {
    if (!actor) return;
    const refresh = () => setEpoch(value => value + 1);
    const unsubscribe = subscribeWorkspaceChanges(actor, change => {
      if (change.clientId === clientId && ['workouts','coach_client_assignments','clients'].includes(change.table)) refresh();
    });
    window.addEventListener('focus',refresh);
    window.addEventListener('online',refresh);
    return () => {
      unsubscribe();
      window.removeEventListener('focus',refresh);
      window.removeEventListener('online',refresh);
    };
  },[actor,clientId]);
  useEffect(() => {
    if (!supabase || !actor) return;
    let active = true;
    const sb = supabase;
    void (async () => {
      const ids = JSON.parse(idKey) as string[];
      const rows: WorkoutCoachLabels[] = [];
      for (let offset=0; active && offset<ids.length; offset+=100) {
        rows.push(...await fetchWorkoutCoachLabels(sb,clientId,ids.slice(offset,offset+100),firstNameOnly));
      }
      if (active) setSnapshot({scope,epoch,rows});
    })().catch(() => { if (active) setSnapshot({scope,epoch,rows:[]}); });
    return () => { active = false; };
  },[actor,clientId,idKey,scope,epoch,firstNameOnly]);
  return snapshot?.scope === scope && snapshot.epoch === epoch
    ? new Map(snapshot.rows.map(row => [row.id,row])) : new Map<string,WorkoutCoachLabels>();
}

export function CoachAttributionText({ labels, coach = false, completed = false }: {
  labels?: WorkoutCoachLabels; coach?: boolean; completed?: boolean;
}) {
  if (!labels) return null;
  const created = coach ? labels.createdBy : safeCoachFirstName(labels.createdBy);
  const completedBy = coach ? labels.completedBy : safeCoachFirstName(labels.completedBy);
  const parts = [
    created && 'Workout created by ' + created,
    coach && labels.updatedBy && labels.updatedBy !== labels.createdBy && 'Last edited by ' + labels.updatedBy,
    completed && completedBy && 'Completed by ' + completedBy
  ].filter(Boolean);
  return parts.length ? <p className="text-xs text-gray-600 break-words mt-1" aria-label="Workout coach attribution">{parts.join(' · ')}</p> : null;
}

/** Compact name for one day on the coach's weekly calendar. */
export function DayCoachName({ labels }: { labels?: WorkoutCoachLabels }) {
  // No row means the lookup is loading or unavailable, so claim nothing.
  if (!labels) return null;
  return <p className="text-[11px] text-gray-600 break-words mb-1" aria-label="Day coach">
    {labels.createdBy ? 'Created by ' + labels.createdBy : 'Coach name not set'}
    {labels.createdBy && labels.updatedBy && labels.updatedBy !== labels.createdBy && ' · Edited by ' + labels.updatedBy}
  </p>;
}

export function WorkoutCoachAttribution({ clientId, workout, coach = false }: {
  clientId: string; workout: Workout; coach?: boolean;
}) {
  const labels = useWorkoutCoachLabels(clientId,[workout]);
  return <CoachAttributionText labels={labels.get(workout.id)} coach={coach} completed={workout.status === 'completed'} />;
}
