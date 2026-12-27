import { BODY_PARTS, EQUIPMENT, PATTERNS, type Exercise } from '../types';
import { customExercise, type CustomExerciseClassification } from './workouts';

export const exerciseKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');

export function resolveExercise(rows: Exercise[], owner: string | undefined, name: string,
  fields: CustomExerciseClassification, editId?: string) {
  const draft = customExercise(name, fields);
  const owned = (e: Exercise) => !!e.isCustom && (owner ? e.ownerId === owner || !e.ownerId : !e.ownerId);
  const previous = rows.find(e => e.id === editId);
  if (editId && (!previous || !owned(previous))) throw Error('Only the owner can edit this exercise.');
  const matches = rows.filter(e => e.id !== editId && exerciseKey(e.name) === exerciseKey(name) && owned(e));
  if (matches.length > 1 || (editId && matches.length)) throw Error('Duplicate name. Choose a different exercise name.');
  const match = matches[0];
  if (match) {
    for (const key of ['pattern', 'bodyPart', 'equipment'] as const) {
      if (fields[key] && fields[key] !== match[key]) throw Error('Classification differs. Review the existing exercise in Library.');
    }
    return { existing: true, exercise: match };
  }
  if (!fields.pattern || !PATTERNS.includes(fields.pattern)) throw Error('Choose a movement pattern.');
  if (!BODY_PARTS.includes(draft.bodyPart) || !EQUIPMENT.includes(draft.equipment)) throw Error('Check body part and equipment.');
  return { existing: false, exercise: { ...draft, id: editId ?? draft.id } };
}

// Same owner/name races meet at the existing primary key. Never upsert a creation.
export async function libraryId(owner: string | undefined, name: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([owner ?? 'demo', exerciseKey(name)]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return 'ex-custom-' + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
}
