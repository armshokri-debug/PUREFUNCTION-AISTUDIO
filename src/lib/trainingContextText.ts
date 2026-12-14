import type { TrainingContext } from './trainerPrograms';

export type TrainingContextField = 'goals' | 'limitations';

export function trainingContextText(data: TrainingContext, field: TrainingContextField): string {
  return field === 'goals'
    ? data.goalsText ?? data.goals.map(goal => goal.label).join('\n\n')
    : data.limitationsText ?? data.limitations.map(limit => limit.value).join('\n\n');
}

function retainedEntries<T>(entries: T[], value: (entry: T) => string, text: string): T[] {
  // Match complete existing lines, including entries that already span lines.
  // Each occurrence can retain at most one record's planning metadata.
  const remaining = new Map<string, number>();
  return entries.filter(entry => {
    const label = value(entry);
    if (!remaining.has(label)) {
      let count = 0;
      let start = 0;
      while (start < text.length && label) {
        const index = text.indexOf(label, start);
        if (index < 0) break;
        const after = index + label.length;
        if ((index === 0 || text[index - 1] === '\n') && (after === text.length || text[after] === '\n')) count++;
        start = after;
      }
      remaining.set(label, count);
    }
    const left = remaining.get(label) ?? 0;
    if (!left) return false;
    remaining.set(label, left - 1);
    return true;
  });
}

export function editTrainingContext(base: TrainingContext, field: TrainingContextField, text: string): TrainingContext {
  if (trainingContextText(base, field) === text) return base;
  if (field === 'goals') {
    const goals = retainedEntries(base.goals, goal => goal.label, text);
    return { ...base, goals, goalsText: trainingContextText({ goals, limitations: [] }, field) === text ? undefined : text };
  }
  const limitations = retainedEntries(base.limitations, limit => limit.value, text);
  return { ...base, limitations, limitationsText: trainingContextText({ goals: [], limitations }, field) === text ? undefined : text };
}

export function trainingContextFits(data: TrainingContext): boolean {
  // Match the existing RPC budget for jsonb::text, including separator spaces.
  const json = JSON.stringify(data).replace(/"(?:[^"\\]|\\.)*"|[:,]/g, token => token.length === 1 ? token + ' ' : token);
  return ![data.goalsText, data.limitationsText].some(value => value?.includes('\0')) && new TextEncoder().encode(json).length <= 40_000;
}
