import React, { useEffect, useRef, useState } from 'react';
import { Layers, Plus, Search, Dumbbell, Activity, Eye } from 'lucide-react';
import { ClientProfile, WorkoutBlock } from '../../types';
import { DESIGNER_UNAVAILABLE_LABEL, useProgramTemplates } from '../../cloud/programTemplates';
import { ActionDropdown } from './ActionDropdown';
import {
  createProgramTemplate,
  duplicateProgramTemplate,
  ProgramTemplate
} from '../../lib/programTemplates';
import { formatWeight } from '../../lib/units';
import { addDays, orderLabels, todayISO } from '../../lib/workouts';
import { StandaloneTemplateBuilder } from './StandaloneTemplateBuilder';
import { ProgramTemplateEditor } from './ProgramTemplateEditor';

const TEMPLATE_WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

function formatOffsetDay(offset: number): string {
  const safeOffset = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  const dayIndex = ((safeOffset % 7) + 7) % 7;
  const prefix = safeOffset >= 0 ? `+${safeOffset}` : `${safeOffset}`;
  return `${TEMPLATE_WEEKDAYS[dayIndex]} · Day ${prefix}`;
}

function formatBlockPrescription(block: Partial<WorkoutBlock> | null | undefined): string {
  const hasSets = typeof block?.sets === 'number' && Number.isFinite(block.sets);
  const rawReps =
    typeof block?.reps === 'string'
      ? block.reps.trim()
      : typeof block?.reps === 'number' && Number.isFinite(block.reps)
      ? String(block.reps)
      : '';
  const hasReps = rawReps.length > 0;
  const hasLoad = typeof block?.loadKg === 'number' && Number.isFinite(block.loadKg);

  const parts: string[] = [];
  if (hasSets && hasReps) {
    parts.push(`${block!.sets} × ${rawReps}`);
  } else if (hasSets) {
    parts.push(`${block!.sets} ${block!.sets === 1 ? 'set' : 'sets'}`);
  } else if (hasReps) {
    parts.push(`${rawReps} reps`);
  }
  if (hasLoad) {
    parts.push(formatWeight(block!.loadKg!));
  }
  return parts.join(' · ');
}

function groupTemplateDaysByWeek(template: ProgramTemplate) {
  const days = Array.isArray(template.days)
    ? [...template.days].sort(
        (a, b) =>
          (Number.isFinite(a?.offset) ? a.offset : 0) -
          (Number.isFinite(b?.offset) ? b.offset : 0)
      )
    : [];
  const weeks = new Map<number, typeof days>();
  for (const day of days) {
    const safeOffset = Number.isFinite(day?.offset) ? Math.trunc(day.offset) : 0;
    const weekIndex = Math.floor(safeOffset / 7);
    const list = weeks.get(weekIndex);
    if (list) list.push(day);
    else weeks.set(weekIndex, [day]);
  }
  return {
    totalWorkouts: days.length,
    weeks: [...weeks.entries()].sort((a, b) => a[0] - b[0])
  };
}

export const ProgramTemplates: React.FC<{
  clients: ClientProfile[];
  client?: ClientProfile;
  onApply: (template: ProgramTemplate, ids: string[], start: string) => Promise<{ copied: number; skipped: number }>;
  onCopyWorkout?: (template: ProgramTemplate, dayOffset: number, clientId: string, date: string) => Promise<{ copied: number; skipped: number }>;
  onFlush?: () => Promise<boolean>;
  blankRequest?: number;
}> = ({ clients, client, onApply, onCopyWorkout, onFlush, blankRequest = 0 }) => {
  const { templates, designerNames, ready, loading, error, reload, save, update, remove } = useProgramTemplates();
  const [name, setName] = useState('');
  const [templateQuery, setTemplateQuery] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [standaloneOpen, setStandaloneOpen] = useState(false);
  const [scope, setScope] = useState<'week' | 'program'>('week');
  const [sourceDate, setSourceDate] = useState(todayISO());
  const [startDate, setStartDate] = useState(todayISO());
  const [selectedId, setSelectedId] = useState('');
  const [targets, setTargets] = useState<string[]>(client ? [client.id] : []);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [showAllTargets, setShowAllTargets] = useState(false);
  const [editingSnapshot, setEditingSnapshot] = useState<ProgramTemplate | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const savingEditRef = useRef(false);
  const [duplicatingSource, setDuplicatingSource] = useState<ProgramTemplate | null>(null);
  const [duplicateName, setDuplicateName] = useState('');
  const [savingDuplicate, setSavingDuplicate] = useState(false);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  const savingDuplicateRef = useRef(false);
  // Copy-one-workout editor in the preview: keyed by template day, so two
  // forms never fight over one destination day.
  const [copyTarget, setCopyTarget] = useState<{ offset: number; workoutId: string; clientId: string; date: string } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const lastBlankRequest = useRef(blankRequest);
  useEffect(() => {
    if (!ready || blankRequest === lastBlankRequest.current) return;
    lastBlankRequest.current = blankRequest;
    if (busy || editingSnapshot || duplicatingSource || standaloneOpen) return;
    setStandaloneOpen(true); setCreateOpen(false); setFeedback('');
  }, [ready, blankRequest, busy, editingSnapshot, duplicatingSource, standaloneOpen]);
  if (!ready) {
    if (!error) {
      return <p role="status" className="text-sm text-gray-500 mb-4">Loading program templates…</p>;
    }
    return (
      <div className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-6 mb-6 flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="text-sm text-gray-600 min-w-0">
          {loading ? 'Loading program templates…' : 'Program templates could not load.'}
        </p>
        <button
          type="button"
          disabled={loading}
          onClick={() => void reload()}
          className="min-h-[44px] border border-gray-200 rounded-xl px-4 text-sm font-medium text-[#111827] hover:bg-gray-50 disabled:opacity-50"
        >
          {loading ? 'Retrying…' : 'Retry'}
        </button>
      </div>
    );
  }
  const selected = templates.find((t) => t.id === selectedId) ?? templates[0];
  const designerName = selected ? designerNames[selected.id] ?? null : null;
  const previewData = selected ? groupTemplateDaysByWeek(selected) : null;
  const firstTemplateOffset = selected ? Math.min(...selected.days.map(d => d.offset)) : 0;
  const previewScopeLabel =
    selected?.scope === 'program'
      ? '12 weeks'
      : selected?.scope === 'week'
      ? 'One week'
      : selected?.scope ?? '';
  const operationLocked = standaloneOpen || busy || savingEdit || !!editingSnapshot || savingDuplicate || !!duplicatingSource;
  const saveNew = async () => {
    if (operationLocked || !client) return;
    try {
      const template = createProgramTemplate(client, name, scope, sourceDate);
      setBusy(true);
      await save(template);
      setSelectedId(template.id);
      setName('');
      setFeedback(`Saved ${template.days.length} workouts as ${template.name}.`);
    } catch (e) { setFeedback(e instanceof Error ? e.message : 'Could not save template.'); }
    finally { setBusy(false); }
  };
  const activeTargets = targets.filter((id) => clients.some((c) => c.id === id));
  const visibleTargets = showAllTargets ? clients : clients.filter((c,i) => i < 5 || activeTargets.includes(c.id));
  const apply = async () => {
    if (operationLocked) return;
    if (!selected || !activeTargets.length) { setFeedback('Choose a template and at least one client.'); return; }
    try {
      setBusy(true);
      const preview = await onApply(selected, activeTargets, startDate);
      if (onFlush && preview.copied > 0) {
        const saved = await onFlush();
        if (!saved) {
          setFeedback('Workouts could not be saved to the server yet. Retry save before leaving.');
          return;
        }
      }
      setFeedback(`Applied ${preview.copied} workouts to ${activeTargets.length} clients. ${preview.skipped} already applied.`);
    } catch (e) { setFeedback(e instanceof Error ? e.message : 'Unable to apply template.'); }
    finally { setBusy(false); }
  };
  const copyWorkoutToClient = async (offset: number, clientId: string, date: string) => {
    if (!selected || !onCopyWorkout || operationLocked || copyBusy) return;
    try {
      setCopyBusy(true);
      const preview = await onCopyWorkout(selected, offset, clientId, date);
      if (onFlush && preview.copied > 0) {
        const saved = await onFlush();
        if (!saved) {
          setFeedback('Workouts could not be saved to the server yet. Retry save before leaving.');
          return;
        }
      }
      setCopyTarget(null);
      setFeedback(preview.copied > 0
        ? `Copied to ${clients.find(c => c.id === clientId)?.name ?? 'the client'} on ${date}.`
        : 'That day already has a workout, so nothing was copied or overwritten.');
    } catch (e) { setFeedback(e instanceof Error ? e.message : 'Could not copy this workout.'); }
    finally { setCopyBusy(false); }
  };
  const startEditing = () => {
    if (!selected || operationLocked || savingEditRef.current) return;
    setEditingSnapshot(JSON.parse(JSON.stringify(selected)) as ProgramTemplate);
    setEditError(null);
    setFeedback('');
  };
  const handleSaveEdit = async (draft: ProgramTemplate) => {
    if (savingEditRef.current || !editingSnapshot) return;
    savingEditRef.current = true;
    setSavingEdit(true);
    setEditError(null);
    setFeedback('');
    try {
      const savedTemplate = await update(draft, editingSnapshot);
      setEditingSnapshot(null);
      setSelectedId(savedTemplate.id);
      setFeedback(`Updated template ${savedTemplate.name}.`);
    } catch (e) {
      setEditError(e instanceof Error ? e.message : 'Could not save template changes.');
    } finally {
      savingEditRef.current = false;
      setSavingEdit(false);
    }
  };
  const handleCancelEdit = () => {
    if (savingEditRef.current || savingEdit) return;
    setEditingSnapshot(null);
    setEditError(null);
  };
  const startDuplicating = () => {
    if (!selected || operationLocked || savingDuplicateRef.current) return;
    const baseName = selected.name?.trim() ? selected.name.trim() : 'Untitled template';
    setDuplicatingSource(JSON.parse(JSON.stringify(selected)) as ProgramTemplate);
    setDuplicateName(`${baseName} (Copy)`);
    setDuplicateError(null);
    setFeedback('');
  };
  const handleCreateDuplicate = async () => {
    if (savingDuplicateRef.current || !duplicatingSource) return;
    if (!duplicateName.trim()) {
      setDuplicateError('Enter a template name.');
      return;
    }
    savingDuplicateRef.current = true;
    setSavingDuplicate(true);
    setDuplicateError(null);
    setFeedback('');
    try {
      const copy = duplicateProgramTemplate(duplicatingSource, duplicateName);
      await save(copy);
      setDuplicatingSource(null);
      setDuplicateName('');
      setDuplicateError(null);
      setSelectedId(copy.id);
      setFeedback(`Created template copy ${copy.name}.`);
    } catch (e) {
      setDuplicateError(e instanceof Error && e.message.trim() ? e.message : 'Could not duplicate template.');
    } finally {
      savingDuplicateRef.current = false;
      setSavingDuplicate(false);
    }
  };
  const handleCancelDuplicate = () => {
    if (savingDuplicateRef.current || savingDuplicate) return;
    setDuplicatingSource(null);
    setDuplicateName('');
    setDuplicateError(null);
  };
  return (
    <section className="pf-template-gallery bg-white rounded-2xl border border-gray-100 p-3 sm:p-4 space-y-3 mb-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-[#111827] flex items-center gap-2"><Layers className="w-5 h-5"/> Templates</h2>
        <div className="flex flex-wrap items-center gap-2"><label className="pf-template-search"><Search className="w-4 h-4"/><input aria-label="Search templates" placeholder="Search templates" value={templateQuery} onChange={e => setTemplateQuery(e.target.value)} /></label>{client && <button type="button" aria-expanded={createOpen} disabled={operationLocked} className="pf-program-secondary" onClick={() => setCreateOpen(v => !v)}><Plus className="w-4 h-4"/> Create template</button>}<button type="button" disabled={operationLocked} className="pf-program-primary" onClick={() => { setStandaloneOpen(true); setCreateOpen(false); setFeedback(''); }}>Blank template</button></div>
      </div>
      {standaloneOpen && <StandaloneTemplateBuilder onCancel={() => setStandaloneOpen(false)} onSave={async template => { await save(template); setSelectedId(template.id); setStandaloneOpen(false); setShowPreview(true); setFeedback(`Saved ${template.days.length} workouts as ${template.name}.`); }} />}
      <div className="pf-template-cards" aria-label="Saved program templates">
        {templates.filter(t => t.name.toLowerCase().includes(templateQuery.trim().toLowerCase())).map(t => {
          const Icon = /leg|lower|squat|glute|mobility|hip/i.test(t.name) ? Activity : Dumbbell;
          return <button type="button" key={t.id} disabled={operationLocked} aria-pressed={selected?.id === t.id} aria-label={`Select template ${t.name}`} onClick={() => { setSelectedId(t.id); setShowPreview(true); }} className="pf-template-card">
            <span className="pf-template-icon"><Icon size={27} aria-hidden="true"/></span>
            <span className="pf-template-info"><strong>{t.name}</strong><small>{t.scope === 'program' ? '12 weeks' : '1 week'} · {t.days.length} {t.days.length === 1 ? 'workout' : 'workouts'}</small></span>
            <span aria-hidden="true" className="pf-template-plus">+</span>
          </button>;
        })}
        {!templates.length && <button type="button" disabled={operationLocked} className="pf-template-empty" onClick={() => setStandaloneOpen(true)}><Plus className="w-6 h-6"/> Create your first template</button>}
        {templates.length > 0 && !templates.some(t => t.name.toLowerCase().includes(templateQuery.trim().toLowerCase())) && <p className="text-sm text-gray-500">No matching templates.</p>}
      </div>
      <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 ${createOpen && client ? '' : 'hidden'}`}>
        <label className="min-w-0 text-xs font-semibold text-gray-600">Template name
          <input aria-label="Template name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Template name" className="mt-1 block w-full min-h-[44px] border rounded-xl px-3 text-base" />
        </label>
        <label className="min-w-0 text-xs font-semibold text-gray-600">Length
          <select aria-label="Template length" value={scope} onChange={(e) => setScope(e.target.value as 'week' | 'program')} className="mt-1 block w-full min-h-[44px] border rounded-xl px-3 text-base"><option value="week">One week</option><option value="program">12 weeks</option></select>
        </label>
        <label className="min-w-0 text-xs font-semibold text-gray-600">Source week
          <input aria-label="Source week" type="date" value={sourceDate} onChange={(e) => setSourceDate(e.target.value)} className="mt-1 block w-full min-h-[44px] border rounded-xl px-3 text-base" />
        </label>
        <div className="flex items-end"><button type="button" disabled={operationLocked} onClick={() => void saveNew()} className="w-full min-h-[44px] bg-[#111827] text-white px-4 rounded-xl font-semibold text-sm disabled:opacity-50">Save as template</button></div>
      </div>
      {templates.length > 0 && selected && (
        <div className="pf-template-controls border-t border-gray-100 pt-3 space-y-2 min-w-0">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="min-w-0 text-xs font-semibold text-gray-600">Saved template
              <select aria-label="Saved template" disabled={operationLocked} value={selected.id} onChange={(e) => setSelectedId(e.target.value)} className="mt-1 w-full min-h-[44px] border rounded-xl px-3 text-base disabled:opacity-60">{templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.days.length} workouts)</option>)}</select>
            </label>
            <label className="min-w-0 text-xs font-semibold text-gray-600">Start date
              <input aria-label="Start date" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="mt-1 block w-full min-h-[44px] border rounded-xl px-3 text-base" />
            </label>
          </div>
          {clients.length === 0 && <p className="text-sm text-gray-500">Create templates now and apply them after clients are assigned to you.</p>}
          <fieldset className="min-w-0 pf-template-targets"><legend className="text-xs font-semibold text-gray-600 mb-2">Apply to clients</legend>
            <div className="pf-template-client-chips">
              {visibleTargets.map((c) => <label key={c.id} className="pf-template-client-chip flex items-center gap-2 min-w-0 text-sm"><input type="checkbox" checked={targets.includes(c.id)} onChange={(e) => setTargets((prev) => e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id))} /><span className="truncate" title={c.name}>{c.name}</span></label>)}
              {clients.length > 5 && (showAllTargets || visibleTargets.length < clients.length) && <button type="button" aria-expanded={showAllTargets} onClick={()=>setShowAllTargets(v=>!v)} className="pf-program-secondary">{showAllTargets ? "Show less" : `+ ${clients.length-visibleTargets.length} more`}</button>}
            </div>
          </fieldset>
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={operationLocked || !activeTargets.length} onClick={() => void apply()} className="min-h-[44px] bg-[#FFC809] text-[#111827] font-bold text-sm px-5 rounded-xl disabled:opacity-50">Apply template</button>
            <button
              type="button"
              aria-expanded={showPreview}
              aria-controls="program-template-preview"
              onClick={() => setShowPreview((prev) => !prev)}
              className="min-h-[44px] border border-gray-200 rounded-xl px-4 text-sm font-medium text-[#111827] hover:bg-gray-50"
            >
              <Eye className="inline w-4 h-4 mr-1" aria-hidden="true"/> {showPreview ? 'Hide preview' : 'Show preview'}
            </button>
            <ActionDropdown label="Template actions" items={[
              { label: 'Edit template', onSelect: startEditing, disabled: operationLocked },
              { label: 'Duplicate template', onSelect: startDuplicating, disabled: operationLocked },
              { label: 'Delete template', disabled: operationLocked, destructive: true,
                onSelect: () => {
                  if (!selected || !window.confirm(`Delete template ${selected.name}?`)) return;
                  void (async () => {
                    try {
                      setBusy(true);
                      await remove(selected.id);
                      setSelectedId('');
                      setFeedback('Template deleted.');
                    } catch {
                      setFeedback('Could not delete template.');
                    } finally {
                      setBusy(false);
                    }
                  })();
                }
              }
            ]} />
          </div>
          <p
            id="program-template-designer"
            className="text-xs text-gray-500 min-w-0 max-w-full [overflow-wrap:anywhere]"
          >
            Designer:{' '}
            <span className={designerName ? 'font-medium text-gray-700' : 'text-gray-500'}>
              {designerName ?? DESIGNER_UNAVAILABLE_LABEL}
            </span>
          </p>
          {duplicatingSource && (
            <form
              id="program-template-duplicate"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateDuplicate();
              }}
              className="rounded-xl border border-gray-200 bg-[#F7F8FA] p-4 space-y-3 min-w-0 max-w-full"
            >
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                  Duplicate template
                </h3>
                <p className="text-xs text-gray-500 min-w-0 max-w-full [overflow-wrap:anywhere]">
                  Source: {duplicatingSource.name?.trim() || 'Untitled template'}
                </p>
              </div>
              <label className="block min-w-0 text-xs font-semibold text-gray-600">
                Copy name
                <input
                  type="text"
                  aria-label="Copy name"
                  aria-invalid={duplicateError ? 'true' : undefined}
                  value={duplicateName}
                  disabled={savingDuplicate}
                  onChange={(e) => {
                    setDuplicateName(e.target.value);
                    if (duplicateError) setDuplicateError(null);
                  }}
                  className="mt-1 block w-full min-w-0 min-h-[44px] bg-white border border-gray-200 rounded-xl px-3 py-2 text-base text-[#111827] disabled:opacity-60"
                />
              </label>
              {duplicateError && (
                <p role="alert" className="text-xs font-medium text-red-600 min-w-0 max-w-full [overflow-wrap:anywhere]">
                  {duplicateError}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  disabled={savingDuplicate}
                  className="min-h-[44px] bg-[#111827] text-white px-4 rounded-xl text-sm font-semibold disabled:opacity-50"
                >
                  {savingDuplicate ? 'Creating copy…' : 'Create copy'}
                </button>
                <button
                  type="button"
                  disabled={savingDuplicate}
                  onClick={handleCancelDuplicate}
                  className="min-h-[44px] bg-white border border-gray-200 text-[#111827] px-4 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          {editingSnapshot && (
            <>
              <ProgramTemplateEditor
                key={`editor-${editingSnapshot.id}`}
                snapshot={editingSnapshot}
                saving={savingEdit}
                error={editError}
                onSave={handleSaveEdit}
                onCancel={handleCancelEdit}
              />
              {editError && /reload templates/i.test(editError) && (
                <div>
                  <button
                    type="button"
                    disabled={loading || savingEdit}
                    onClick={async () => {
                      setEditingSnapshot(null);
                      setEditError(null);
                      await reload();
                    }}
                    className="min-h-[44px] border border-gray-200 rounded-xl px-4 text-sm font-medium text-[#111827] hover:bg-gray-50 disabled:opacity-50"
                  >
                    {loading ? 'Reloading…' : 'Reload templates'}
                  </button>
                </div>
              )}
            </>
          )}
          {showPreview && previewData && (
            <div
              key={`preview-${selected.id}`}
              id="program-template-preview"
              role="region"
              aria-label="Template preview"
              className="pf-template-preview border border-gray-100 rounded-xl p-3 space-y-2 min-w-0"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2 min-w-0">
                <h3 className="text-sm font-bold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                  {selected.name?.trim() ? selected.name : 'Untitled template'}
                </h3>
                <p className="text-xs text-gray-500">
                  {previewScopeLabel ? `${previewScopeLabel} · ` : ''}
                  {previewData.totalWorkouts} {previewData.totalWorkouts === 1 ? 'workout' : 'workouts'}
                </p>
              </div>
              {previewData.totalWorkouts === 0 ? (
                <p className="text-sm text-gray-500">This template has no workouts.</p>
              ) : (
                <div className="space-y-3 min-w-0">
                  {previewData.weeks.map(([weekIndex, weekDays]) => (
                    <div key={weekIndex} className="rounded-xl border border-gray-100 bg-[#F7F8FA] p-3 space-y-2 min-w-0">
                      <div className="text-xs font-semibold text-gray-600">
                        Week {weekIndex >= 0 ? weekIndex + 1 : weekIndex}
                      </div>
                      <ul className="space-y-2 min-w-0">
                        {weekDays.map((day, dayIdx) => {
                          const workout = day?.workout;
                          const blocks = Array.isArray(workout?.blocks) ? workout.blocks : [];
                          const labels = orderLabels(
                            blocks.map((b) => ({ supersetWithPrevious: b?.supersetWithPrevious }))
                          );
                          const title =
                            typeof workout?.title === 'string' && workout.title.trim()
                              ? workout.title.trim()
                              : 'Untitled workout';
                          const focus =
                            typeof workout?.focus === 'string' && workout.focus.trim()
                              ? workout.focus.trim()
                              : '';
                          return (
                            <li
                              key={`${day?.offset ?? 0}-${workout?.id ?? dayIdx}`}
                              className="rounded-xl bg-white border border-gray-100 p-3 space-y-1.5 min-w-0"
                            >
                              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 min-w-0">
                                <span className="text-sm font-semibold text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                                  {title}
                                </span>
                                <span className="text-xs text-gray-500 shrink-0">
                                  {formatOffsetDay(day?.offset ?? 0)}
                                </span>
                              </div>
                              {focus && (
                                <p className="text-xs text-gray-500 min-w-0 max-w-full [overflow-wrap:anywhere]">{focus}</p>
                              )}
                              {blocks.length === 0 ? (
                                <p className="text-xs text-gray-400">No exercises in this workout.</p>
                              ) : (
                                <ul className="space-y-1 pt-1 min-w-0">
                                  {blocks.map((block, blockIdx) => {
                                    const exName =
                                      typeof block?.name === 'string' && block.name.trim()
                                        ? block.name.trim()
                                        : 'Unnamed exercise';
                                    const prescription = formatBlockPrescription(block);
                                    return (
                                      <li
                                        key={block?.id ?? blockIdx}
                                        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs text-gray-700 min-w-0"
                                      >
                                        <span className="font-medium text-[#111827] min-w-0 max-w-full [overflow-wrap:anywhere]">
                                          {labels[blockIdx] ? `${labels[blockIdx]}. ` : ''}
                                          {exName}
                                        </span>
                                        {prescription && (
                                          <span className="text-gray-600 tabular-nums min-w-0 max-w-full [overflow-wrap:anywhere]">
                                            {prescription}
                                          </span>
                                        )}
                                      </li>
                                    );
                                  })}
                                </ul>
                              )}
                              {onCopyWorkout && clients.length > 0 && (
                                <div className="pt-1.5 border-t border-gray-100 min-w-0">
                                  {copyTarget && copyTarget.offset === (day?.offset ?? -1) ? (
                                    <div className="flex flex-wrap items-end gap-2 min-w-0">
                                      <label className="text-xs font-semibold text-gray-600 min-w-[9rem] flex-1 min-w-0">Copy to client
                                        <select aria-label={`Copy ${title} to client`} disabled={copyBusy}
                                          className="mt-1 block w-full min-h-[44px] border rounded-xl px-3 text-base"
                                          value={copyTarget.clientId}
                                          onChange={e => setCopyTarget(prev => prev && prev.offset === copyTarget.offset
                                            ? { ...prev, clientId: e.target.value } : prev)}>
                                          <option value="">Choose client</option>
                                          {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                                        </select>
                                      </label>
                                      <label className="text-xs font-semibold text-gray-600 min-w-0">Date
                                        <input aria-label={`Copy ${title} to date`} type="date" disabled={copyBusy}
                                          className="mt-1 block min-h-[44px] border rounded-xl px-3 text-base"
                                          value={copyTarget.date}
                                          onChange={e => setCopyTarget(prev => prev && prev.offset === copyTarget.offset
                                            ? { ...prev, date: e.target.value } : prev)} />
                                      </label>
                                      <button type="button" disabled={copyBusy || operationLocked || !copyTarget.clientId || !copyTarget.date}
                                        onClick={() => void copyWorkoutToClient(copyTarget.offset, copyTarget.clientId, copyTarget.date)}
                                        className="min-h-[44px] pf-program-secondary">Copy workout</button>
                                      <button type="button" onClick={() => setCopyTarget(null)} disabled={copyBusy}
                                        className="min-h-[44px] text-xs font-semibold text-gray-600 underline">Cancel</button>
                                    </div>
                                  ) : (
                                    <button type="button" aria-label={`Copy ${title} to a client`} disabled={operationLocked || copyBusy}
                                      onClick={() => setCopyTarget({
                                        offset: day?.offset ?? -1,
                                        workoutId: workout?.id ?? '',
                                        clientId: client?.id ?? '',
                                        date: addDays(startDate, (day?.offset ?? 0) - firstTemplateOffset)
                                      })}
                                      className="min-h-[44px] text-xs font-semibold text-[#111827] underline">
                                      Copy to a client
                                    </button>
                                  )}
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {feedback && <p role="status" className="text-sm text-gray-700 min-w-0 max-w-full [overflow-wrap:anywhere]">{feedback}</p>}
    </section>
  );
};
