import { AthleteAnalytics } from '../AthleteAnalytics';
import React from 'react';
import { ChevronDown } from 'lucide-react';
import { ClientProfile } from '../../types';

import { AssessmentHistory } from './AssessmentHistory';
import { GoalsPanel } from './GoalsPanel';
import { RecordsPanel } from '../RecordsPanel';
import { ProgressCharts } from '../ProgressCharts';
import { PatternSpectrum } from '../PatternSpectrum';
import { BeforeAfter } from '../BeforeAfter';
import { WeeklyProgress } from '../WeeklyProgress';
import { LegacyProgressArchive } from '../LegacyProgressArchive';

interface ProgressViewProps {
  clients: ClientProfile[];
  client: ClientProfile;
  onSelectClientId: (id: string) => void;
  onUpdateClient?: (c: ClientProfile) => void;
}

const PHASES = [
  { week: 0, label: 'Week 0', sub: '(Reposition)' },
  { week: 4, label: 'Week 4', sub: '(Integrate)' },
  { week: 8, label: 'Week 8', sub: '(Strength)' },
  { week: 12, label: 'Week 12', sub: '(Performance)' }
];

export const ProgressView: React.FC<ProgressViewProps> = ({
  clients,
  client,
  onSelectClientId,
  onUpdateClient
}) => {
  const clampedWeek = Math.max(0, Math.min(12, Number.isFinite(client.currentWeek) ? client.currentWeek : 0));
  const progressPercent = (clampedWeek / 12) * 100;

  return (
    <div className="max-w-7xl mx-auto min-w-0">
      {/* Page Title matching Mockup 5: "Alex Carter · Progress" */}
      <div className="flex flex-wrap items-baseline gap-2 mb-8">
        <div className="relative inline-flex items-center">
          <select
            value={client.id}
            onChange={(e) => onSelectClientId(e.target.value)}
            className="appearance-none bg-transparent pr-7 text-2xl sm:text-[34px] font-bold tracking-tight text-[#111827] focus:outline-none cursor-pointer"
            aria-label="Select Client"
          >
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <ChevronDown className="w-5 h-5 text-gray-400 absolute right-0 pointer-events-none" />
        </div>
        <span className="text-2xl sm:text-[34px] font-normal text-[#111827]">
          · Progress
        </span>
      </div>

      <AthleteAnalytics key={client.id} workouts={client.workouts ?? []} coach />
      {client.assessments?.length ? (
        <>
            <GoalsPanel
              goals={client.goals ?? []}
              assessments={client.assessments}
              onDelete={onUpdateClient ? (id) => onUpdateClient({ ...client, goals: (client.goals ?? []).filter((g) => g.id !== id) }) : undefined}
              emptyText="No goals yet. Tap the note icon next to any measure below to add a note or set a goal."
            />
            <AssessmentHistory key={client.id} assessments={client.assessments} client={client} onUpdateClient={onUpdateClient} />
          </>
      ) : <p className="text-sm text-gray-500 mb-4">No assessments for {client.name} yet</p>}
      <ProgressCharts key={`charts-${client.id}`} client={client} onUpdateClient={onUpdateClient} />
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
          <PatternSpectrum client={client} />
          <RecordsPanel client={client} onUpdateClient={onUpdateClient} by="coach" />
        </div>
        <BeforeAfter key={`ba-${client.id}`} client={client} />

      {/* Phase Timeline (Week 0 / 4 / 8 / 12) matching Mockup 5 */}
      <div className="bg-white rounded-2xl p-6 sm:p-8 shadow-[0_2px_14px_rgba(0,0,0,0.04)] border border-gray-100 mb-6">
        <div className="w-full min-w-0 pt-2 pb-2 px-1 sm:px-6 relative">
          <div className="text-center mb-7"><span className="inline-flex rounded-full border border-gray-200 bg-white px-3 py-1 text-xs font-medium text-[#111827]">You are here · Week {clampedWeek}</span></div>
          {/* Base Track */}
          <div className="relative h-[3px] bg-gray-200 w-full rounded-full">
            {/* Completed Black Track */}
            <div
              className="absolute left-0 top-0 bottom-0 bg-[#111827] rounded-full transition-all"
              style={{ width: `${progressPercent}%` }}
            />

            {/* Phase Milestone Dots (0, 4, 8, 12) */}
            {PHASES.map((phase) => {
              const posPct = (phase.week / 12) * 100;
              const isReached = clampedWeek >= phase.week;
              return (
                <div
                  key={phase.week}
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 flex flex-col items-center"
                  style={{ left: `${posPct}%` }}
                >
                  <div
                    className={`w-3.5 h-3.5 rounded-full transition-colors ${
                      isReached ? 'bg-[#111827]' : 'bg-gray-300'
                    }`}
                  />
                </div>
              );
            })}

            {/* Current Week Yellow Indicator Dot + Floating Callout Badge */}
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 flex flex-col items-center"
              style={{ left: `${progressPercent}%` }}
            >
              <div className="w-4 h-4 rounded-full bg-[#FFC809] ring-4 ring-[#FFC809]/25" />
            </div>
          </div>

          {/* Phase Labels Below Track */}
          <div className="grid grid-cols-4 mt-4 text-center">
            {PHASES.map((phase, idx) => {
              const alignClass =
                idx === 0
                  ? 'text-left'
                  : idx === PHASES.length - 1
                  ? 'text-right'
                  : 'text-center';
              return (
                <div key={phase.week} className={alignClass}>
                  <div className="text-[10px] sm:text-sm font-medium text-[#111827] break-words">
                    {phase.label}
                  </div>
                  <div className="text-[10px] sm:text-sm text-gray-500 break-words">
                    {phase.sub}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <WeeklyProgress client={client} />
      <LegacyProgressArchive client={client} coachOnly />
    </div>
  );
};
