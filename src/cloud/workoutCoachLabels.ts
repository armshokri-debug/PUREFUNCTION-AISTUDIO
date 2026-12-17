import type { SupabaseClient } from '@supabase/supabase-js';

export interface WorkoutCoachLabels {
  id: string;
  createdBy: string | null;
  updatedBy: string | null;
  completedBy: string | null;
}

/** Display labels are deliberately outside the mutable workout document. */
export function safeCoachFirstName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || /[@:/\u0000-\u001f\u007f0-9]/u.test(value)) return null;
  const name = value.trim().split(/\s+/u)[0];
  return name.length <= 60 ? name : null;
}

export async function fetchWorkoutCoachLabels(
  client: SupabaseClient, clientId: string, workoutIds: readonly string[]
): Promise<WorkoutCoachLabels[]> {
  const ids = [...new Set(workoutIds)];
  if (!clientId || !ids.length || ids.length > 100) return [];
  const { data, error } = await client.rpc('pf_workout_coach_labels', {
    p_client: clientId, p_workouts: ids
  });
  // Old schema/rollback and permission loss never disrupt workout loading.
  if (error || !Array.isArray(data)) return [];
  const seen = new Set<string>();
  const allowed = new Set(ids);
  const rows: WorkoutCoachLabels[] = [];
  for (const row of data) {
    if (!row || typeof row.id !== 'string' || !allowed.has(row.id) || seen.has(row.id) ||
        Object.keys(row).some(key => !['id','createdBy','updatedBy','completedBy'].includes(key))) return [];
    seen.add(row.id);
    rows.push({ id: row.id, createdBy: safeCoachFirstName(row.createdBy),
      updatedBy: safeCoachFirstName(row.updatedBy), completedBy: safeCoachFirstName(row.completedBy) });
  }
  return rows;
}
