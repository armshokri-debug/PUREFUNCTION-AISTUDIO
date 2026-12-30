import { trainingContextText } from '../../lib/trainingContextText';
import React, { useState } from 'react';
import { Link2, Play, X } from 'lucide-react';
import { ProgramTemplate, templateOffsetLabel } from '../../lib/programTemplates';
import { durationEnd, emptyTrainingContext, validateTrainingPlan, type TrainerProgram, type TrainingContext } from '../../lib/trainerPrograms';
import { WEIGHT_UNIT } from '../../lib/units';
import { addDays, blankWorkout, cloneWorkout, defaultBlockFor, emptySets, newId, orderLabels, todayISO } from '../../lib/workouts';
import type { BodyPart, Equipment, MovementPattern, Workout, WorkoutBlock } from '../../types';
import { BODY_PARTS, EQUIPMENT, PATTERNS } from '../../types';
import { WeightInput } from '../WeightInput';
import { ExerciseVideoPlayer } from '../ExerciseMedia';
import { useExerciseLibrary } from '../../state/ExerciseLibrary';

function cloneTemplate(template: ProgramTemplate): ProgramTemplate {
  return JSON.parse(JSON.stringify(template)) as ProgramTemplate;
}

interface NumberPrescriptionInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> {
  fieldId: string;
  label: string;
  value: number | undefined;
  integer?: boolean;
  error?: string;
  onCommit: (next: number | undefined) => void;
  onValidityChange: (error: string | null) => void;
}

function validateNumericInput(
  raw: string,
  opts: { label: string; integer: boolean; allowEmpty: boolean }
): { valid: true; value: number | undefined } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    if (opts.allowEmpty) {
      return { valid: true, value: undefined };
    }
    return { valid: false, error: `${opts.label} is required (enter 0 or greater).` };
  }
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return { valid: false, error: `${opts.label} must be a valid number.` };
  }
  if (trimmed.startsWith('-')) {
    return { valid: false, error: `${opts.label} cannot be negative.` };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { valid: false, error: `${opts.label} must be a finite number 0 or greater.` };
  }
  if (opts.integer && (!Number.isInteger(parsed) || trimmed.endsWith('.'))) {
    return { valid: false, error: `${opts.label} must be a whole number (0 or greater).` };
  }
  return { valid: true, value: parsed };
}

const NumberPrescriptionInput: React.FC<NumberPrescriptionInputProps> = ({
  fieldId,
  label,
  value,
  integer = false,
  error,
  onCommit,
  onValidityChange,
  className = '',
  ...rest
}) => {
  const [allowEmpty] = useState(() => value === undefined);
  const [text, setText] = useState(() => (value === undefined ? '' : String(value)));
  const errorId = `${fieldId}-error`;

  return (
    <>
      <input
        type="text"
        inputMode={integer ? 'numeric' : 'decimal'}
        {...rest}
        value={text}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={error ? errorId : undefined}
        className={`${className}${error ? ' border-red-400 focus:border-red-600' : ''}`}
        onChange={(e) => {
          const raw = e.target.value;
          setText(raw);
          const result = validateNumericInput(raw, { label, integer, allowEmpty });
          if (result.valid) {
            onValidityChange(null);
            onCommit(result.value);
          } else {
            onValidityChange(result.error);
          }
        }}
      />
      {error && (
        <span id={errorId} className="mt-1 block text-xs font-normal text-red-700 [overflow-wrap:anywhere]">
          {error}
        </span>
      )}
    </>
  );
};

const fieldCls =
  'mt-1 block w-full min-w-0 min-h-[44px] bg-white border border-gray-200 rounded-xl px-3 py-2 text-base text-[#111827] tabular-nums focus:outline-none focus:border-[#111827] disabled:bg-gray-50 disabled:text-gray-500';

export const ProgramTemplateEditor: React.FC<{
  onDraft?: (draft: TrainerProgram) => void;
  snapshot: ProgramTemplate;
  saving: boolean;
  error: string | null;
  onSave: (draft: ProgramTemplate) => Promise<void> | void;
  onCancel: () => void;
  onLeave?: (draft: TrainerProgram) => void;
  details?: { designer: string; number?: string; context?: TrainingContext; clientWorkouts?: Workout[]; categories: string[] };
}> = ({ snapshot, onDraft, saving, error, onSave, onCancel, onLeave, details }) => {
  const [draft, setDraft] = useState<TrainerProgram>(() => cloneTemplate(snapshot));
  const { getExercise, exercises, ensureExercise } = useExerciseLibrary();
  const [adding, setAdding] = useState(false);
  saving = saving || adding;
  const [week, setWeek] = useState(1);
  const [dayChoice, setDayChoice] = useState('');
  const [destinations, setDestinations] = useState<Record<string, string>>({});
  const dragBlock = React.useRef<{ workoutId: string; blockId: string } | undefined>(undefined);
  const [exerciseQuery, setExerciseQuery] = useState('');
  const [customNames, setCustomNames] = useState<Record<string, string>>({});
  const [customClass, setCustomClass] = useState<Record<string, { pattern: string; bodyPart: string; equipment: string }>>({});
  const [customErrors, setCustomErrors] = useState<Record<string, string>>({});
  const [reviewed, setReviewed] = useState('');
  const initialDraft = React.useRef(draft);
  const modified = !!onDraft && JSON.stringify(snapshot) !== JSON.stringify(draft);
  React.useEffect(() => {
    if (!modified) {
      if (onDraft && draft !== initialDraft.current) onDraft(draft);
      return;
    }
    onDraft?.(draft);
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [draft, modified, onDraft]);
  const library = details && draft.library;
  const findings = library ? validateTrainingPlan([...draft.days].sort((a, b) => a.offset-b.offset).map(d => d.workout), details?.context ?? emptyTrainingContext, getExercise,
    { workouts: details?.clientWorkouts, before: todayISO() }) : [];
  const reviewKey = JSON.stringify({ days: draft.days, library, findings });

  const patch = (value: Partial<NonNullable<TrainerProgram['library']>>) => {
    setDraft(d => d.library ? { ...d, library: { ...d.library, ...value } } : d);
  };
  const replaceDay = (index: number, transform: (day: TrainerProgram['days'][number]) => TrainerProgram['days'][number]) => {
    setDraft(d => ({ ...d, days: d.days.map((day,i) => i === index ? transform(day) : day) }));
  };
  const totalWeeks = library ? Math.max(1, Math.min(53, library.duration.unit === 'weeks' ? library.duration.value || 1 : library.duration.value * 5 || 1), ...draft.days.map(d => 1+Math.floor(d.offset/7))) : 1;
  const availableOffsets = Array.from({ length: Math.min(371, totalWeeks * 7) }, (_, i) => i).filter(offset => {
    try { return !!library && addDays(todayISO(),offset) < durationEnd(todayISO(), library.duration) && !draft.days.some(d => d.offset === offset); }
    catch { return false; }
  });
  const addWorkout = () => {
    const days = availableOffsets.filter(offset => Math.floor(offset/7) === week-1);
    const chosen = Number(dayChoice);
    const offset = dayChoice !== '' && days.includes(chosen) ? chosen : days[0];
    if (offset === undefined) { setValidationError('This week already has seven workouts.'); return; }
    setDraft(d => ({ ...d, days: [...d.days, { offset, workout: blankWorkout(addDays(todayISO(), offset)) }] })); setDayChoice('');
  };
  const editWeek = (operation: 'add' | 'duplicate' | 'delete') => {
    if (!library || saving || firstFieldError) return;
    if (library.duration.unit !== 'weeks') { setValidationError('Choose weeks as the duration unit to add, duplicate or delete a week.'); return; }
    const count = library.duration.value;
    if (!Number.isInteger(count) || count < 1 || count > 52 || (operation !== 'delete' && count === 52) || (operation === 'delete' && count <= 1)) return;
    if (operation === 'delete' && !window.confirm('Delete this program week and move later weeks forward? Client workouts will not change.')) return;
    setDraft(d => {
      if (!d.library) return d;
      const duration = { value: count + (operation === 'delete' ? -1 : 1), unit: 'weeks' as const };
      const days = operation === 'delete' ? d.days.filter(day => Math.floor(day.offset/7) !== week-1).map(day =>
        day.offset >= week*7 ? { ...day, offset: day.offset-7, workout: { ...day.workout, date: addDays(day.workout.date,-7) } } : day)
        : operation === 'duplicate' ? [...d.days, ...d.days.filter(day => Math.floor(day.offset/7) === week-1).map(day => {
          const offset = count*7 + day.offset%7;
          return { offset, workout: cloneWorkout(day.workout,addDays(todayISO(),offset)) };
        })] : d.days;
      return { ...d, days, library: { ...d.library, duration } };
    });
    setWeek(operation === 'delete' ? Math.min(week,count-1) : count+1); setDayChoice(''); setValidationError(null);
  };
  const moveOrDuplicate = (day: TrainerProgram['days'][number], duplicate: boolean) => {
    const raw = destinations[day.workout.id];
    const target = Number(raw);
    if (!raw || !availableOffsets.includes(target) || firstFieldError || saving) return;
    setDraft(d => ({ ...d, days: duplicate ? [...d.days, { offset: target, workout: cloneWorkout(day.workout,addDays(todayISO(),target)) }]
      : d.days.map(slot => slot.workout.id === day.workout.id ? { offset: target, workout: { ...slot.workout, date: addDays(todayISO(),target) } } : slot) }));
    setDestinations(prev => ({ ...prev, [day.workout.id]: '' })); setWeek(1+Math.floor(target/7));
  };
  const reorder = (dayIdx: number, from: number, to: number) => {
    if (saving || firstFieldError || from === to) return;
    replaceDay(dayIdx, day => {
      const old = day.workout.blocks;
      if (from < 0 || to < 0 || from >= old.length || to >= old.length) return day;
      const blocks = [...old];
      const [moved] = blocks.splice(from,1); blocks.splice(to,0,moved);
      return { ...day, workout: { ...day.workout, blocks: blocks.map((block,i) => ({
        ...block, supersetWithPrevious: !!block.supersetWithPrevious && i>0 && old[old.findIndex(item => item.id === block.id)-1]?.id === blocks[i-1].id
      })) } };
    });
  };
  const copyPrevious = () => {
    if (week < 2 || draft.days.some(d => Math.floor(d.offset/7) === week-1)) return;
    const copied = draft.days.filter(d => Math.floor(d.offset/7) === week-2)
      .map(d => ({ offset: d.offset+7, workout: cloneWorkout(d.workout, addDays(d.workout.date, 7)) }));
    setDraft(d => ({ ...d, days: [...d.days, ...copied] }));
  };
  const [previewExerciseId, setPreviewExerciseId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [prevSaving, setPrevSaving] = useState(saving);
  const [hideServerError, setHideServerError] = useState(false);

  if (saving !== prevSaving) {
    setPrevSaving(saving);
    if (saving) {
      setHideServerError(false);
    }
  }

  const sortedDays = (Array.isArray(draft.days) ? draft.days : [])
    .map((day, dayIdx) => ({ day, dayIdx }))
    .filter(({ day }) => !library || Math.floor(day.offset/7) === week-1)
    .sort(
      (a, b) =>
        (Number.isFinite(a.day?.offset) ? a.day.offset : 0) -
        (Number.isFinite(b.day?.offset) ? b.day.offset : 0)
    );

  const updateBlock = (dayIdx: number, blockIdx: number, patch: Partial<WorkoutBlock>) => {
    setHideServerError(true);
    setDraft((prev) => ({
      ...prev,
      days: prev.days.map((day, dIdx) =>
        dIdx !== dayIdx
          ? day
          : {
              ...day,
              workout: {
                ...day.workout,
                blocks: day.workout.blocks.map((block, bIdx) =>
                  bIdx !== blockIdx ? block : { ...block, ...patch }
                )
              }
            }
      )
    }));
  };

  const handleFieldValidityChange = (key: string, errMsg: string | null) => {
    setValidationError(null);
    setHideServerError(true);
    setFieldErrors((prev) => {
      if (errMsg === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      if (prev[key] === errMsg) return prev;
      return { ...prev, [key]: errMsg };
    });
  };

  const firstFieldError = Object.values(fieldErrors)[0] ?? null;

  const handleSubmit = (e: React.FormEvent, status?: 'draft' | 'ready') => {
    e.preventDefault();
    const nextStatus = status ?? library?.status;
    if (saving) return;
    if (firstFieldError) {
      setValidationError(firstFieldError);
      return;
    }
    if (!draft.name.trim()) {
      setValidationError('Enter a template name.');
      return;
    }
    if (library) {
      try {
        const start = todayISO();
        const end = durationEnd(start, library.duration);
        if (!library.category.trim() || !Number.isInteger(library.sessionsPerWeek) || library.sessionsPerWeek < 1 || library.sessionsPerWeek > 7)
          throw Error('Enter a category and between one and seven sessions per week.');
        if (new Set(draft.days.map(day => day.offset)).size !== draft.days.length ||
          draft.days.some(day => !Number.isInteger(day.offset) || day.offset < 0 || addDays(start,day.offset) >= end))
          throw Error('Each workout needs a different day inside the program duration.');
        if (draft.days.some(day => draft.days.filter(slot => Math.floor(slot.offset/7) === Math.floor(day.offset/7)).length > library.sessionsPerWeek))
          throw Error('A week exceeds the declared sessions per week.');
        if (nextStatus === 'ready' && (!draft.days.length || draft.days.some(day => !day.workout.blocks.length)))
          throw Error('A ready program needs exercises in every scheduled workout.');
        if (nextStatus === 'ready' && findings.length && reviewed !== reviewKey) throw Error('Review the unresolved findings before saving.');
      } catch (issue) {
        setValidationError(issue instanceof Error ? issue.message : 'Review the program schedule.');
        return;
      }
    }
    setValidationError(null);
    setHideServerError(false);
    void onSave({ ...draft, name: draft.name.trim(), ...(library && nextStatus ? { library: { ...library, status: nextStatus } } : {}) });
  };

  const visibleServerError = hideServerError ? null : error;
  const displayError = firstFieldError || validationError || visibleServerError;
  const scopeLabel = library ? `${library.duration.value} ${library.duration.unit}` : draft.scope === 'program' ? '12 weeks' : 'One week';
  const previewExercise = previewExerciseId ? getExercise(previewExerciseId) : undefined;

  return (
    <form
      id="program-template-editor"
      role="region"
      aria-label="Edit program template"
      noValidate
      onSubmit={e => handleSubmit(e)}
      className="border-t border-gray-100 pt-4 space-y-4 min-w-0"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
        <h3 className="text-sm font-bold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
          Edit program template
        </h3>
        <span className="text-xs text-gray-500 shrink-0">
          {scopeLabel} · {sortedDays.length} {sortedDays.length === 1 ? 'workout' : 'workouts'}
        </span>
      </div>

      <label className="block min-w-0 text-xs font-semibold text-gray-600">
        Edit template name
        <input
          type="text"
          aria-label="Edit template name"
          value={draft.name}
          disabled={saving}
          onChange={(e) => {
            setValidationError(null);
            setHideServerError(true);
            setDraft((prev) => ({ ...prev, name: e.target.value }));
          }}
          placeholder="Template name"
          className={fieldCls}
        />
      </label>

      {library && details && <fieldset className="space-y-3" disabled={saving}>
        <p className="text-sm font-semibold">{details.number ?? 'Number assigned on first save'} · {details.designer}</p>
        <div className="grid sm:grid-cols-2 gap-3">
          <label>Category<input className={fieldCls} list="program-categories" value={library.category} maxLength={80} onChange={e => patch({ category: e.target.value })} /></label>
          <datalist id="program-categories">{details.categories.map(category => <option key={category} value={category} />)}</datalist>
          <label>Status<select className={fieldCls} value={library.status} onChange={e => patch({ status: e.target.value === 'ready' ? 'ready' : 'draft' })}><option value="draft">Draft</option><option value="ready">Published</option></select></label>
          <label>Duration<input className={fieldCls} type="number" min="1" max={library.duration.unit === 'months' ? 12 : 52} value={library.duration.value || ''} onChange={e => patch({ duration: { ...library.duration, value: Number(e.target.value) } })} /></label>
          <label>Duration unit<select className={fieldCls} value={library.duration.unit} onChange={e => patch({ duration: { ...library.duration, unit: e.target.value === 'months' ? 'months' : 'weeks' } })}><option value="weeks">Weeks</option><option value="months">Calendar months</option></select></label>
          <label>Sessions per week<input className={fieldCls} type="number" min="1" max="7" value={library.sessionsPerWeek || ''} onChange={e => patch({ sessionsPerWeek: Number(e.target.value) })} /></label>
          <label>Goal<textarea className={fieldCls} value={library.goal} maxLength={2000} onChange={e => patch({ goal: e.target.value })} /></label>
        </div>
        {details.context && <div className="rounded-xl bg-[#F7F8FA] p-3 text-sm"><strong>Client goals &amp; limitations</strong>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trainingContextText(details.context, 'goals') || 'No recorded goals'}</p>
          <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{trainingContextText(details.context, 'limitations') || 'No recorded limitations'}</p></div>}
        {findings.length > 0 && <div className="rounded-xl bg-amber-50 p-3 text-sm" role="note">
          <ul className="space-y-1">{findings.map((finding,i) => <li key={i}>{finding.kind === 'rule' ? 'Rule match' : 'Suggestion'} · {finding.message}</li>)}</ul>
          <label className="flex min-h-[44px] items-center gap-2"><input type="checkbox" checked={reviewed === reviewKey} onChange={e => setReviewed(e.target.checked ? reviewKey : '')}/> I reviewed these findings</label>
        </div>}
        <div className="flex flex-wrap items-end gap-2">
          <label>Schedule week<select className={fieldCls} value={week} onChange={e => { setWeek(Number(e.target.value)); setDayChoice(''); }}>
            {Array.from({ length: Math.min(53,Math.max(1,library.duration.value*(library.duration.unit === 'months' ? 5 : 1),
              ...draft.days.map(d => 1+Math.floor(d.offset/7)))) },(_, i) => <option key={i} value={i+1}>Week {i+1} · {draft.days.filter(d => Math.floor(d.offset/7) === i).length} workouts</option>)}
          </select></label>
          <label>Empty day<select className={fieldCls} value={dayChoice} onChange={e => setDayChoice(e.target.value)}><option value="">First available</option>{availableOffsets.filter(offset => Math.floor(offset/7)===week-1).map(offset => <option key={offset} value={offset}>Day {offset%7+1}</option>)}</select></label>
          <button className="pf-program-secondary min-h-[44px]" type="button" onClick={addWorkout}>Add workout</button>
          <button className="pf-program-secondary min-h-[44px]" type="button" onClick={() => editWeek('add')}>Add week</button>
          <button className="pf-program-secondary min-h-[44px]" type="button" onClick={() => editWeek('duplicate')}>Duplicate week</button>
          <button className="pf-program-secondary min-h-[44px]" type="button" onClick={() => editWeek('delete')}>Delete week</button>
          <button className="pf-program-secondary min-h-[44px]" type="button" disabled={week<2 || sortedDays.length>0} onClick={copyPrevious}>Copy previous week</button>
        </div>
        {sortedDays.length > 0 && <label>Find exercises<input className={fieldCls} value={exerciseQuery} onChange={e => setExerciseQuery(e.target.value)} /></label>}
      </fieldset>}

      {sortedDays.length === 0 ? (
        <p className="text-sm text-gray-500">This template has no workouts.</p>
      ) : (
        <div className="space-y-3 min-w-0">
          {sortedDays.map(({ day, dayIdx }) => {
            const workout = day.workout;
            const blocks = Array.isArray(workout?.blocks) ? workout.blocks : [];
            const labels = orderLabels(blocks.map((b) => ({ supersetWithPrevious: b?.supersetWithPrevious })));
            const workoutTitle =
              typeof workout?.title === 'string' && workout.title.trim()
                ? workout.title.trim()
                : 'Untitled workout';

            return (
              <div
                key={`${day.offset}-${workout?.id ?? dayIdx}`}
                className="rounded-xl border border-gray-100 bg-[#F7F8FA] p-3 space-y-3 min-w-0"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 min-w-0">
                  <span className="text-sm font-semibold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                    {workoutTitle}
                  </span>
                  <span className="text-xs text-gray-500 shrink-0">{templateOffsetLabel(day.offset)}</span>
                </div>
                {library && <div className="grid gap-2 sm:grid-cols-2">
                  <label>Workout name<input className={fieldCls} value={workout.title} onChange={e => replaceDay(dayIdx,d => ({ ...d, workout: { ...d.workout, title: e.target.value } }))} /></label>
                  <label>Workout day<select className={fieldCls} value={day.offset%7}
                    onChange={e => { const offset = (week-1)*7+Number(e.target.value); replaceDay(dayIdx,d => ({ ...d, offset, workout: { ...d.workout, date: addDays(todayISO(),offset) } })); }}>
                    {Array.from({length:7},(_,i) => <option key={i} value={i} disabled={i!==day.offset%7 && !availableOffsets.includes((week-1)*7+i)}>Day {i+1}</option>)}
                  </select></label>
                  <label>Workout coaching notes<textarea className={fieldCls} value={workout.coachNotes ?? ''} onChange={e => replaceDay(dayIdx,d => ({ ...d, workout: { ...d.workout, coachNotes: e.target.value } }))} /></label>
                  <label>Add exercise<select className={fieldCls} value="" onChange={e => {
                    const ex = getExercise(e.target.value);
                    if (ex) replaceDay(dayIdx,d => ({ ...d, workout: { ...d.workout, blocks: [...d.workout.blocks,
                      ex.isCustom ? defaultBlockFor(ex) : { id: newId('blk'), exerciseId: ex.id, name: ex.name, sets: 3, reps: '10', loadKg: 0, restSec: 60, notes: '', loggedSets: emptySets(3,null) }] } }));
                  }}><option value="">Select exercise</option>{exercises.filter(ex => ex.name.toLowerCase().includes(exerciseQuery.trim().toLowerCase())).slice(0,25).map(ex => <option key={ex.id} value={ex.id}>{ex.name}</option>)}</select></label>
                  <details className="sm:col-span-2"><summary className="cursor-pointer font-semibold">Workout actions</summary>
                    <button type="button" className="pf-program-secondary min-h-[44px]" onClick={e => e.currentTarget.closest('details')?.parentElement?.querySelector('input')?.focus()}>Edit workout</button>
                    <label>Move or duplicate to<select className={fieldCls} value={destinations[workout.id] ?? ''} onChange={e => setDestinations(prev => ({ ...prev, [workout.id]: e.target.value }))}><option value="">Choose an empty day</option>{availableOffsets.map(offset => <option key={offset} value={offset}>Week {1+Math.floor(offset/7)}, day {1+offset%7}</option>)}</select></label>
                    <button type="button" className="pf-program-secondary min-h-[44px]" disabled={!destinations[workout.id]} onClick={() => moveOrDuplicate(day,true)}>Duplicate</button>
                    <button type="button" className="pf-program-secondary min-h-[44px]" disabled={!destinations[workout.id]} onClick={() => moveOrDuplicate(day,false)}>Move to another day or week</button>
                    <button className="pf-program-secondary min-h-[44px]" type="button" onClick={() => { if (window.confirm('Delete this workout from the program?')) {
                      setFieldErrors({}); setDraft(d => ({ ...d, days: d.days.filter((_,i) => i!==dayIdx) }));
                    } }}>Delete workout</button>
                  </details>
                </div>}

                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex-1 min-w-0 text-xs font-medium text-gray-600">Custom exercise
                    <input className={fieldCls} aria-label={`Custom exercise for ${workoutTitle}`} disabled={saving}
                      value={customNames[workout.id] ?? ''} maxLength={120}
                      onChange={e => { const name = e.target.value; setCustomNames(prev => ({ ...prev, [workout.id]: name })); setCustomErrors(prev => ({ ...prev, [workout.id]: '' })); }} />
                  </label>
                  <label className="min-w-[9rem] text-xs font-medium text-gray-600">Pattern (required for new)
                    <select className={fieldCls} aria-label={`Movement pattern for ${workoutTitle} custom exercise`} disabled={saving}
                      value={customClass[workout.id]?.pattern ?? ''}
                      onChange={e => setCustomClass(prev => ({ ...prev, [workout.id]: {
                        pattern: e.target.value,
                        bodyPart: prev[workout.id]?.bodyPart ?? '',
                        equipment: prev[workout.id]?.equipment ?? ''
                      } }))}>
                      <option value="">Choose or reuse</option>
                      {PATTERNS.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <label className="min-w-[8rem] text-xs font-medium text-gray-600">Body part
                    <select className={fieldCls} aria-label={`Body part for ${workoutTitle} custom exercise`} disabled={saving}
                      value={customClass[workout.id]?.bodyPart ?? ''}
                      onChange={e => setCustomClass(prev => ({ ...prev, [workout.id]: {
                        pattern: prev[workout.id]?.pattern ?? '',
                        bodyPart: e.target.value,
                        equipment: prev[workout.id]?.equipment ?? ''
                      } }))}>
                      <option value="">Auto</option>
                      {BODY_PARTS.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <label className="min-w-[9rem] text-xs font-medium text-gray-600">Equipment
                    <select className={fieldCls} aria-label={`Equipment for ${workoutTitle} custom exercise`} disabled={saving}
                      value={customClass[workout.id]?.equipment ?? ''}
                      onChange={e => setCustomClass(prev => ({ ...prev, [workout.id]: {
                        pattern: prev[workout.id]?.pattern ?? '',
                        bodyPart: prev[workout.id]?.bodyPart ?? '',
                        equipment: e.target.value
                      } }))}>
                      <option value="">Other</option>
                      {EQUIPMENT.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </label>
                  <button type="button" className="pf-program-secondary min-h-[44px]" disabled={saving || !(customNames[workout.id] ?? '').trim()} onClick={async () => {
                    try {
                      const name = customNames[workout.id] ?? '';
                      const cls = customClass[workout.id] ?? { pattern: '', bodyPart: '', equipment: '' };
                      const classification = {
                        ...(cls.pattern ? { pattern: cls.pattern as MovementPattern } : {}),
                        ...(cls.bodyPart ? { bodyPart: cls.bodyPart as BodyPart } : {}),
                        ...(cls.equipment ? { equipment: cls.equipment as Equipment } : {})
                      };
                      setAdding(true);
                      const block = defaultBlockFor(await ensureExercise(name, classification));
                      setDraft(prev => ({ ...prev, days: prev.days.map(day => day.workout.id !== workout.id ? day : {
                        ...day, workout: { ...day.workout, blocks: [...day.workout.blocks, block] }
                      }) }));
                      setCustomNames(prev => ({ ...prev, [workout.id]: '' }));
                      setCustomClass(prev => ({ ...prev, [workout.id]: { pattern: '', bodyPart: '', equipment: '' } }));
                      setCustomErrors(prev => ({ ...prev, [workout.id]: '' }));
                    } catch (issue) { setCustomErrors(prev => ({ ...prev, [workout.id]: issue instanceof Error ? issue.message : 'Invalid exercise name' })); }
                    finally { setAdding(false); }
                  }}>Add custom exercise</button>
                </div>
                {customErrors[workout.id] && <p role="alert" className="text-xs text-red-700">{customErrors[workout.id]}</p>}
                {blocks.length === 0 ? (
                  <p className="text-xs text-gray-500">No exercises in this workout.</p>
                ) : (
                  <div className="space-y-3 min-w-0">
                    {blocks.map((block, blockIdx) => {
                      const exName =
                        typeof block.name === 'string' && block.name.trim()
                          ? block.name.trim()
                          : 'Unnamed exercise';
                      const inputPrefix = `${workoutTitle} · ${exName}`;
                      const isPaired = !!block.supersetWithPrevious;
                      const startsSuperset = !isPaired && !!blocks[blockIdx + 1]?.supersetWithPrevious;
                      const setsKey = `day-${dayIdx}-block-${blockIdx}-sets`;
                      const restKey = `day-${dayIdx}-block-${blockIdx}-rest`;
                      return (
                        <div
                          key={block.id ?? blockIdx}
                          onDragOver={e => { if (library && dragBlock.current?.workoutId === workout.id) e.preventDefault(); }}
                          onDrop={e => { if (library && dragBlock.current?.workoutId === workout.id) { e.preventDefault(); reorder(dayIdx,blocks.findIndex(item => item.id === dragBlock.current?.blockId),blockIdx); } dragBlock.current = undefined; }}
                          className="rounded-xl bg-white border border-gray-100 p-3 space-y-2.5 min-w-0"
                        >
                          {startsSuperset && (
                            <div role="note" className="text-xs font-semibold text-[#92400E] rounded-lg bg-[#FFF4CF] p-2">
                              Superset {labels[blockIdx].replace(/\d+$/, '')} · Alternate these exercises before resting
                            </div>
                          )}
                          <div className="text-xs font-semibold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                            {labels[blockIdx] ? `${labels[blockIdx]}. ` : ''}
                            {exName}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {library && <><button type="button" draggable={!saving} onDragStart={e => { dragBlock.current = { workoutId: workout.id, blockId: block.id }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain','reorder'); }} onDragEnd={() => { dragBlock.current = undefined; }} className="pf-program-secondary cursor-grab" aria-label={'Drag '+exName+' to reorder'}>Drag</button>
                            <button type="button" disabled={saving || blockIdx===0} onClick={() => reorder(dayIdx,blockIdx,blockIdx-1)} className="pf-program-secondary">Move up</button>
                            <button type="button" disabled={saving || blockIdx===blocks.length-1} onClick={() => reorder(dayIdx,blockIdx,blockIdx+1)} className="pf-program-secondary">Move down</button></>}
                            {library && <button type="button" className="pf-program-secondary min-h-[44px]" onClick={() => {
                              setFieldErrors({});
                              replaceDay(dayIdx,d => ({ ...d, workout: { ...d.workout, blocks: d.workout.blocks.filter((_,i) => i!==blockIdx) } }));
                            }}>Remove exercise</button>}
                            {blockIdx > 0 && (
                              <button type="button" disabled={saving} onClick={() => updateBlock(dayIdx, blockIdx, { supersetWithPrevious: !isPaired })}
                                aria-pressed={isPaired} aria-label={`Pair ${exName} with previous exercise`}
                                className={`inline-flex items-center gap-1 rounded-lg px-3 py-2 text-xs font-semibold disabled:opacity-50 ${isPaired ? 'bg-[#FEF3C7] text-[#92400E]' : 'bg-gray-100 text-gray-600'}`}>
                                <Link2 className="w-3.5 h-3.5" /> {isPaired ? 'Unpair' : 'Pair with previous (superset)'}
                              </button>
                            )}
                            {getExercise(block.exerciseId)?.video && (
                              <button type="button" onClick={() => setPreviewExerciseId(block.exerciseId)}
                                aria-label={`Preview ${exName} video`}
                                className="inline-flex items-center gap-1 rounded-lg bg-gray-100 px-3 py-2 text-xs font-semibold text-gray-700">
                                <Play className="w-3.5 h-3.5" /> Preview video
                              </button>
                            )}
                          </div>

                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0">
                            <label className="block min-w-0 text-xs font-medium text-gray-600">
                              Sets
                              <NumberPrescriptionInput
                                fieldId={setsKey}
                                label="Sets"
                                aria-label={`${inputPrefix} sets`}
                                integer
                                value={block.sets}
                                error={fieldErrors[setsKey]}
                                disabled={saving}
                                onCommit={(val) => updateBlock(dayIdx, blockIdx, { sets: val })}
                                onValidityChange={(err) => handleFieldValidityChange(setsKey, err)}
                                className={fieldCls}
                              />
                            </label>

                            <label className="block min-w-0 text-xs font-medium text-gray-600">
                              Reps / time
                              <input
                                type="text"
                                aria-label={`${inputPrefix} reps`}
                                value={block.reps ?? ''}
                                disabled={saving}
                                onChange={(e) => updateBlock(dayIdx, blockIdx, { reps: e.target.value })}
                                placeholder="8-10 or 30s"
                                className={fieldCls}
                              />
                            </label>

                            <label className="block min-w-0 text-xs font-medium text-gray-600">
                              Load ({WEIGHT_UNIT})
                              <WeightInput
                                aria-label={`${inputPrefix} load (${WEIGHT_UNIT})`}
                                min={0}
                                step="any"
                                kg={block.loadKg}
                                disabled={saving}
                                onChangeKg={(kg) => updateBlock(dayIdx, blockIdx, { loadKg: kg ?? 0 })}
                                className={fieldCls}
                              />
                            </label>

                            <label className="block min-w-0 text-xs font-medium text-gray-600">
                              Rest (s)
                              <NumberPrescriptionInput
                                fieldId={restKey}
                                label="Rest (s)"
                                aria-label={`${inputPrefix} rest (s)`}
                                integer
                                value={block.restSec}
                                error={fieldErrors[restKey]}
                                disabled={saving}
                                onCommit={(val) => updateBlock(dayIdx, blockIdx, { restSec: val })}
                                onValidityChange={(err) => handleFieldValidityChange(restKey, err)}
                                className={fieldCls}
                              />
                            </label>
                          </div>

                          <label className="block min-w-0 text-xs font-medium text-gray-600">
                            Coach note
                            <input
                              type="text"
                              aria-label={`${inputPrefix} coach note`}
                              value={block.notes ?? ''}
                              disabled={saving}
                              onChange={(e) => updateBlock(dayIdx, blockIdx, { notes: e.target.value })}
                              placeholder="Exercise note"
                              className="mt-1 block w-full min-w-0 min-h-[44px] bg-gray-50 border border-gray-200 rounded-xl px-3 py-2 text-base text-gray-700 focus:outline-none focus:border-[#111827] disabled:opacity-60"
                            />
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {displayError && (
        <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2 min-w-0 [overflow-wrap:anywhere]">
          {displayError}
        </p>
      )}

      <div className="flex flex-wrap gap-3">
        {library ? <><button type="button" disabled={saving} className="pf-program-secondary min-h-[44px]" onClick={e => handleSubmit(e,'draft')}>Save as draft</button>
          <button type="button" disabled={saving} className="pf-program-primary min-h-[44px]" onClick={e => handleSubmit(e,'ready')}>Publish program</button>
          {onLeave && <button type="button" disabled={saving || !!firstFieldError} className="pf-program-secondary min-h-[44px]" onClick={() => onLeave(draft)}>Back to programs</button>}</> : <button
          type="submit"
          disabled={saving}
          className="min-h-[44px] bg-[#111827] text-white px-5 rounded-xl font-semibold text-sm disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save changes'}
        </button>}
        <button
          type="button"
          disabled={saving}
          onClick={() => { if (!modified || window.confirm('Discard unsaved program changes?')) onCancel(); }}
          className="min-h-[44px] border border-gray-200 rounded-xl px-4 text-sm font-medium text-[#111827] hover:bg-gray-50 disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
      {previewExercise?.video && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4"
          onClick={() => setPreviewExerciseId(null)}>
          <div role="dialog" aria-modal="true" aria-label={`Preview ${previewExercise.name} video`}
            onClick={(event) => event.stopPropagation()}
            className="bg-white w-full sm:max-w-lg rounded-t-3xl sm:rounded-2xl p-5 max-h-[90dvh] overflow-y-auto">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-bold text-[#111827]">{previewExercise.name}</h3>
              <button type="button" aria-label="Close video preview" onClick={() => setPreviewExerciseId(null)} className="p-2 rounded-lg text-gray-500"><X className="w-5 h-5" /></button>
            </div>
            <ExerciseVideoPlayer video={previewExercise.video} title={previewExercise.name} className="w-full aspect-video" />
            <button type="button" onClick={() => setPreviewExerciseId(null)} className="w-full mt-4 rounded-xl bg-[#111827] py-3 text-sm font-semibold text-white">Close preview</button>
          </div>
        </div>
      )}
    </form>
  );
};
