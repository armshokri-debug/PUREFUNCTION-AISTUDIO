import React, { useMemo, useState } from 'react';
import { addDays } from '../../lib/workouts';
import {
  DEFAULT_PIPELINE,
  addFollowUp,
  bookConsultation,
  canMoveLead,
  completeFollowUp,
  convertLead,
  findStage,
  leadReport,
  moveLead,
  setConsultationStatus,
  type ConsultationStatus,
  type Lead,
  type LeadActivityKind,
  type PipelineStage,
  type ReferralSource
} from '../../lib/crm';
import { CRM_DEMO_LEADS, CRM_DEMO_SOURCES, CRM_DEMO_TODAY, CRM_DEMO_TRAINERS } from './crmDemo';

/**
 * CRM Phase 1 dashboard: leads, a configurable pipeline, consultation booking
 * and follow-ups, on synthetic data only.
 *
 * It is isolated from the workout workspace: nothing here reads or writes the
 * cloud store, a database or a third-party service, and every rule it applies
 * comes from the pure `src/lib/crm.ts` module. The whole screen stays behind
 * the `VITE_ENABLE_CRM` gate, which is off by default.
 */

export interface CrmDashboardProps {
  pipeline?: readonly PipelineStage[];
  leads?: readonly Lead[];
  sources?: readonly ReferralSource[];
  /** Synthetic "today", so the demo, its tests and its screenshots stay still. */
  today?: string;
}

type CrmView = 'pipeline' | 'leads' | 'reports' | 'activity';

const VIEWS: { id: CrmView; label: string }[] = [
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'leads', label: 'Leads' },
  { id: 'reports', label: 'Reports' },
  { id: 'activity', label: 'Activity' }
];

const STAGE_KINDS: Record<PipelineStage['kind'], string> = {
  open: 'Open stage',
  won: 'Won',
  lost: 'Lost'
};

const CONSULTATIONS: Record<ConsultationStatus, string> = {
  scheduled: 'Booked',
  completed: 'Held',
  cancelled: 'Cancelled',
  no_show: 'No-show'
};

const ACTIVITY_KINDS: Record<LeadActivityKind, string> = {
  note: 'Note',
  call: 'Call',
  email: 'Email',
  sms: 'Message',
  consultation: 'Consultation',
  stage: 'Stage change',
  conversion: 'Converted'
};

const Kpi: React.FC<{ label: string; value: number }> = ({ label, value }) => (
  <div className="rounded-2xl bg-white border border-gray-200/80 p-3 min-w-0">
    <div className="text-xl font-bold leading-tight">{value}</div>
    <div className="text-[11px] font-semibold text-gray-500 break-words">{label}</div>
  </div>
);

const ReportCard: React.FC<{ title: string; hint?: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <div className="rounded-2xl bg-white border border-gray-200/80 p-4 min-w-0">
    <h2 className="text-sm font-semibold break-words">{title}</h2>
    {hint && <p className="text-[11px] text-gray-500 break-words">{hint}</p>}
    <div className="mt-2 space-y-1.5">{children}</div>
  </div>
);

const Row: React.FC<{ label: string; value: string | number }> = ({ label, value }) => (
  <div className="flex items-baseline justify-between gap-2 text-sm">
    <span className="min-w-0 break-words text-gray-600">{label}</span>
    <span className="font-semibold shrink-0">{value}</span>
  </div>
);

export function CrmDashboard({
  pipeline = DEFAULT_PIPELINE,
  leads = CRM_DEMO_LEADS,
  sources = CRM_DEMO_SOURCES,
  today = CRM_DEMO_TODAY
}: CrmDashboardProps) {
  const [board, setBoard] = useState<readonly Lead[]>(() => leads.map((lead) => ({ ...lead })));
  const [view, setView] = useState<CrmView>('pipeline');
  const [selectedId, setSelectedId] = useState<string>(() => leads[0]?.id ?? '');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const selected = board.find((lead) => lead.id === selectedId) ?? null;
  const report = useMemo(
    () => leadReport(board, pipeline, { from: addDays(today, -90), to: today }, today),
    [board, pipeline, today]
  );
  const timeline = useMemo(
    () =>
      board
        .flatMap((lead) => lead.activities.map((activity) => ({ lead, activity })))
        .sort((a, b) => b.activity.at.localeCompare(a.activity.at))
        .slice(0, 40),
    [board]
  );
  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return board;
    return board.filter((lead) => lead.name.toLowerCase().includes(term));
  }, [board, query]);
  const leadsInWindow = report.perStage.reduce((sum, entry) => sum + entry.leads, 0);

  const stageLabel = (stageId: string) => findStage(pipeline, stageId)?.label ?? stageId;
  const sourceLabel = (sourceId: string | null) =>
    sourceId ? sources.find((source) => source.id === sourceId)?.label ?? sourceId : 'No source';
  const trainerLabel = (trainerId: string | null) =>
    trainerId ? CRM_DEMO_TRAINERS.find((trainer) => trainer.id === trainerId)?.label ?? trainerId : 'Unassigned';

  /** Every change goes through the pure module; a refusal explains the rule. */
  const update = (next: Lead | null, refusal: string) => {
    if (!next) {
      setNotice(refusal);
      return;
    }
    const changed = next;
    setBoard((previous) => previous.map((lead) => (lead.id === changed.id ? changed : lead)));
    setNotice(null);
  };
  const openLead = (leadId: string) => {
    setSelectedId(leadId);
    setView('leads');
    setNotice(null);
  };

  const bookFor = (record: Lead) => {
    update(
      bookConsultation(record, {
        id: `${record.id}-consultation-${today}`,
        scheduledFor: addDays(today, 3),
        now: today,
        actorTrainerId: record.ownerTrainerId
      }),
      'A consultation needs a future time, and this lead may already have one booked.'
    );
  };

  const convert = (record: Lead) => {
    update(
      convertLead(
        record,
        { clientId: `demo-client-${record.id}`, at: today, actorTrainerId: record.ownerTrainerId },
        pipeline
      ),
      'A lead converts once, and only after a consultation has been held.'
    );
  };

  const renderDetail = (record: Lead) => (
    <div data-crm-detail={record.id} className="rounded-2xl bg-white border border-gray-200/80 p-4 min-w-0 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-lg font-bold break-words">{record.name}</h2>
          <p className="text-xs text-gray-500 break-words">{stageLabel(record.stageId)}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <span className="rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-gray-600">{sourceLabel(record.sourceId)}</span>
          <span className="rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-gray-600">{trainerLabel(record.ownerTrainerId)}</span>
          {record.convertedClientId && (
            <span data-crm-converted="true" className="rounded-full bg-[#DCFCE7] px-2.5 py-1 text-[11px] font-semibold text-[#166534]">Converted client</span>
          )}
        </div>
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
        <div className="min-w-0">
          <dt className="text-[11px] font-semibold text-gray-500">Email</dt>
          <dd className="break-words">{record.contact.email}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] font-semibold text-gray-500">Phone</dt>
          <dd className="break-words">{record.contact.phone}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] font-semibold text-gray-500">Location</dt>
          <dd className="break-words">{record.locationId ?? 'Not linked to a location yet'}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] font-semibold text-gray-500">Mindbody client</dt>
          <dd className="break-words">{record.mindbodyClientId ?? 'Not linked yet'}</dd>
        </div>
      </dl>

      <div className="rounded-xl border border-gray-200 p-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Consultation</h3>
          <span className="text-[11px] font-semibold text-gray-500">
            {record.consultation
              ? `${CONSULTATIONS[record.consultation.status]} · ${record.consultation.scheduledFor}`
              : 'None booked'}
          </span>
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(!record.consultation || record.consultation.status !== 'scheduled') && (
            <button
              type="button"
              onClick={() => bookFor(record)}
              className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
            >
              Book consultation
            </button>
          )}
          {record.consultation?.status === 'scheduled' && (
            <>
              <button
                type="button"
                onClick={() =>
                  update(
                    setConsultationStatus(record, 'completed', today, record.ownerTrainerId),
                    'Only a booked consultation can change state.'
                  )
                }
                className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
              >
                Mark held
              </button>
              <button
                type="button"
                onClick={() =>
                  update(
                    setConsultationStatus(record, 'no_show', today, record.ownerTrainerId),
                    'Only a booked consultation can change state.'
                  )
                }
                className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
              >
                Mark no-show
              </button>
              <button
                type="button"
                onClick={() =>
                  update(
                    setConsultationStatus(record, 'cancelled', today, record.ownerTrainerId),
                    'Only a booked consultation can change state.'
                  )
                }
                className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
              >
                Cancel consultation
              </button>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {pipeline
          .filter((stage) => canMoveLead(pipeline, record.stageId, stage.id))
          .map((stage) => (
            <button
              key={stage.id}
              type="button"
              onClick={() =>
                update(
                  moveLead(record, pipeline, stage.id, today, record.ownerTrainerId),
                  'A won or lost lead is final, and a win comes only from converting.'
                )
              }
              className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
            >
              Move to {stage.label}
            </button>
          ))}
        {pipeline.every((stage) => !canMoveLead(pipeline, record.stageId, stage.id)) && (
          <p className="text-xs text-gray-500">This lead is in a final stage, so it cannot move again.</p>
        )}
        <button
          type="button"
          onClick={() => convert(record)}
          disabled={Boolean(record.convertedClientId)}
          className="min-h-[44px] rounded-xl bg-[#111827] px-4 text-sm font-semibold text-white cursor-pointer disabled:opacity-40"
        >
          Convert to client
        </button>
      </div>

      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Follow-ups</h3>
          <button
            type="button"
            onClick={() =>
              update(
                addFollowUp(record, {
                  id: `${record.id}-follow-up-${today}`,
                  dueDate: addDays(today, 2),
                  title: 'Synthetic follow-up: check in',
                  done: false
                }),
                'A follow-up needs a title of 2–120 characters and its own id.'
              )
            }
            className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
          >
            Add follow-up
          </button>
        </div>
        <ul className="mt-2 space-y-1">
          {record.followUps.map((task) => (
            <li key={task.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-100 px-2 py-1.5">
              <span className="min-w-0 text-sm break-words">
                {task.title}
                <span className={`ml-1 text-[11px] font-semibold ${!task.done && task.dueDate <= today ? 'text-red-600' : 'text-gray-500'}`}>
                  {task.dueDate}
                </span>
              </span>
              <button
                type="button"
                onClick={() => update(completeFollowUp(record, task.id, !task.done), 'That follow-up is no longer on this lead.')}
                className="min-h-[44px] rounded-xl border border-gray-300 px-3 text-xs font-semibold cursor-pointer"
              >
                {task.done ? 'Reopen' : 'Complete'}
              </button>
            </li>
          ))}
          {record.followUps.length === 0 && <li className="text-xs text-gray-500">No follow-up tasks.</li>}
        </ul>
      </div>

      <div>
        <h3 className="text-sm font-semibold">Communication history</h3>
        <ul className="mt-2 space-y-1.5">
          {record.activities.map((activity) => (
            <li key={activity.id} className="rounded-xl bg-gray-50 px-2.5 py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-[11px] font-semibold text-gray-500">
                <span>{ACTIVITY_KINDS[activity.kind]}</span>
                <span>{activity.at}</span>
              </div>
              {activity.note && <p className="text-sm break-words">{activity.note}</p>}
            </li>
          ))}
          {record.activities.length === 0 && <li className="text-xs text-gray-500">No activity recorded yet.</li>}
        </ul>
      </div>
    </div>
  );

  return (
    <section aria-label="CRM dashboard" data-crm-dashboard="" className="space-y-4">
      <header className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-[28px] font-bold tracking-tight">Leads</h1>
          <p className="text-sm text-gray-500 break-words">
            Enquiries, consultations and follow-ups, before they become clients.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <span className="inline-flex items-center rounded-full bg-[#FEF3C7] px-3 py-1 text-[11px] font-semibold text-[#B45309]">Synthetic demo data</span>
          <span className="inline-flex items-center rounded-full bg-gray-100 px-3 py-1 text-[11px] font-semibold text-gray-600">Mindbody not connected</span>
        </div>
      </header>

      <div role="group" aria-label="CRM views" className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 rounded-2xl bg-white border border-gray-200/80 p-1.5">
        {VIEWS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-pressed={view === entry.id}
            onClick={() => setView(entry.id)}
            className={`min-h-[44px] rounded-xl text-sm font-semibold cursor-pointer ${
              view === entry.id ? 'bg-[#111827] text-white' : 'text-gray-600 hover:bg-gray-50'
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {notice && (
        <p role="status" className="rounded-2xl border border-[#FDE68A] bg-[#FFFBEB] p-3 text-sm text-[#B45309] break-words">
          {notice}
        </p>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-2">
        <Kpi label="Leads in 90 days" value={leadsInWindow} />
        <Kpi label="Consultations booked" value={report.consultations.booked} />
        <Kpi label="Consultations held" value={report.consultations.held} />
        <Kpi label="Converted" value={report.conversions} />
        <Kpi label="Follow-ups due" value={report.openFollowUps} />
      </div>

      {view === 'pipeline' && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3" data-crm-pipeline="">
          {pipeline
            .filter((stage) => !stage.archived)
            .map((stage) => {
              const inStage = board.filter((lead) => lead.stageId === stage.id);
              return (
                <div key={stage.id} data-crm-stage={stage.id} className="rounded-2xl bg-white border border-gray-200/80 p-3 min-w-0">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 className="text-sm font-semibold break-words">{stage.label}</h2>
                    <span className="text-xs font-semibold text-gray-500 shrink-0">{inStage.length}</span>
                  </div>
                  <p className="text-[11px] text-gray-400">{STAGE_KINDS[stage.kind]}</p>
                  <div className="mt-2 space-y-1.5">
                    {inStage.length === 0 && <p className="text-xs text-gray-400">No leads in this stage.</p>}
                    {inStage.map((lead) => (
                      <button
                        key={lead.id}
                        type="button"
                        data-crm-lead={lead.id}
                        onClick={() => openLead(lead.id)}
                        className="w-full min-h-[44px] rounded-xl border border-gray-200 px-3 py-2 text-left cursor-pointer hover:bg-gray-50"
                      >
                        <span className="block text-sm font-medium break-words">{lead.name}</span>
                        <span className="block text-[11px] text-gray-500 break-words">
                          {sourceLabel(lead.sourceId)} · {trainerLabel(lead.ownerTrainerId)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
        </div>
      )}

      {view === 'leads' && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 items-start">
          <div className="rounded-2xl bg-white border border-gray-200/80 p-3 min-w-0">
            <label htmlFor="crm-lead-search" className="block text-xs font-semibold text-gray-500">
              Search leads
            </label>
            <input
              id="crm-lead-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Synthetic lead name"
              className="mt-1 w-full min-h-[44px] rounded-xl border border-gray-200 px-3 text-base md:text-sm"
            />
            <ul className="mt-3 divide-y divide-gray-100">
              {shown.map((lead) => (
                <li key={lead.id}>
                  <button
                    type="button"
                    data-crm-lead={lead.id}
                    aria-current={lead.id === selectedId ? 'true' : undefined}
                    onClick={() => setSelectedId(lead.id)}
                    className={`w-full min-h-[44px] text-left px-2 py-2 rounded-xl cursor-pointer ${
                      lead.id === selectedId ? 'bg-gray-50' : ''
                    }`}
                  >
                    <span className="block text-sm font-medium break-words">{lead.name}</span>
                    <span className="block text-[11px] text-gray-500 break-words">
                      {stageLabel(lead.stageId)} · {sourceLabel(lead.sourceId)}
                    </span>
                  </button>
                </li>
              ))}
              {shown.length === 0 && <li className="px-2 py-3 text-sm text-gray-500">No lead matches that search.</li>}
            </ul>
          </div>
          {selected ? (
            renderDetail(selected)
          ) : (
            <div className="rounded-2xl bg-white border border-gray-200/80 p-4 min-w-0">
              <p className="text-sm text-gray-500">Select a lead to see its profile.</p>
            </div>
          )}
        </div>
      )}

      {view === 'reports' && (
        <div data-crm-report="" className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 items-start">
          <ReportCard title="Leads by stage" hint={`Created ${report.from} to ${report.to}`}>
            {report.perStage.map((entry) => (
              <Row key={entry.stageId} label={stageLabel(entry.stageId)} value={entry.leads} />
            ))}
            {report.perStage.length === 0 && <p className="text-xs text-gray-500">No leads in this period.</p>}
          </ReportCard>
          <ReportCard title="Referral sources">
            {report.bySource.map((entry) => (
              <Row key={entry.sourceId} label={sourceLabel(entry.sourceId === 'none' ? null : entry.sourceId)} value={entry.leads} />
            ))}
            {report.bySource.length === 0 && <p className="text-xs text-gray-500">No leads in this period.</p>}
          </ReportCard>
          <ReportCard title="Assigned staff">
            {report.byTrainer.map((entry) => (
              <Row
                key={entry.trainerId}
                label={trainerLabel(entry.trainerId === 'none' ? null : entry.trainerId)}
                value={`${entry.leads} · ${entry.conversions} converted`}
              />
            ))}
            {report.byTrainer.length === 0 && <p className="text-xs text-gray-500">No leads in this period.</p>}
          </ReportCard>
          <ReportCard title="Consultations">
            <Row label="Booked" value={report.consultations.booked} />
            <Row label="Held" value={report.consultations.held} />
            <Row label="Cancelled" value={report.consultations.cancelled} />
            <Row label="No-show" value={report.consultations.noShow} />
          </ReportCard>
          <ReportCard title="Outcomes">
            <Row label="Converted" value={report.conversions} />
            <Row label="Lost" value={report.lost} />
            <Row label="Open follow-ups" value={report.openFollowUps} />
          </ReportCard>
          <ReportCard title="What a report keeps" hint="Numbers by identifier only: no name, contact detail or note leaves this module.">
            <Row label="Stages reported" value={report.perStage.length} />
            <Row label="Sources reported" value={report.bySource.length} />
            <Row label="Staff reported" value={report.byTrainer.length} />
          </ReportCard>
        </div>
      )}

      {view === 'activity' && (
        <div className="rounded-2xl bg-white border border-gray-200/80 p-3 min-w-0">
          <h2 className="text-sm font-semibold">Recent activity</h2>
          <ul className="mt-2 divide-y divide-gray-100">
            {timeline.map((entry) => (
              <li key={entry.activity.id} className="py-2">
                <button type="button" onClick={() => openLead(entry.lead.id)} className="min-h-[44px] w-full text-left cursor-pointer">
                  <span className="block text-[11px] font-semibold text-gray-500">
                    {ACTIVITY_KINDS[entry.activity.kind]} · {entry.activity.at}
                  </span>
                  <span className="block text-sm font-medium break-words">{entry.lead.name}</span>
                  {entry.activity.note && <span className="block text-xs text-gray-600 break-words">{entry.activity.note}</span>}
                </button>
              </li>
            ))}
            {timeline.length === 0 && <li className="py-2 text-sm text-gray-500">No activity yet.</li>}
          </ul>
        </div>
      )}
    </section>
  );
}
