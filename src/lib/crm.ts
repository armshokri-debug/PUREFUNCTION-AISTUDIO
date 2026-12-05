/**
 * CRM Phase 1: leads, a configurable pipeline, consultations and follow-ups.
 *
 * This module is the pure, typed core of an isolated CRM. It ships behind a
 * feature gate that is **off by default**, stores nothing, sends nothing and
 * connects to no service: a Mindbody mapping is typed here for the future
 * integration but never called. Synthetic data only.
 *
 * It is written to sit beside the organizational architecture (organizations,
 * locations, trainers, authorized assignments) rather than duplicate or replace it:
 * a lead only carries the organization, location and trainer identifiers that
 * architecture will own.
 */

/* ---------------- pipeline ---------------- */

export type LeadStageKind = 'open' | 'won' | 'lost';

export interface PipelineStage {
  id: string;
  label: string;
  order: number;
  kind: LeadStageKind;
  archived?: boolean;
}

/** A configurable pipeline. The owner may rename or reorder; this is the default. */
export const DEFAULT_PIPELINE: readonly PipelineStage[] = [
  { id: 'new', label: 'New lead', order: 1, kind: 'open' },
  { id: 'contacted', label: 'Contacted', order: 2, kind: 'open' },
  { id: 'consult-booked', label: 'Consultation booked', order: 3, kind: 'open' },
  { id: 'consulted', label: 'Consultation held', order: 4, kind: 'open' },
  { id: 'converted', label: 'Converted', order: 5, kind: 'won' },
  { id: 'lost', label: 'Lost', order: 6, kind: 'lost' }
];

const STAGE_KINDS: readonly LeadStageKind[] = ['open', 'won', 'lost'];

export function isLeadStageKind(value: unknown): value is LeadStageKind {
  return typeof value === 'string' && STAGE_KINDS.some((kind) => kind === value);
}

export function findStage(pipeline: readonly PipelineStage[], stageId: string): PipelineStage | undefined {
  return pipeline.find((stage) => stage.id === stageId);
}

/** A pipeline is usable only when it has a unique, non-archived open start stage. */
export function pipelineProblem(pipeline: readonly PipelineStage[]): string | null {
  if (pipeline.length === 0) return 'Add at least one pipeline stage.';
  const ids = new Set<string>();
  for (const stage of pipeline) {
    if (ids.has(stage.id)) return 'Every stage needs its own id.';
    ids.add(stage.id);
    if (stage.label.trim().length < 1 || stage.label.trim().length > 60) return 'Every stage needs a label of 1–60 characters.';
    if (!Number.isInteger(stage.order) || stage.order < 1) return 'Every stage needs a positive order.';
    if (!isLeadStageKind(stage.kind)) return 'Every stage is open, won or lost.';
  }
  const open = pipeline.filter((stage) => stage.kind === 'open' && !stage.archived);
  if (open.length === 0) return 'Keep at least one open stage.';
  return null;
}

/**
 * A lead moves between open stages, or out of the pipeline into a lost stage. A
 * won stage is reached only by converting, and a won or lost stage is final.
 */
export function canMoveLead(
  pipeline: readonly PipelineStage[],
  fromStageId: string,
  toStageId: string
): boolean {
  const from = findStage(pipeline, fromStageId);
  const to = findStage(pipeline, toStageId);
  if (!from || !to || from.id === to.id) return false;
  if (from.kind !== 'open' || to.archived === true || to.kind === 'won') return false;
  return true;
}

/* ---------------- leads ---------------- */

export interface LeadContact {
  email: string;
  phone: string;
}

export type ConsultationStatus = 'scheduled' | 'completed' | 'cancelled' | 'no_show';

export interface Consultation {
  id: string;
  scheduledFor: string;
  status: ConsultationStatus;
  /** When the status last changed. */
  updatedAt: string;
}

export type LeadActivityKind = 'note' | 'call' | 'email' | 'sms' | 'consultation' | 'stage' | 'conversion';

export interface LeadActivity {
  id: string;
  at: string;
  kind: LeadActivityKind;
  /** Free text the staff wrote, kept only inside the CRM record. */
  note?: string;
  actorTrainerId?: string | null;
}

export interface FollowUpTask {
  id: string;
  dueDate: string;
  title: string;
  done: boolean;
}

export interface Lead {
  id: string;
  name: string;
  contact: LeadContact;
  sourceId: string | null;
  stageId: string;
  /** Future integration: the organization, location and trainer identifiers. */
  organizationId: string | null;
  locationId: string | null;
  ownerTrainerId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Communication history and notes, newest first. */
  activities: LeadActivity[];
  followUps: FollowUpTask[];
  consultation: Consultation | null;
  convertedClientId: string | null;
  /** Future Mindbody workflow; never sent from here. */
  mindbodyClientId: string | null;
}

export interface ReferralSource {
  id: string;
  label: string;
  archived?: boolean;
}

/** Most activities kept per lead, so a busy history stays bounded. */
export const MAX_LEAD_ACTIVITIES = 500;

const CONSULTATION_STATUSES: readonly ConsultationStatus[] = ['scheduled', 'completed', 'cancelled', 'no_show'];
const ACTIVITY_KINDS: readonly LeadActivityKind[] = ['note', 'call', 'email', 'sms', 'consultation', 'stage', 'conversion'];

export function isConsultationStatus(value: unknown): value is ConsultationStatus {
  return typeof value === 'string' && CONSULTATION_STATUSES.some((status) => status === value);
}

export function isLeadActivityKind(value: unknown): value is LeadActivityKind {
  return typeof value === 'string' && ACTIVITY_KINDS.some((kind) => kind === value);
}

/** Appends an activity, newest first, and keeps the history bounded. */
export function addActivity(lead: Lead, activity: LeadActivity): Lead {
  const activities = [activity, ...lead.activities].slice(0, MAX_LEAD_ACTIVITIES);
  return { ...lead, activities, updatedAt: activity.at };
}

/** Moves a lead between open stages and records the move; a final stage is kept. */
export function moveLead(
  lead: Lead,
  pipeline: readonly PipelineStage[],
  toStageId: string,
  at: string,
  actorTrainerId: string | null = null
): Lead | null {
  if (!canMoveLead(pipeline, lead.stageId, toStageId)) return null;
  const moved: Lead = { ...lead, stageId: toStageId, updatedAt: at };
  return addActivity(moved, {
    id: `${lead.id}-stage-${at}`,
    at,
    kind: 'stage',
    actorTrainerId
  });
}

/** Booking rules: a future time, inside the lead's own organization. */
export function consultationProblem(input: {
  scheduledFor: string;
  now: string;
  existing: Consultation | null;
}): string | null {
  const scheduled = Date.parse(input.scheduledFor);
  const now = Date.parse(input.now);
  if (!Number.isFinite(scheduled) || !Number.isFinite(now)) return 'Choose a consultation date and time.';
  if (scheduled <= now) return 'Choose a time in the future.';
  if (input.existing && input.existing.status === 'scheduled') {
    return 'This lead already has a consultation booked. Move or cancel it first.';
  }
  return null;
}

export function bookConsultation(
  lead: Lead,
  input: { id: string; scheduledFor: string; now: string; actorTrainerId?: string | null }
): Lead | null {
  if (consultationProblem({ scheduledFor: input.scheduledFor, now: input.now, existing: lead.consultation })) {
    return null;
  }
  const booked: Lead = {
    ...lead,
    consultation: { id: input.id, scheduledFor: input.scheduledFor, status: 'scheduled', updatedAt: input.now },
    updatedAt: input.now
  };
  return addActivity(booked, {
    id: `${lead.id}-consult-${input.now}`,
    at: input.now,
    kind: 'consultation',
    actorTrainerId: input.actorTrainerId ?? null
  });
}

/** A finished consultation is final; only a scheduled one can change status. */
export function setConsultationStatus(
  lead: Lead,
  status: ConsultationStatus,
  at: string,
  actorTrainerId: string | null = null
): Lead | null {
  const consultation = lead.consultation;
  if (!consultation || consultation.status !== 'scheduled' || !isConsultationStatus(status) || status === 'scheduled') {
    return null;
  }
  const updated: Lead = {
    ...lead,
    consultation: { ...consultation, status, updatedAt: at },
    updatedAt: at
  };
  return addActivity(updated, {
    id: `${lead.id}-consult-${status}-${at}`,
    at,
    kind: 'consultation',
    actorTrainerId
  });
}

/**
 * Conversion needs a held consultation, never happens twice and lands on the
 * pipeline's own won stage, so a renamed pipeline still converts correctly.
 */
export function convertLead(
  lead: Lead,
  input: { clientId: string; at: string; actorTrainerId?: string | null },
  pipeline: readonly PipelineStage[] = DEFAULT_PIPELINE
): Lead | null {
  if (lead.convertedClientId || lead.consultation?.status !== 'completed') return null;
  const won = pipeline.find((stage) => stage.kind === 'won' && !stage.archived);
  if (!won) return null;
  const converted: Lead = {
    ...lead,
    stageId: won.id,
    convertedClientId: input.clientId,
    updatedAt: input.at
  };
  return addActivity(converted, {
    id: `${lead.id}-converted-${input.at}`,
    at: input.at,
    kind: 'conversion',
    actorTrainerId: input.actorTrainerId ?? null
  });
}

/* ---------------- follow-ups ---------------- */

export function addFollowUp(lead: Lead, task: FollowUpTask): Lead | null {
  if (task.title.trim().length < 2 || task.title.trim().length > 120) return null;
  if (lead.followUps.some((existing) => existing.id === task.id)) return null;
  const followUps = [...lead.followUps, { ...task, title: task.title.trim() }].sort((a, b) =>
    a.dueDate.localeCompare(b.dueDate)
  );
  return { ...lead, followUps, updatedAt: lead.updatedAt };
}

export function completeFollowUp(lead: Lead, taskId: string, done: boolean): Lead | null {
  if (!lead.followUps.some((task) => task.id === taskId)) return null;
  return {
    ...lead,
    followUps: lead.followUps.map((task) => (task.id === taskId ? { ...task, done } : task))
  };
}

export function dueFollowUps(leads: readonly Lead[], onDate: string): FollowUpTask[] {
  return leads
    .flatMap((lead) => lead.followUps)
    .filter((task) => !task.done && task.dueDate <= onDate)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

/* ---------------- access (future organization integration) ---------------- */

export type CrmActorKind = 'owner' | 'trainer' | 'unknown';

/** The isolated CRM rule: the owner sees the organization, a trainer the leads they own. */
export function canViewLead(input: {
  actor: CrmActorKind;
  leadOwnerTrainerId: string | null;
  actorTrainerId: string | null;
  sameOrganization: boolean;
}): boolean {
  if (input.actor === 'owner') return input.sameOrganization;
  if (input.actor !== 'trainer' || !input.sameOrganization) return false;
  return Boolean(input.actorTrainerId) && input.leadOwnerTrainerId === input.actorTrainerId;
}

/* ---------------- reports (aggregate only, never names) ---------------- */

export interface LeadPipelineReport {
  from: string;
  to: string;
  perStage: { stageId: string; leads: number }[];
  bySource: { sourceId: string; leads: number }[];
  byTrainer: { trainerId: string; leads: number; conversions: number }[];
  consultations: { booked: number; held: number; cancelled: number; noShow: number };
  conversions: number;
  lost: number;
  openFollowUps: number;
}

/**
 * Counts reached from the records created inside a window. It returns numbers by
 * identifier only: no name, contact detail, note or document content.
 */
export function leadReport(
  leads: readonly Lead[],
  pipeline: readonly PipelineStage[],
  range: { from: string; to: string },
  onDate: string
): LeadPipelineReport {
  const created = leads.filter((lead) => lead.createdAt >= range.from && lead.createdAt <= range.to);
  const stageIds = new Map(pipeline.map((stage) => [stage.kind, stage.id]));
  const count = (test: (lead: Lead) => boolean) => created.filter(test).length;

  const perStage = pipeline
    .map((stage) => ({ stageId: stage.id, leads: count((lead) => lead.stageId === stage.id) }))
    .filter((entry) => entry.leads > 0);
  const sources = new Set(created.map((lead) => lead.sourceId ?? 'none'));
  const trainers = new Set(created.map((lead) => lead.ownerTrainerId ?? 'none'));

  return {
    from: range.from,
    to: range.to,
    perStage,
    bySource: [...sources].map((sourceId) => ({
      sourceId,
      leads: count((lead) => (lead.sourceId ?? 'none') === sourceId)
    })),
    byTrainer: [...trainers].map((trainerId) => ({
      trainerId,
      leads: count((lead) => (lead.ownerTrainerId ?? 'none') === trainerId),
      conversions: count((lead) => (lead.ownerTrainerId ?? 'none') === trainerId && lead.convertedClientId !== null)
    })),
    consultations: {
      booked: count((lead) => lead.consultation !== null),
      held: count((lead) => lead.consultation?.status === 'completed'),
      cancelled: count((lead) => lead.consultation?.status === 'cancelled'),
      noShow: count((lead) => lead.consultation?.status === 'no_show')
    },
    conversions: count((lead) => lead.convertedClientId !== null),
    lost: count((lead) => lead.stageId === (stageIds.get('lost') ?? 'lost')),
    openFollowUps: dueFollowUps(created, onDate).length
  };
}

/* ---------------- Mindbody hand-off (typed only, never called) ---------------- */

/** The fields a future Mindbody client record needs; nothing is sent from here. */
export interface MindbodyLeadFields {
  firstName: string;
  lastName: string;
  email: string;
  mobilePhone: string;
  referralSourceId: number | null;
  staffId: number | null;
  locationId: number | null;
}

export function mindbodyLeadFields(
  lead: Lead,
  mapping: { sourceIds: Readonly<Record<string, number>>; staffIds: Readonly<Record<string, number>> }
): MindbodyLeadFields {
  const [firstName, ...rest] = lead.name.trim().split(/\s+/);
  return {
    firstName: firstName ?? lead.name.trim(),
    lastName: rest.join(' '),
    email: lead.contact.email,
    mobilePhone: lead.contact.phone,
    referralSourceId: lead.sourceId ? mapping.sourceIds[lead.sourceId] ?? null : null,
    staffId: lead.ownerTrainerId ? mapping.staffIds[lead.ownerTrainerId] ?? null : null,
    locationId: null
  };
}

/**
 * The CRM ship gate: off by default. A build enables it only when the owner sets
 * VITE_ENABLE_CRM to exactly 'true'; nothing here reads a secret.
 */
export function crmEnabled(flag: string | undefined, cloud: boolean): boolean {
  if (!cloud) return false;
  return flag === 'true';
}
