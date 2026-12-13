import type { TrainingContext } from '../lib/trainerPrograms';
import { DRAFT_MAX_AGE_MS, DRAFT_MAX_BYTES } from './draftRecovery';

export type TrainingContextDraft = { base: TrainingContext; version: number; data: TrainingContext };
export type SavedTrainingContextDraft = { key: string; raw: string; draft: TrainingContextDraft };

const namespace = (actor: string, client: string) =>
  'pf.training-context-draft.v1.' + encodeURIComponent(actor) + ':' + encodeURIComponent(client) + ':';

export function trainingContextDraftKey(actor: string, client: string): string {
  return namespace(actor, client) + crypto.randomUUID();
}

function isContext(value: unknown): value is TrainingContext {
  if (!value || typeof value !== 'object') return false;
  const data = value as TrainingContext;
  return Array.isArray(data.goals) && data.goals.every(g => g && typeof g.label === 'string' && Array.isArray(g.patterns)) &&
    Array.isArray(data.limitations) && data.limitations.every(l => l && typeof l.value === 'string') &&
    (data.goalsText === undefined || typeof data.goalsText === 'string') &&
    (data.limitationsText === undefined || typeof data.limitationsText === 'string');
}

export function readTrainingContextDrafts(actor: string, client: string): SavedTrainingContextDraft[] {
  try {
    const prefix = namespace(actor, client);
    const drafts: (SavedTrainingContextDraft & { savedAt: number })[] = [];
    const keys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index));
    for (const key of keys) {
      if (!key?.startsWith(prefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw || raw.length > DRAFT_MAX_BYTES) continue;
      try {
        const { savedAt, draft } = JSON.parse(raw) ?? {};
        if (!Number.isFinite(savedAt) || savedAt > Date.now() || !draft ||
          !Number.isSafeInteger(draft.version) || draft.version < 0 || !isContext(draft.base) || !isContext(draft.data)) continue;
        if (Date.now() - savedAt > DRAFT_MAX_AGE_MS) {
          forgetTrainingContextDraft({ key, raw, draft });
          continue;
        }
        drafts.push({ key, raw, draft, savedAt });
      } catch { /* Keep unreadable data rather than deleting it. */ }
    }
    return drafts.sort((a, b) => b.savedAt - a.savedAt);
  } catch { return []; }
}

export function writeTrainingContextDraft(key: string, draft: TrainingContextDraft): SavedTrainingContextDraft | undefined {
  try {
    const raw = JSON.stringify({ savedAt: Date.now(), draft });
    if (raw.length > DRAFT_MAX_BYTES) return;
    localStorage.setItem(key, raw);
    return { key, raw, draft };
  } catch { return; }
}

export function forgetTrainingContextDraft({ key, raw }: SavedTrainingContextDraft) {
  try {
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  } catch { /* A failed cleanup never invalidates a confirmed cloud save. */ }
}
