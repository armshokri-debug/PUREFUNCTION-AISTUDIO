import React, { useRef } from 'react';
import { Plus } from 'lucide-react';
import { ClientProfile } from '../../types';
import type { SyncState } from '../../cloud/useClientsStore';
import { WorkoutBuilderView } from './WorkoutBuilderView';
import { ProgramTemplates } from './ProgramTemplates';
import { ProgramTemplate } from '../../lib/programTemplates';

/** 12-week programs: pick a client, build week by week with the library beside the calendar. */
export const ProgramsView: React.FC<{
  clients: ClientProfile[];
  client: ClientProfile;
  onSelectClientId: (id: string) => void;
  onUpdateClient: (c: ClientProfile) => void;
  syncState?: SyncState;
  onFlush?: () => Promise<boolean>;
  onApplyTemplate: (template: ProgramTemplate, ids: string[], start: string) => void;
}> = ({ clients, client, onSelectClientId, onUpdateClient, onApplyTemplate, syncState, onFlush }) => {
  const builderRef = useRef<HTMLDivElement>(null);
  const templateRef = useRef<HTMLDivElement>(null);
  return (
  <div className="pf-program-redesign max-w-[1500px] mx-auto">
    <div className="flex flex-wrap items-end justify-between gap-3 mb-5">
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
      </select><button type="button" className="pf-gold-action pf-glass-button min-h-[44px] rounded-full px-4 inline-flex items-center gap-2 font-semibold text-sm" onClick={() => builderRef.current?.scrollIntoView({block: 'start', behavior: 'smooth'})}><Plus className="w-4 h-4"/> New program</button></div>
    </div>
    <div className="pf-program-create"><span className="font-bold">Create program</span><button type="button" onClick={() => templateRef.current?.scrollIntoView({block: 'start', behavior: 'smooth'})} className="pf-program-primary">From template</button><button type="button" onClick={() => builderRef.current?.scrollIntoView({block: 'start', behavior: 'smooth'})} className="pf-program-secondary">Build program</button></div>
    <div ref={templateRef}><ProgramTemplates key={client.id} clients={clients} client={client} onApply={onApplyTemplate} onFlush={onFlush} /></div>
    <div ref={builderRef} className="pf-embed pf-programs pf-program-calendar"><div className="pf-program-calendar-title"><h2 className="text-lg font-bold">Program for {client.name.split(' ')[0]}</h2></div>
      <WorkoutBuilderView clients={[client]} client={client} onSelectClientId={() => {}} onUpdateClient={onUpdateClient} syncState={syncState} onFlush={onFlush} />
    </div>
  </div>
  );
};
