import { parseAssignmentIntent } from './assignmentIntent';
import type { AssignmentIntent, AssignmentIntentReview } from './trainerPrograms';

type ScheduleSignals = Readonly<{
  frequency?: number;
  duration?: Readonly<{ value: number; unit: 'weeks' | 'months' }>;
}>;

// The app ships without a provider. Implementations must run on-device. Only
// numeric scheduling signals and a fixed unit cross this adapter boundary.
export interface AssignmentAssistantProvider {
  readonly onDevice: true;
  suggestWeekdays(signals: ScheduleSignals, signal: AbortSignal): Promise<unknown>;
}

function readWeekdays(result: unknown, frequency: number): number[] | undefined {
  if (typeof result !== 'object' || result === null || Array.isArray(result) ||
    Object.keys(result).length !== 1 || !Object.hasOwn(result, 'weekdays')) return;
  const days = (result as Record<string, unknown>).weekdays;
  if (!Array.isArray(days) || days.length !== frequency) return;
  const values: unknown[] = Array.from(days);
  const valid = values.filter((day): day is number =>
    typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6);
  if (valid.length !== frequency || new Set(valid).size !== frequency) return;
  return valid.sort((a, b) => a-b);
}

export async function interpretAssignment(input: string, source: AssignmentIntent['source'], today: string,
  signal: AbortSignal, provider?: AssignmentAssistantProvider): Promise<AssignmentIntentReview> {
  signal.throwIfAborted();
  const review = parseAssignmentIntent(input, source, today);
  const { frequency, schedule } = review.intent;
  if (provider?.onDevice !== true || !frequency || schedule.weekdays?.length ||
    review.intent.conflictingDays) return review;

  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const signals: ScheduleSignals = Object.freeze({
      frequency,
      duration: schedule.duration && Object.freeze({ ...schedule.duration }),
    });
    const response = await new Promise<unknown>((resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      void Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return provider.suggestWeekdays(signals, controller.signal);
      }).then(resolve, reject);
    });
    signal.throwIfAborted();
    const weekdays = readWeekdays(response, frequency);
    return weekdays ? { ...review, suggestedWeekdays: weekdays } : review;
  } catch {
    signal.throwIfAborted();
    return review;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
