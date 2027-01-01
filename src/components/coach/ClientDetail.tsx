import React, { Suspense, lazy, useState } from 'react';
import { PostureReports } from '../PostureReports';
import { ArrowLeft } from 'lucide-react';
import { ClientProfile, ClientSection, Exercise } from '../../types';
import type { SyncState } from '../../cloud/useClientsStore';
import { ClientAvatar } from '../VisualAssets';
import { WorkoutBuilderView } from './WorkoutBuilderView';
import { NewAssessmentView } from './NewAssessmentView';
import { MonthlyReportView } from './MonthlyReportView';
import { ProgressView } from './ProgressView';
import { AssessmentHistory } from './AssessmentHistory';
import { GoalsPanel } from './GoalsPanel';
import { NotesPanel } from './NotesPanel';
import { WorkoutHistory } from './WorkoutHistory';
import { BodyLab } from '../BodyLab';
// Lazy: NutritionPanel pulls the food diary + local food catalog; keep it out of the client-page chunk.
const NutritionPanel = lazy(() => import('../NutritionPanel').then((m) => ({ default: m.NutritionPanel })));
import { AssessmentSummary } from './AssessmentSummary';
import { SpectrumOfPatterns } from './SpectrumOfPatterns';
import { ClientWorkspaceNavigation } from './ClientWorkspaceNavigation';
import { ClientTrainingContext } from './ClientTrainingContext';
import { TrainerProgramLibrary } from './TrainerProgramLibrary';
import { useNavigationEntrance } from '../../lib/useNavigationEntrance';
import type { WorkoutSelectionOutcome, WorkoutSelectionPair } from '../../lib/workoutSelection';
export { CLIENT_WORKSPACE_SECTIONS as SECTIONS } from './ClientWorkspaceNavigation';

type ExSub = 'program' | 'history';
type AsSub = 'overview' | 'new' | 'report';

const Sub: React.FC<{ items: { id: string; label: string }[]; value: string; onChange: (v: string) => void }> = ({ items, value, onChange }) => (
  <div className="pf-subnav flex flex-wrap min-w-0 gap-1 mb-2 no-print">
    {items.map((i) => (
      <button
        key={i.id}
        onClick={() => onChange(i.id)}
        aria-current={value === i.id ? 'page' : undefined}
        className={`min-h-[44px] px-4 py-2 rounded-full text-[13px] font-semibold border whitespace-nowrap cursor-pointer pf-navigation-action ${
          value === i.id ? 'bg-[#FFC809] border-[#FFC809] text-[#111827]' : 'bg-white border-gray-200 text-gray-600 hover:text-[#111827]'
        }`}
      >
        {i.label}
      </button>
    ))}
  </div>
);

/** One client: header + shared workspace navigation. */
export const ClientDetail: React.FC<{
  client: ClientProfile;
  section: ClientSection;
  onSection: (s: ClientSection) => void;
  onBack: () => void;
  onUpdateClient: (c: ClientProfile) => void;
  syncState?: SyncState;
  onFlush?: () => Promise<boolean>;
  onAssigned?: () => void;
  onAddExercise: (clientId: string, date: string, exercise: Exercise) => void;
  /** Other clients the coach may copy a workout selection to from this builder. */
  copyTargets?: ClientProfile[];
  onLoadCopyTarget?: (clientId: string) => Promise<boolean>;
  onCopyWorkoutSelection?: (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<WorkoutSelectionOutcome>;
  onMoveWorkoutSelection?: (
    sourceClientId: string,
    targetClientId: string,
    pairs: WorkoutSelectionPair[]
  ) => Promise<WorkoutSelectionOutcome>;
}> = ({ client, section, onSection, onBack, onUpdateClient, syncState, onFlush, onAssigned, copyTargets, onLoadCopyTarget, onCopyWorkoutSelection, onMoveWorkoutSelection }) => {
  const [exSub, setExSub] = useState<ExSub>('program');
  const [asSub, setAsSub] = useState<AsSub>('overview');
  const [assignOpen, setAssignOpen] = useState(false);
  const entrance = useNavigationEntrance<HTMLDivElement>(section === 'exercises' ? section + ':' + exSub
    : section === 'assessment' ? section + ':' + asSub : section);
  const one = [client];
  const noop = () => {};
  const assessments = client.assessments ?? [];

  return (
    <div className="max-w-[1500px] mx-auto w-full min-w-0">
      <div className="flex items-center gap-3 mb-3 no-print">
        <button onClick={onBack} aria-label="All clients" className="w-11 h-11 rounded-full bg-white border border-gray-200 flex items-center justify-center hover:bg-gray-50 cursor-pointer shrink-0">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <ClientAvatar name={client.name} photoUrl={client.photoUrl} />
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#111827] truncate">{client.name}</h1>
          <p className="text-sm text-gray-500 truncate">
            Week {client.currentWeek} · Phase {client.phaseNumber} · {client.phaseName}
            {client.email ? ` · ${client.email}` : ''}
          </p>
        </div>
      </div>

      <div className="min-w-0 mb-3 no-print">
        <ClientWorkspaceNavigation variant="detail" activeSection={section} onSelect={onSection} />
      </div>

      <div ref={entrance} className="pf-embed" data-client-workspace-panel={section}>
        {section === 'exercises' && (
          <>
            <Sub
              items={[
                { id: 'program', label: 'Program' },
                { id: 'history', label: 'History' }
              ]}
              value={exSub}
              onChange={(v) => setExSub(v as ExSub)}
            />
            {exSub === 'program' && <>
              <button type="button" className="pf-program-secondary min-h-[44px] mb-3" aria-expanded={assignOpen} onClick={() => setAssignOpen(!assignOpen)}>Assign to Client</button>
              {assignOpen && <TrainerProgramLibrary assignmentOnly clients={one} client={client} onFlush={onFlush} onAssigned={onAssigned}
                fallback={<p className="text-sm text-gray-600">Use Programs to apply a saved template.</p>} />}
              <WorkoutBuilderView clients={one} client={client} onSelectClientId={noop} onUpdateClient={onUpdateClient} syncState={syncState} onFlush={onFlush}
                copyTargets={copyTargets} onLoadCopyTarget={onLoadCopyTarget} onCopyWorkoutSelection={onCopyWorkoutSelection} onMoveWorkoutSelection={onMoveWorkoutSelection} />
            </>}
            {exSub === 'history' && <WorkoutHistory client={client} />}
          </>
        )}

        {section === 'assessment' && (
          <>
            <Sub
              items={[
                { id: 'overview', label: 'Overview' },
                { id: 'new', label: assessments.length ? 'New assessment' : 'Start assessment' },
                { id: 'report', label: 'Reports' }
              ]}
              value={asSub}
              onChange={(v) => setAsSub(v as AsSub)}
            />
            {asSub === 'overview' && (
              <>
                <PostureReports clientId={client.id} />
                <AssessmentSummary client={client} />
                <SpectrumOfPatterns client={client} onUpdateClient={onUpdateClient} />
                <BodyLab client={client} onUpdateClient={onUpdateClient} />
                {assessments.length > 0 ? (
                  <AssessmentHistory key={client.id} assessments={assessments} client={client} onUpdateClient={onUpdateClient} />
                ) : (
                  <div className="bg-white rounded-[28px] border border-gray-100 p-6 text-sm text-gray-500">
                    No completed assessment yet.{' '}
                    <button onClick={() => setAsSub('new')} className="font-semibold text-[#111827] underline cursor-pointer">
                      Start the first one
                    </button>
                  </div>
                )}
              </>
            )}
            {asSub === 'new' && (
              <NewAssessmentView clients={one} client={client} onSelectClientId={noop} onUpdateClient={onUpdateClient} onFinishAssessment={() => setAsSub('overview')} />
            )}
            {asSub === 'report' && <MonthlyReportView clients={one} client={client} onSelectClientId={noop} onUpdateClient={onUpdateClient} />}
          </>
        )}

        {section === 'notes' && <NotesPanel key={client.id} client={client} onUpdateClient={onUpdateClient} />}

        {section === 'goals' && (
          <><ClientTrainingContext key={client.id} clientId={client.id} /><GoalsPanel
            goals={client.goals ?? []}
            assessments={assessments}
            onDelete={(id) => onUpdateClient({ ...client, goals: (client.goals ?? []).filter((g) => g.id !== id) })}
            emptyText="No goals yet. Open Assessment › Overview and tap the note icon next to any measure to set a goal."
          /></>
        )}

        {section === 'progression' && <ProgressView clients={one} client={client} onSelectClientId={noop} onUpdateClient={onUpdateClient} />}

        {section === 'nutrition' && (<Suspense fallback={<div className="py-10 text-center text-sm text-gray-500">Loading nutrition…</div>}><NutritionPanel client={client} onUpdateClient={onUpdateClient} /></Suspense>)}
      </div>
    </div>
  );
};
