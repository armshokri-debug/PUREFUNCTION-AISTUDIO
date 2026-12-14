import { useId, useMemo, useState, type ReactNode } from 'react';
import type { Workout } from '../types';
import { analyticsExercises, comparisonRanges, summarizeTraining, workoutsInRange, type DateRange, type ExerciseMetric } from '../lib/athleteAnalytics';
import { formatWeight, roundLb } from '../lib/units';
import { addDays, formatDate, todayISO } from '../lib/workouts';
import { LineChart } from './LineChart';

const fieldClass = 'block w-full min-w-0 min-h-[44px] bg-white rounded-xl border border-gray-200 px-2 text-base';
const metricLabels: Record<ExerciseMetric, [string, string]> = {
  loadKg: ['Heaviest recorded set', 'lb'],
  estimateKg: ['Estimated 1RM (1–10 reps)', 'lb'],
  reps: ['Most repetitions in a set', 'reps'],
  volumeKg: ['Daily recorded load × reps', 'lb·reps'],
  seconds: ['Longest recorded duration', 's'],
  leftSeconds: ['Longest recorded left-side duration', 's'],
  rightSeconds: ['Longest recorded right-side duration', 's']
};
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const volume = (kg: number | null) => kg === null ? '—' : number.format(roundLb(kg)) + ' lb·reps';
const adherenceText = (completed: number, due: number) => due ? Math.round(completed / due * 100) + '%' : '—';

interface Props {
  workouts: readonly Workout[];
  coach?: boolean;
  history?: (workouts: Workout[], exercise?: string) => ReactNode;
}

export function AthleteAnalytics({ workouts, coach, history }: Props) {
  const titleId = useId();
  const today = todayISO();
  const [rangeChoice, setRangeChoice] = useState(history ? 'all' : '28');
  const [from, setFrom] = useState(() => addDays(today, -27));
  const [to, setTo] = useState(today);
  const [exercise, setExercise] = useState('');
  const [selectedMetric, setMetric] = useState<ExerciseMetric>('loadKg');
  const options = useMemo(() => analyticsExercises(workouts), [workouts]);
  const exerciseId = options.some(option => option.id === exercise) ? exercise : undefined;
  const range = useMemo<DateRange>(() => rangeChoice === 'custom' ? { from, to } :
    { from: rangeChoice === 'all' ? undefined : addDays(today, 1 - Number(rangeChoice)), to: today },
  [rangeChoice, from, to, today]);
  const invalid = rangeChoice === 'custom' && (!from || !to || from > to);
  const stats = useMemo(() => summarizeTraining(workouts, range, today, exerciseId), [workouts, range, today, exerciseId]);
  const comparisons = useMemo(() => invalid ? [] : (['week', 'month'] as const).map(period => {
    const dates = comparisonRanges(range.to < today ? range.to : today, period);
    return { period, dates, current: summarizeTraining(workouts, dates.current, today, exerciseId),
      previous: summarizeTraining(workouts, dates.previous, today, exerciseId) };
  }), [range.to, today, workouts, exerciseId, invalid]);
  const metrics = (Object.keys(metricLabels) as ExerciseMetric[]).filter(metric => stats.series[metric].length);
  const metric = metrics.includes(selectedMetric) ? selectedMetric : metrics[0];
  const points = metric ? stats.series[metric].map(p => ({
    ...p, value: metric.endsWith('Kg') ? roundLb(p.value) : p.value
  })) : [];
  const cards = [
    ['Scheduled', stats.scheduled], ['Completed', stats.completed], ['Adherence (due)', adherenceText(stats.completed, stats.due)],
    ['Training days', stats.trainingDays], ['Completed sets', stats.completedSets], ['Weighted volume', volume(stats.volumeKg)]
  ];

  return <section aria-labelledby={titleId} className="pf-surface min-w-0 rounded-2xl bg-white border border-gray-100 p-3 sm:p-5 space-y-4 mb-4">
    <h2 id={titleId} className="text-lg font-bold text-[#111827]">Training analytics</h2>
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
      <label className="min-w-0 text-sm font-semibold">Date range
        <select className={fieldClass} aria-label="Date range" value={rangeChoice} onChange={e => setRangeChoice(e.target.value)}>
          <option value="7">Last 7 days</option><option value="28">Last 28 days</option>
          <option value="90">Last 90 days</option><option value="all">All history</option><option value="custom">Custom dates</option>
        </select>
      </label>
      <label className="min-w-0 text-sm font-semibold">Exercise
        <select className={fieldClass} aria-label="Exercise" value={exerciseId ?? ''} onChange={e => { setExercise(e.target.value); setMetric('loadKg'); }}>
          <option value="">All exercises</option>
          {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>
      {rangeChoice === 'custom' && <>
        <label className="min-w-0 text-sm font-semibold">From date<input className={fieldClass} type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label className="min-w-0 text-sm font-semibold">To date<input className={fieldClass} type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
      </>}
    </div>
    {invalid ? <p role="status" className="text-sm text-gray-600">Choose a valid start and end date.</p> : <>
      {!stats.scheduled && <p role="status" className="text-sm text-gray-600">No scheduled workouts match these filters.</p>}
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {cards.map(([label, value]) => <div key={label} className="min-w-0 rounded-xl bg-[#F7F8FA] p-2.5">
          <dt className="text-xs text-gray-600">{label}</dt><dd className="text-base font-bold tabular-nums break-words">{value}</dd>
        </div>)}
      </dl>
      <p className="text-xs text-gray-600">Adherence excludes upcoming workouts, including unfinished workouts due today.
        Training days include completed workouts or completed sets. Volume uses completed weighted rep sets only.
        {exerciseId && ' Completion is the status of workouts containing this exercise.'}</p>
      {coach && stats.scheduled > 0 && <div className="rounded-xl bg-[#FFFDF5] border border-[#E8B400]/40 p-3 space-y-1">
        <h3 className="text-sm font-bold">Coach review</h3>
        <ul className="text-sm space-y-1">
          {stats.missed > 0 && <li>Review {stats.missed} missed workouts with the athlete before adjusting the plan.</li>}
          {stats.partial > 0 && <li>Review {stats.partial} unfinished workouts with results before marking them complete.</li>}
          {stats.painSessions > 0 && <li>Follow up on reported pain in {stats.painSessions} workouts.</li>}
          {!stats.weightedSets && <li>For strength comparisons, confirm that completed weighted sets have both load and reps recorded.</li>}
          {!!stats.weightedSets && !stats.missed && !stats.partial && !stats.painSessions && <li>Compare the most recent recorded sets at similar rep counts before making a load change.</li>}
        </ul>
      </div>}
      <div className="grid gap-2 sm:grid-cols-2">
        {comparisons.map(({ period, dates, current, previous }) => <section key={period} className="min-w-0 border border-gray-200 rounded-xl p-3">
          <h3 className="text-sm font-bold">{period === 'week' ? 'Weekly comparison' : 'Monthly comparison'}</h3>
          <div className="grid grid-cols-2 gap-2 mt-1 text-xs">
            {([[current, dates.current, 'Current'], [previous, dates.previous, 'Previous']] as const).map(([row, days, name]) =>
              <div key={name} className="min-w-0 space-y-0.5">
                <p className="font-semibold">{name}</p><p className="text-gray-600">{days.from} → {days.to}</p>
                <p>{row.completed}/{row.scheduled} completed</p><p>{row.trainingDays} training days</p>
                <p>Volume {volume(row.volumeKg)}</p>
              </div>)}
          </div>
        </section>)}
      </div>
      <p className="text-xs text-gray-600">Comparisons use matching calendar days through the range end or today, whichever comes first.</p>
      <div className="space-y-2">
        <h3 className="text-sm font-bold">Best recorded lifts in range</h3>
        {stats.records.length ? <ul className="grid gap-2 sm:grid-cols-2">
          {stats.records.slice(0, 6).map(record => <li key={record.id} className="min-w-0 text-sm rounded-lg bg-gray-50 px-3 py-2 break-words">
            <strong>{record.name}</strong> · {formatWeight(record.kg)} × {record.reps} · {formatDate(record.date)}
          </li>)}
        </ul> : <p className="text-sm text-gray-600">No completed weighted rep sets in this range.</p>}
        {stats.records.length > 6 && <p className="text-xs text-gray-600">Select an exercise to see its best recorded lift.</p>}
      </div>
      {exerciseId ? <div className="space-y-2 min-w-0">
        <h3 className="text-sm font-bold">Exercise performance</h3>
        {metric ? <>
          <label className="block text-sm font-semibold sm:max-w-xs">Performance metric<select className={fieldClass} aria-label="Performance metric" value={metric} onChange={e => setMetric(e.target.value as ExerciseMetric)}>
            {metrics.map(key => <option key={key} value={key}>{metricLabels[key][0]}</option>)}
          </select></label>
          <LineChart points={points} label={metricLabels[metric][0]} unit={metricLabels[metric][1]} />
          <p className="text-xs text-gray-600">{points.length} recorded {points.length === 1 ? 'day' : 'days'}.
            {points.length < 2 && ' At least two days are needed for a trend.'}</p>
        </> : <p className="text-sm text-gray-600">No comparable exercise results in this range.</p>}
      </div> : <p className="text-sm text-gray-600">Select an exercise to see its performance trend.</p>}
      {history?.(workoutsInRange(workouts, range, exerciseId), exerciseId)}
    </>}
  </section>;
}
