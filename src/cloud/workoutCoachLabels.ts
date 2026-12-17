import type { SupabaseClient } from '@supabase/supabase-js';

export interface WorkoutCoachLabels {
  id: string;
  createdBy: string | null;
  updatedBy: string | null;
  completedBy: string | null;
}

/** Display labels are deliberately outside the mutable workout document. */
export function safeCoachDisplayName(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || /[@:/\u0000-\u001f\u007f0-9]/u.test(value)) return null;
  const name = value.trim();
  return name.length <= 120 ? name : null;
}

export function safeCoachFirstName(value: unknown): string | null {
  const name = safeCoachDisplayName(value)?.split(/\s+/u)[0];
  return name && name.length <= 60 ? name : null;
}

export async function fetchWorkoutCoachLabels(
  client: SupabaseClient, clientId: string, workoutIds: readonly string[], firstNameOnly = true
): Promise<WorkoutCoachLabels[]> {
  const ids = [...new Set(workoutIds)];
  if (!clientId || !ids.length || ids.length > 100) return [];
  const { data, error } = await client.rpc('pf_workout_coach_labels', {
    p_client: clientId, p_workouts: ids
  });
  // Old schema/rollback and permission loss never disrupt workout loading.
  if (error || !Array.isArray(data)) return [];
  const safeName = firstNameOnly ? safeCoachFirstName : safeCoachDisplayName;
  const seen = new Set<string>();
  const allowed = new Set(ids);
  const rows: WorkoutCoachLabels[] = [];
  for (const row of data) {
    if (!row || typeof row.id !== 'string' || !allowed.has(row.id) || seen.has(row.id) ||
        Object.keys(row).some(key => !['id','createdBy','updatedBy','completedBy'].includes(key))) return [];
    seen.add(row.id);
    rows.push({ id: row.id, createdBy: safeName(row.createdBy),
      updatedBy: safeName(row.updatedBy), completedBy: safeName(row.completedBy) });
  }
  return rows;
}
