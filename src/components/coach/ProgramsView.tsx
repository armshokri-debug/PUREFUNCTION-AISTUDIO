import React, { useRef, useState } from 'react';
import { Plus, Layers, CalendarDays } from 'lucide-react';
import { ClientProfile } from '../../types';
import type { SyncState } from '../../cloud/useClientsStore';
import { WorkoutBuilderView } from './WorkoutBuilderView';
import { ProgramTemplates } from './ProgramTemplates';
import { ProgramTemplate } from '../../lib/programTemplates';
import { TrainerProgramLibrary } from './TrainerProgramLibrary';
import { scrollToWorkspaceControl } from '../../lib/useNavigationEntrance';
import type { WorkoutSelectionOutcome, WorkoutSelectionPair } from '../../lib/workoutSelection';

/** 12-week programs: pick a client, build week by week with the library beside the calendar. */
interface ProgramsViewProps {
  clients: ClientProfile[];
  client: ClientProfile;
  onSelectClientId: (id: string) => void;
  onUpdateClient: (c: ClientProfile) => void;
  syncState?: SyncState;
  onFlush?: () => Promise<boolean>;
  onApplyTemplate: (template: ProgramTemplate, ids: string[], start: string) => Promise<{ copied: number; skipped: number }>;
  onCopyTemplateWorkout?: (template: ProgramTemplate, dayOffset: number, clientId: string, date: string) => Promise<{ copied: number; skipped: number }>;
  onCopyWorkoutSelection?: (sourceClientId: string, targetClientId: string, pairs: WorkoutSelectionPair[]) => Promise<WorkoutSelectionOutcome>;
  onMoveWorkoutSelection?: (sourceClientId: string, targetClientId: string, pairs: WorkoutSelectionPair[]) => Promise<WorkoutSelectionOutcome>;
  onLoadCopyTarget?: (clientId: string) => Promise<boolean>;
  onAssigned?: () => void;
}
const LegacyProgramsView: React.FC<ProgramsViewProps> = ({ clients, client, onSelectClientId, onUpdateClient, onApplyTemplate, onCopyTemplateWorkout, onCopyWorkoutSelection, onMoveWorkoutSelection, onLoadCopyTarget, syncState, onFlush }) => {
  const builderRef = useRef<HTMLDivElement>(null);
  const templateRef = useRef<HTMLDivElement>(null);
  const [blankRequest, setBlankRequest] = useState(0);
  const openBlank = () => { setBlankRequest(n => n + 1); scrollToWorkspaceControl(templateRef.current); };
  return (
  <div className="pf-program-redesign max-w-[1500px] mx-auto">
    <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div>
        <h1 className="text-2xl sm:text-[34px] font-bold tracking-tight text-[#111827]">Programs</h1>

      </div>
      <div className="flex flex-wrap items-center gap-2"><select
        value={client.id}
        onChange={(e) => onSelectClientId(e.target.value)}
        aria-label="Program for client"
        className="border border-gray-200 rounded-full px-4 py-2.5 bg-white text-sm font-semibold text-[#111827] cursor-pointer"
      >
        {clients.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select><button type="button" className="pf-gold-action pf-glass-button min-h-[44px] rounded-full px-4 inline-flex items-center gap-2 font-semibold text-sm" onClick={openBlank}><Plus className="w-4 h-4"/> New program</button></div>
    </div>
    <div className="pf-program-create"><span className="font-bold">Create program</span><button type="button" onClick={() => scrollToWorkspaceControl(templateRef.current)} className="pf-program-primary"><Layers className="w-4 h-4"/> From template</button><button type="button" className="pf-program-secondary" onClick={openBlank}><Plus className="w-4 h-4"/> Blank</button><button type="button" onClick={() => scrollToWorkspaceControl(builderRef.current)} className="pf-program-secondary"><CalendarDays className="w-4 h-4"/> Client calendar</button></div>
    <div ref={templateRef}><ProgramTemplates key={client.id} blankRequest={blankRequest} clients={clients} client={client} onApply={onApplyTemplate} onCopyWorkout={onCopyTemplateWorkout} onFlush={onFlush} /></div>
    <div ref={builderRef} className="pf-embed pf-programs pf-program-calendar"><div className="pf-program-calendar-title"><h2 className="text-lg font-bold">Program for {client.name.split(' ')[0]}</h2></div>
      <WorkoutBuilderView clients={[client]} client={client} onSelectClientId={() => {}} onUpdateClient={onUpdateClient} syncState={syncState} onFlush={onFlush} onLoadCopyTarget={onLoadCopyTarget} onCopyWorkoutSelection={onCopyWorkoutSelection} onMoveWorkoutSelection={onMoveWorkoutSelection} />
    </div>
  </div>
  );
};

export function ProgramsView(props: ProgramsViewProps) {
  const [calendarVisited, setCalendarVisited] = useState(false);
  return <div className="max-w-[1500px] mx-auto space-y-3">
    <TrainerProgramLibrary clients={props.clients} client={props.client} onFlush={props.onFlush}
      onAssigned={props.onAssigned} fallback={<LegacyProgramsView {...props} />} footer={<section className="space-y-2" aria-label="Client program review">
      <label className="block text-sm font-semibold">Review client program
        <select aria-label="Review client program" className="block w-full min-h-[44px] rounded-xl border border-gray-200 bg-white px-3" value={props.client.id}
          onChange={event => props.onSelectClientId(event.target.value)}>
          {props.clients.map(client => <option key={client.id} value={client.id}>{client.name}</option>)}
        </select>
      </label>
      <details className="pf-embed rounded-2xl bg-white border border-gray-100 p-4"
        onToggle={(event) => { if (event.currentTarget.open) setCalendarVisited(true); }}>
      <summary className="min-h-[44px] cursor-pointer font-semibold">Client calendar · {props.client.name}</summary>
      {calendarVisited && <WorkoutBuilderView clients={props.clients} client={props.client} onSelectClientId={props.onSelectClientId}
        onUpdateClient={props.onUpdateClient} onFlush={props.onFlush} syncState={props.syncState}
        copyTargets={props.clients} onLoadCopyTarget={props.onLoadCopyTarget} onCopyWorkoutSelection={props.onCopyWorkoutSelection} onMoveWorkoutSelection={props.onMoveWorkoutSelection} />}
    </details></section>} />
  </div>;
}
