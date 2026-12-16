import { AthleteAnalytics } from '../AthleteAnalytics';
import React from 'react';
import { Check } from 'lucide-react';
import { ClientProfile } from '../../types';
import { EmptyProgress } from '../EmptyProgress';
import { GoalsPanel } from '../coach/GoalsPanel';
import { RecordsPanel } from '../RecordsPanel';
import { ClientProgressCharts } from './ClientProgressCharts';
import { BodyLab } from '../BodyLab';
import { BeforeAfter } from '../BeforeAfter';
import { WEIGHT_UNIT } from '../../lib/units';
import { getClientBodyCompAlert } from '../../lib/bodyCompAlerts';
import { WeeklyProgress } from '../WeeklyProgress';
import { LegacyProgressArchive } from '../LegacyProgressArchive';

interface ClientProgressViewProps {
  wide?: boolean;
  client: ClientProfile;
  onUpdateClient?: (c: ClientProfile) => void;
}

export const ClientProgressView: React.FC<ClientProgressViewProps> = ({
  client,
  onUpdateClient,
  wide = false
}) => {
  const bodyCompAlert = getClientBodyCompAlert(client);

  const phases = [
    { num: 1, name: 'Reposition', weeks: 'Wk 0–4' },
    { num: 2, name: 'Integrate', weeks: 'Wk 4–8' },
    { num: 3, name: 'Strength', weeks: 'Wk 8–12' },
    { num: 4, name: 'Performance', weeks: 'Wk 12+' }
  ];

  return (
    <div data-client-progress-layout className={`mx-auto w-full min-w-0 grid grid-cols-1 gap-3 pb-4 items-start ${wide ? 'max-w-lg md:max-w-none xl:grid-cols-2 lg:gap-4' : 'max-w-lg'}`}>
      {/* Page Title */}
      <div className={wide ? 'xl:col-span-2' : undefined}>
        <span className="text-xs font-semibold text-gray-500">
          {client.name} · Week {client.currentWeek}
        </span>
        <h1 className="text-2xl font-bold tracking-tight text-[#111827] mt-0.5">
          My Progress
        </h1>
      </div>
      <div className={wide ? 'min-w-0 xl:col-span-2' : 'min-w-0'}><AthleteAnalytics key={client.id} workouts={client.workouts ?? []} /></div>
      {bodyCompAlert && (
        <div
          role="region"
          aria-label={bodyCompAlert.title}
          className={`bg-[#FFFDF5] rounded-2xl p-4 sm:p-5 border border-[#FFC809]/60 shadow-[0_2px_14px_rgba(0,0,0,0.03)] ${wide ? 'xl:col-span-2' : ''}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
            <h2 className="text-sm font-bold text-[#111827]">{bodyCompAlert.title}</h2>
            <span className="bg-[#FEF3C7] text-[#92400E] text-xs font-semibold px-2.5 py-0.5 rounded-full tabular-nums">
              {bodyCompAlert.startMuscleMass.toFixed(1)} {WEIGHT_UNIT} → {bodyCompAlert.latestMuscleMass.toFixed(1)} {WEIGHT_UNIT} (-{bodyCompAlert.dropPercent.toFixed(1)}%)
            </span>
          </div>
          <p className="text-xs sm:text-sm text-gray-700 leading-relaxed">
            {bodyCompAlert.message}
          </p>
        </div>
      )}
      {(client.goals?.length ?? 0) > 0 && (
        <div className={wide ? 'min-w-0 xl:col-span-2' : 'min-w-0'}><GoalsPanel goals={client.goals!} assessments={client.assessments ?? []} /></div>
      )}
      <div data-client-progress-charts className={`min-w-0 ${wide ? 'xl:order-1' : ''}`}><ClientProgressCharts client={client} /></div>
      <div className={`min-w-0 ${wide ? 'xl:col-span-2 xl:order-3' : ''}`}><BodyLab client={client} compact={!wide} /></div>
      <div className={`min-w-0 ${wide ? 'xl:col-span-2 xl:order-4' : ''}`}><BeforeAfter client={client} /></div>
      <div data-client-progress-records className={`min-w-0 ${wide ? 'xl:order-2' : ''}`}><RecordsPanel client={client} onUpdateClient={onUpdateClient} by="client" /></div>

      {!client.assessments?.length && !client.workouts?.some(w=>w.blocks.some(b=>b.loggedSets.some(s=>s.completed&&(s.kg??0)>0&&(s.reps??0)>0))) && (
        <div className={wide ? 'xl:col-span-2 xl:order-5' : undefined}><EmptyProgress title="Your progress starts here" text="Complete assessments or log weighted workouts to see measured progress." /></div>
      )}
      <div className={wide?'xl:col-span-2 xl:order-5':undefined}>
          {/* 1. Phase Progress Card */}
      <div className="pf-surface bg-white rounded-2xl p-3 sm:p-4 shadow-[0_2px_14px_rgba(0,0,0,0.04)] border border-gray-100">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-bold text-[#111827]">Phase Progress</h2>
          <span className="bg-[#FEF3C7] text-[#92400E] text-xs font-semibold px-2.5 py-0.5 rounded-full">
            Week {client.currentWeek} of 12
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {phases.map((p) => {
            const isDone = p.num < client.phaseNumber;
            const isCurrent = p.num === client.phaseNumber;
            return (
              <div
                key={p.num}
                className={`p-2.5 rounded-xl border text-center ${
                  isCurrent
                    ? 'bg-[#FFF4CF] text-[#111827] border-[#E8B400]'
                    : isDone
                    ? 'bg-gray-50 text-[#111827] border-gray-200'
                    : 'bg-white text-gray-400 border-gray-100'
                }`}
              >
                <div className="flex items-center justify-center mb-1">
                  {isDone ? (
                    <div className="w-4 h-4 rounded-full bg-[#111827] text-white flex items-center justify-center">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </div>
                  ) : isCurrent ? (
                    <div className="w-3 h-3 rounded-full bg-[#FFC809]" />
                  ) : (
                    <div className="w-2.5 h-2.5 rounded-full bg-gray-200" />
                  )}
                </div>
                <div className="text-[11px] font-semibold break-words">{p.name}</div>
                <div
                  className={`text-[10px] ${
                    isCurrent ? 'text-[#854D0E]' : 'text-gray-600'
                  }`}
                >
                  {p.weeks}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      </div>
      <div className={wide?'xl:col-span-2 xl:order-6':undefined}><WeeklyProgress client={client}/><LegacyProgressArchive client={client}/></div>
    </div>
  );
};
