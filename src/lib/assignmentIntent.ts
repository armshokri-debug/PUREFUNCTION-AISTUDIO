import { programNumber, type AssignmentIntent, type AssignmentIntentReview, type ProgramDuration, type ProgramLibraryRow } from './trainerPrograms';
import { addDays, parseISODate } from './workouts';

export const assignmentWeekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const dayPattern = /\b(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:s)?\b/gi;
const numerals = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve';
const count = (value: string) => Number(value) || numerals.split('|').indexOf(value.toLowerCase()) + 1;
const clean = (value: string) => value.trim().replace(/^["“]|["”]$/g, '').trim();
const searchKey = (value: string) => clean(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const dayIndex = (value: string) => assignmentWeekdays.findIndex(day => day.toLowerCase() === value.slice(0, 3).toLowerCase());

export function isAssignmentDate(value: string): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    value >= '1900-01-01' && value <= '9998-01-01' && addDays(value, 0) === value;
}

function resolveDate(phrase: string, today: string): string | undefined {
  const lower = phrase.toLowerCase();
  if (isAssignmentDate(lower)) return lower;
  if (lower === 'today') return today;
  if (lower === 'tomorrow') return addDays(today, 1);
  const day = dayIndex(lower.replace(/^next /, ''));
  const todayIndex = (parseISODate(today).getDay() + 6) % 7;
  if (lower === 'next week') return addDays(today, 7 - todayIndex);
  if (day >= 0 && /^(?:next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)$/.test(lower)) {
    const ahead = (day - todayIndex + 7) % 7;
    return addDays(today, ahead || (lower.startsWith('next ') ? 7 : 0));
  }
  const relative = lower.match(new RegExp('^in (\\d+|' + numerals + ') (day|week)s?$'));
  if (!relative) return;
  const offset = count(relative[1]) * (relative[2] === 'week' ? 7 : 1);
  if (offset > 0 && offset <= 366) return addDays(today, offset);
}

export function parseAssignmentIntent(input: string, source: AssignmentIntent['source'], today: string): AssignmentIntentReview {
  const intent: AssignmentIntent = { source, programQuery: '', schedule: {} };
  const unresolved: string[] = [];
  const review: AssignmentIntentReview = { intent, unresolved, requiresTrainerReview: true };
  if (!isAssignmentDate(today) || !input.trim() || input.length > 600) {
    unresolved.push('Enter an assignment request of up to 600 characters.');
    return review;
  }
  let remaining = input.trim().replace(/[.!?]+$/, '').replace(/^(?:please\s+)?(?:assign|schedule)\s+(?:program\s+)?/i, '');
  // Quoted names may include words such as “for” or “on”.
  const names: string[] = [];
  remaining = remaining.replace(/["“]([^"”]+)["”]/g, (_, name: string) => {
    names.push(name);
    return '§' + (names.length - 1) + '§';
  });
  const restore = (value: string) => clean(value.replace(/§(\d+)§/g, (_, index: string) => names[Number(index)] ?? ''));
  const extract = (pattern: RegExp) => {
    const matches = [...remaining.matchAll(pattern)];
    remaining = remaining.replace(pattern, ' ');
    return matches;
  };
  const take = (pattern: RegExp) => extract(pattern).map(match => match[1].trim());

  const durations = extract(new RegExp('\\bfor\\s+(\\d+|' + numerals + ')\\s+(calendar\\s+months?|months?|weeks?)\\b', 'gi'));
  const durationValues: ProgramDuration[] = durations.map(match => ({
    value: count(match[1]), unit: /month/i.test(match[2]) ? 'months' : 'weeks',
  }));
  if (durations.length === 1 && durationValues[0].value >= 1 && durationValues[0].value <= (durationValues[0].unit === 'months' ? 12 : 52)) {
    intent.schedule.duration = durationValues[0];
  } else if (durations.length || /\bfor\s+-?\d[^ ]*\s+(?:calendar\s+)?(?:months?|weeks?)\b/i.test(remaining)) {
    intent.invalidDuration = true;
    unresolved.push('Choose one valid duration in fixed weeks or calendar months.');
  }

  const frequencies = take(new RegExp('\\b(\\d+|' + numerals + ')\\s*(?:sessions?(?:\\s+per\\s+week|\\s+a\\s+week|\\s*/\\s*week)|(?:times?|x)\\s*(?:per\\s+week|a\\s+week|weekly|/\\s*week))\\b', 'gi')).map(count);
  if (frequencies.length === 1 && frequencies[0] >= 1 && frequencies[0] <= 7) intent.frequency = frequencies[0];
  else if (frequencies.length) {
    intent.chooseDays = true;
    unresolved.push('Choose one weekly frequency between one and seven.');
  }

  const datePhrase = '(\\d{4}-\\d{2}-\\d{2}|today|tomorrow|next week|(?:next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in (?:\\d+|' + numerals + ') (?:days?|weeks?))';
  const starts = take(new RegExp('\\b(?:start(?:ing)?(?:\\s+on)?|from)\\s+' + datePhrase + '\\b', 'gi'));
  starts.push(...take(new RegExp('\\b(on\\s+\\d{4}-\\d{2}-\\d{2}|today|tomorrow|next week|next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in (?:\\d+|' + numerals + ') (?:days?|weeks?))\\b', 'gi')).map(value => value.replace(/^on\s+/i, '')));
  if (starts.length === 1) intent.schedule.start = resolveDate(starts[0], today);
  if ((starts.length > 0 && !intent.schedule.start) || /\bstart(?:ing)?\s+on\s+/i.test(remaining)) {
    intent.invalidStart = true;
    unresolved.push('Choose one valid start date.');
  }

  const trainingDays = take(/\b(?:on|every)\s+((?:(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:s)?\b(?:\s*(?:,|\/|&|\band\b)\s*)?)+)/gi);
  if (trainingDays.length === 1) {
    const days = [...trainingDays[0].matchAll(dayPattern)].map(match => dayIndex(match[1]));
    if (new Set(days).size === days.length && (!intent.frequency || intent.frequency === days.length) && !intent.chooseDays) {
      intent.schedule.weekdays = days.sort((a, b) => a-b);
    } else {
      intent.chooseDays = true;
      intent.conflictingDays = true;
    }
  } else if (trainingDays.length > 1) {
    intent.chooseDays = true;
    intent.conflictingDays = true;
  } else if (intent.frequency) intent.chooseDays = true;
  const negation = /\b(?:except|instead of|not)\b/i.test(remaining);
  const alternatives = /\bor\b/i.test(remaining);
  if (negation || (alternatives && trainingDays.length > 0)) {
    delete intent.schedule.weekdays;
    intent.chooseDays = true;
    intent.conflictingDays = true;
  }
  if ((alternatives || negation) && starts.length) {
    delete intent.schedule.start;
    intent.invalidStart = true;
    if (!unresolved.includes('Choose one valid start date.')) unresolved.push('Choose one valid start date.');
  }
  if ((alternatives || negation) && durations.length) {
    delete intent.schedule.duration;
    intent.invalidDuration = true;
    if (!unresolved.includes('Choose one valid duration in fixed weeks or calendar months.')) {
      unresolved.push('Choose one valid duration in fixed weeks or calendar months.');
    }
  }
  if (intent.chooseDays) unresolved.push('Select the training days and confirm the weekly frequency.');

  const parts = remaining.trim().split(/\s+to\s+/i);
  if (parts.length === 1) parts.splice(0, 1, ...remaining.trim().split(/\s+for\s+/i));
  intent.programQuery = parts[0] ? restore(parts[0].replace(/[,;]+$/, '')) : '';
  if (parts.length === 2) intent.clientQuery = restore(parts[1].replace(/[,;]+$/, ''));
  if (parts.length > 2) unresolved.push('Select the intended client explicitly.');
  return review;
}

export function resolveProgramQuery(query: string, rows: ProgramLibraryRow[]): ProgramLibraryRow[] {
  const key = searchKey(query);
  const numeric = key.match(/^p\s*f[\s-]*([\d\s]+)$/);
  if (numeric) return rows.filter(row => row.number === Number(numeric[1].replace(/\s/g, '')));
  const spoken = key.match(/^p\s*f[\s-]+((?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\s*)+)$/);
  if (spoken) {
    const digits = ['zero', ...numerals.split('|').slice(0, 9)];
    const number = Number(spoken[1].trim().split(/\s+/).map(digit => digit === 'oh' ? 0 : digits.indexOf(digit)).join(''));
    return rows.filter(row => row.number === number);
  }
  return matchAssignmentNames(key, rows, row => row.data.name);
}

export function matchAssignmentNames<T>(query: string, items: T[], name: (item: T) => string): T[] {
  const key = searchKey(query);
  if (!key) return [];
  const exact = items.filter(item => searchKey(name(item)) === key);
  return exact.length ? exact : items.filter(item => searchKey(name(item)).includes(key));
}

export function assignmentProgramLabel(row: ProgramLibraryRow): string {
  return programNumber(row.number) + ' · ' + row.data.name;
}
