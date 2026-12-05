import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PIPELINE,
  MAX_LEAD_ACTIVITIES,
  addActivity,
  addFollowUp,
  bookConsultation,
  canMoveLead,
  canViewLead,
  completeFollowUp,
  consultationProblem,
  convertLead,
  crmEnabled,
  dueFollowUps,
  findStage,
  isConsultationStatus,
  isLeadActivityKind,
  isLeadStageKind,
  leadReport,
  mindbodyLeadFields,
  moveLead,
  pipelineProblem,
  setConsultationStatus
} from '../crm';
import type { Lead, LeadActivity, PipelineStage } from '../crm';

const today = '2026-12-05';
const stage = (id: string, kind: PipelineStage['kind'], order: number, archived = false): PipelineStage =>
  ({ id, label: id, order, kind, ...(archived ? { archived: true } : {}) });
const pipeline: PipelineStage[] = [stage('new', 'open', 1), stage('booked', 'open', 2), stage('converted', 'won', 3), stage('lost', 'lost', 4)];
const lead = (input: Partial<Lead> = {}): Lead => ({
  id: 'l1',
  name: 'Lead One',
  contact: { email: 'l1@example.invalid', phone: '+44 7700 900101' },
  sourceId: 'instagram',
  stageId: 'new',
  organizationId: 'org-a',
  locationId: null,
  ownerTrainerId: 't1',
  createdAt: today,
  updatedAt: today,
  activities: [],
  followUps: [],
  consultation: null,
  convertedClientId: null,
  mindbodyClientId: null,
  ...input
});
const held = (input: Partial<Lead> = {}) =>
  lead({ consultation: { id: 'c1', scheduledFor: '2026-12-01', status: 'completed', updatedAt: '2026-12-01' }, ...input });
const activity = (id: string, at: string): LeadActivity => ({ id, at, kind: 'note' });

describe('crm pipeline', () => {
  it('ships a usable default pipeline of six ordered stages', () => {
    expect(pipelineProblem(DEFAULT_PIPELINE)).toBeNull();
    expect(DEFAULT_PIPELINE.map((s) => s.order)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(DEFAULT_PIPELINE.map((s) => s.id)).toContain('new');
    expect(DEFAULT_PIPELINE.filter((s) => s.kind === 'won')).toHaveLength(1);
    expect(DEFAULT_PIPELINE.filter((s) => s.kind === 'lost')).toHaveLength(1);
    expect(DEFAULT_PIPELINE[0]).toMatchObject({ id: 'new', kind: 'open' });
    expect(new Set(DEFAULT_PIPELINE.map((s) => s.id)).size).toBe(DEFAULT_PIPELINE.length);
  });
  it('refuses an empty, duplicated, mislabelled, unordered or closed pipeline', () => {
    expect(pipelineProblem([])).toBe('Add at least one pipeline stage.');
    expect(pipelineProblem([stage('new', 'open', 1), stage('new', 'open', 2)])).toBe('Every stage needs its own id.');
    expect(pipelineProblem([{ id: 'a', label: ' ', order: 1, kind: 'open' }])).toBe('Every stage needs a label of 1–60 characters.');
    expect(pipelineProblem([{ id: 'a', label: 'x'.repeat(61), order: 1, kind: 'open' }])).toBe('Every stage needs a label of 1–60 characters.');
    expect(pipelineProblem([{ id: 'a', label: 'A', order: 0, kind: 'open' }])).toBe('Every stage needs a positive order.');
    expect(pipelineProblem([{ id: 'a', label: 'A', order: 1.5, kind: 'open' }])).toBe('Every stage needs a positive order.');
    expect(pipelineProblem([{ id: 'a', label: 'A', order: 1, kind: 'done' as never }])).toBe('Every stage is open, won or lost.');
    expect(pipelineProblem([{ id: 'a', label: 'A', order: 1, kind: 'open', archived: true }])).toBe('Keep at least one open stage.');
    expect(pipelineProblem([stage('a', 'won', 1), stage('b', 'open', 2, true)])).toBe('Keep at least one open stage.');
  });
  it('moves a lead between open stages or to lost, but a win only comes from converting', () => {
    expect(canMoveLead(pipeline, 'new', 'booked')).toBe(true);
    expect(canMoveLead(pipeline, 'new', 'lost')).toBe(true);
    expect(canMoveLead(pipeline, 'new', 'converted')).toBe(false);
    expect(canMoveLead(pipeline, 'converted', 'booked')).toBe(false);
    expect(canMoveLead(pipeline, 'lost', 'new')).toBe(false);
    expect(canMoveLead(pipeline, 'new', 'new')).toBe(false);
    expect(canMoveLead(pipeline, 'missing', 'booked')).toBe(false);
    expect(canMoveLead(pipeline, 'new', 'missing')).toBe(false);
    expect(canMoveLead([stage('new', 'open', 1), stage('old', 'open', 2, true)], 'new', 'old')).toBe(false);
    expect(findStage(pipeline, 'booked')?.label).toBe('booked');
    expect(findStage(pipeline, 'nope')).toBeUndefined();
  });
  it('records a stage move newest first and refuses an impossible one', () => {
    const moved = moveLead(lead(), pipeline, 'booked', '2026-12-05T09:00:00Z', 't1');
    expect(moved).toMatchObject({ stageId: 'booked', updatedAt: '2026-12-05T09:00:00Z' });
    expect(moved?.activities[0]).toMatchObject({ kind: 'stage', actorTrainerId: 't1' });
    expect(moveLead(lead({ stageId: 'lost' }), pipeline, 'booked', today)).toBeNull();
  });
  it('keeps the communication history newest first and bounded', () => {
    const full = lead({ activities: Array.from({ length: MAX_LEAD_ACTIVITIES }, (_, i) => activity(`a${i}`, today)) });
    const next = addActivity(full, activity('newest', '2026-12-06'));
    expect(next.activities).toHaveLength(MAX_LEAD_ACTIVITIES);
    expect(next.activities[0].id).toBe('newest');
    expect(next.activities.at(-1)?.id).toBe(`a${MAX_LEAD_ACTIVITIES - 2}`);
    expect(next.updatedAt).toBe('2026-12-06');
    expect(full.activities).toHaveLength(MAX_LEAD_ACTIVITIES);
  });
});

describe('crm consultations', () => {
  it('accepts only a future date for a lead without a booked consultation', () => {
    expect(consultationProblem({ scheduledFor: today, now: today, existing: null })).toBe('Choose a time in the future.');
    expect(consultationProblem({ scheduledFor: '2026-12-01', now: today, existing: null })).toBe('Choose a time in the future.');
    expect(consultationProblem({ scheduledFor: 'not a date', now: today, existing: null })).toBe('Choose a consultation date and time.');
    expect(consultationProblem({ scheduledFor: today, now: 'not a date', existing: null })).toBe('Choose a consultation date and time.');
    expect(consultationProblem({ scheduledFor: '2026-12-09', now: today, existing: null })).toBeNull();
    const booked = { id: 'c1', scheduledFor: '2026-12-09', status: 'scheduled' as const, updatedAt: today };
    expect(consultationProblem({ scheduledFor: '2026-12-09', now: today, existing: booked }))
      .toBe('This lead already has a consultation booked. Move or cancel it first.');
    expect(consultationProblem({ scheduledFor: '2026-12-09', now: today, existing: { ...booked, status: 'cancelled' } })).toBeNull();
    expect(consultationProblem({ scheduledFor: '2026-12-09', now: today, existing: { ...booked, status: 'no_show' } })).toBeNull();
  });
  it('books once and lets a cancelled or missed consultation be rebooked', () => {
    const booked = bookConsultation(lead(), { id: 'c1', scheduledFor: '2026-12-09', now: today, actorTrainerId: 't1' });
    expect(booked?.consultation).toMatchObject({ id: 'c1', status: 'scheduled', scheduledFor: '2026-12-09' });
    expect(booked?.activities[0]).toMatchObject({ kind: 'consultation', actorTrainerId: 't1' });
    expect(bookConsultation(lead(), { id: 'c1', scheduledFor: '2026-12-01', now: today })).toBeNull();
    expect(bookConsultation(booked!, { id: 'c2', scheduledFor: '2026-12-10', now: today })).toBeNull();
    const cancelled = { ...lead(), consultation: { id: 'c1', scheduledFor: '2026-12-01', status: 'cancelled' as const, updatedAt: today } };
    expect(bookConsultation(cancelled, { id: 'c2', scheduledFor: '2026-12-10', now: today })?.consultation?.id).toBe('c2');
  });
  it('keeps a finished consultation final: cancellations and no-shows are recorded once', () => {
    const booked = lead({ consultation: { id: 'c1', scheduledFor: '2026-12-09', status: 'scheduled', updatedAt: today } });
    const cancelled = setConsultationStatus(booked, 'cancelled', '2026-12-06', 't1');
    expect(cancelled?.consultation).toMatchObject({ status: 'cancelled', updatedAt: '2026-12-06' });
    expect(cancelled?.activities[0]).toMatchObject({ kind: 'consultation', actorTrainerId: 't1' });
    expect(setConsultationStatus(cancelled!, 'no_show', '2026-12-07')).toBeNull();
    expect(setConsultationStatus(cancelled!, 'completed', '2026-12-07')).toBeNull();
    expect(setConsultationStatus(booked, 'scheduled', '2026-12-07')).toBeNull();
    expect(setConsultationStatus(booked, 'booked' as never, '2026-12-07')).toBeNull();
    expect(setConsultationStatus(lead(), 'cancelled', '2026-12-07')).toBeNull();
    const missed = setConsultationStatus(booked, 'no_show', '2026-12-09');
    expect(missed?.consultation?.status).toBe('no_show');
  });
  it('converts only after a held consultation, once, and onto the pipeline win stage', () => {
    expect(convertLead(lead(), { clientId: 'client-1', at: today })).toBeNull();
    expect(convertLead(held(), { clientId: 'client-1', at: today }, pipeline)).toMatchObject({
      convertedClientId: 'client-1',
      stageId: 'converted'
    });
    expect(convertLead(held(), { clientId: 'client-1', at: today }, pipeline)?.activities[0].kind).toBe('conversion');
    expect(convertLead(held({ convertedClientId: 'client-0' }), { clientId: 'client-1', at: today }, pipeline)).toBeNull();
    expect(convertLead(held(), { clientId: 'client-1', at: today }, pipeline.filter((s) => s.kind !== 'won'))).toBeNull();
    expect(convertLead(held(), { clientId: 'client-1', at: today }, [stage('done', 'won', 1, true)])).toBeNull();
    expect(convertLead(held(), { clientId: 'client-1', at: today })).toMatchObject({ stageId: 'converted' });
  });
  it('recognises only the known consultation states and activity kinds', () => {
    for (const status of ['scheduled', 'completed', 'cancelled', 'no_show']) expect(isConsultationStatus(status)).toBe(true);
    expect(isConsultationStatus('booked')).toBe(false);
    expect(isConsultationStatus(null)).toBe(false);
    for (const kind of ['note', 'call', 'email', 'sms', 'consultation', 'stage', 'conversion']) expect(isLeadActivityKind(kind)).toBe(true);
    expect(isLeadActivityKind('whatsapp')).toBe(false);
    for (const kind of ['open', 'won', 'lost']) expect(isLeadStageKind(kind)).toBe(true);
    expect(isLeadStageKind('closed')).toBe(false);
  });
});

describe('crm follow-ups', () => {
  it('normalises a title, refuses a short or duplicate task and sorts by due date', () => {
    const withTasks = addFollowUp(lead(), { id: 'f2', dueDate: '2026-12-10', title: '  Send plan  ', done: false });
    expect(withTasks?.followUps).toEqual([{ id: 'f2', dueDate: '2026-12-10', title: 'Send plan', done: false }]);
    const sorted = addFollowUp(withTasks!, { id: 'f1', dueDate: '2026-12-06', title: 'Call back', done: true });
    expect(sorted?.followUps.map((t) => t.id)).toEqual(['f1', 'f2']);
    expect(addFollowUp(lead(), { id: 'f', dueDate: today, title: ' a ', done: false })).toBeNull();
    expect(addFollowUp(lead(), { id: 'f', dueDate: today, title: 'x'.repeat(121), done: false })).toBeNull();
    expect(addFollowUp(withTasks!, { id: 'f2', dueDate: today, title: 'Another', done: false })).toBeNull();
  });
  it('completes and reopens a task, and lists only undone tasks due today or earlier', () => {
    const tasks = addFollowUp(addFollowUp(lead(), { id: 'f1', dueDate: '2026-12-05', title: 'Due today', done: false })!, {
      id: 'f2',
      dueDate: '2026-12-09',
      title: 'Later',
      done: false
    })!;
    const done = completeFollowUp(tasks, 'f1', true);
    expect(done?.followUps[0].done).toBe(true);
    expect(completeFollowUp(tasks, 'missing', true)).toBeNull();
    expect(completeFollowUp(done!, 'f1', false)?.followUps[0].done).toBe(false);
    expect(dueFollowUps([tasks], today).map((t) => t.id)).toEqual(['f1']);
    expect(dueFollowUps([done!], today)).toEqual([]);
    expect(dueFollowUps([tasks], '2026-12-09').map((t) => t.id)).toEqual(['f1', 'f2']);
  });
});

describe('crm access for a future organization integration', () => {
  const base = { leadOwnerTrainerId: 't1', actorTrainerId: 't1', sameOrganization: true };
  it('lets the owner read the organization and a trainer only the leads they own', () => {
    expect(canViewLead({ ...base, actor: 'owner' })).toBe(true);
    expect(canViewLead({ ...base, actor: 'owner', sameOrganization: false })).toBe(false);
    expect(canViewLead({ ...base, actor: 'trainer' })).toBe(true);
    expect(canViewLead({ ...base, actor: 'trainer', actorTrainerId: 't2' })).toBe(false);
    expect(canViewLead({ ...base, actor: 'trainer', sameOrganization: false })).toBe(false);
    expect(canViewLead({ ...base, actor: 'trainer', leadOwnerTrainerId: null })).toBe(false);
    expect(canViewLead({ ...base, actor: 'trainer', actorTrainerId: null })).toBe(false);
    expect(canViewLead({ ...base, actor: 'unknown' })).toBe(false);
    expect(canViewLead({ ...base, actor: 'unknown', actorTrainerId: null })).toBe(false);
  });
});

describe('crm reports', () => {
  const inRange = [
    lead({ id: 'a', stageId: 'new', sourceId: 'instagram', ownerTrainerId: 't1', createdAt: '2026-11-10' }),
    lead({ id: 'b', stageId: 'lost', sourceId: null, ownerTrainerId: 't1', createdAt: '2026-11-20' }),
    lead({ id: 'c', stageId: 'lost', sourceId: 'instagram', ownerTrainerId: null, createdAt: '2026-11-25' }),
    held({ id: 'd', stageId: 'converted', sourceId: 'referral', ownerTrainerId: 't2', createdAt: '2026-11-28', convertedClientId: 'client-d' }),
    lead({ id: 'e', stageId: 'booked', sourceId: 'instagram', ownerTrainerId: 't2', createdAt: '2026-11-30', consultation: { id: 'c-e', scheduledFor: '2026-12-09', status: 'scheduled', updatedAt: '2026-11-30' } }),
    lead({ id: 'f', stageId: 'new', sourceId: 'instagram', ownerTrainerId: 't1', createdAt: '2026-12-01', consultation: { id: 'c-f', scheduledFor: '2026-12-02', status: 'no_show', updatedAt: '2026-12-02' } })
  ];
  it('counts by identifier only, in the chosen window', () => {
    const report = leadReport(inRange, pipeline, { from: '2026-11-05', to: '2026-11-30' }, '2026-12-05');
    expect(report.perStage).toEqual([
      { stageId: 'new', leads: 1 },
      { stageId: 'booked', leads: 1 },
      { stageId: 'converted', leads: 1 },
      { stageId: 'lost', leads: 2 }
    ]);
    expect(report.bySource).toEqual([
      { sourceId: 'instagram', leads: 3 },
      { sourceId: 'none', leads: 1 },
      { sourceId: 'referral', leads: 1 }
    ]);
    expect(report.byTrainer).toEqual([
      { trainerId: 't1', leads: 2, conversions: 0 },
      { trainerId: 'none', leads: 1, conversions: 0 },
      { trainerId: 't2', leads: 2, conversions: 1 }
    ]);
    expect(report.consultations).toEqual({ booked: 2, held: 1, cancelled: 0, noShow: 0 });
    expect(report).toMatchObject({ conversions: 1, lost: 2, openFollowUps: 0, from: '2026-11-05', to: '2026-11-30' });
  });
  it('counts a no-show and counts open follow-ups due by the report day', () => {
    const leads = [...inRange, lead({ id: 'g', stageId: 'new', createdAt: '2026-11-29', followUps: [{ id: 'f', dueDate: '2026-12-02', title: 'Call', done: false }] })];
    const report = leadReport(leads, pipeline, { from: '2026-11-05', to: '2026-12-05' }, '2026-12-05');
    expect(report.consultations).toMatchObject({ booked: 3, held: 1, noShow: 1, cancelled: 0 });
    expect(report.openFollowUps).toBe(1);
    expect(report.perStage.find((s) => s.stageId === 'new')?.leads).toBe(3);
    const empty = leadReport([], pipeline, { from: '2026-11-05', to: '2026-12-05' }, '2026-12-05');
    expect(empty).toMatchObject({ perStage: [], bySource: [], byTrainer: [], conversions: 0, lost: 0, openFollowUps: 0 });
  });
  it('never carries a name, address, phone or note', () => {
    const text = JSON.stringify(leadReport(inRange, pipeline, { from: '2026-11-05', to: '2026-12-05' }, '2026-12-05'));
    for (const leadRecord of inRange) {
      expect(text).not.toContain(leadRecord.name);
      expect(text).not.toContain(leadRecord.contact.email);
      expect(text).not.toContain(leadRecord.contact.phone);
    }
    expect(text).not.toContain('@');
  });
});

describe('crm Mindbody hand-off and ship gate', () => {
  it('maps a lead onto the future Mindbody client fields without changing it', () => {
    const mapped = mindbodyLeadFields(lead({ name: 'Synthetic Lead Two', sourceId: 'instagram', ownerTrainerId: 't1' }), {
      sourceIds: { instagram: 7 },
      staffIds: { t1: 21 }
    });
    expect(mapped).toEqual({
      firstName: 'Synthetic',
      lastName: 'Lead Two',
      email: 'l1@example.invalid',
      mobilePhone: '+44 7700 900101',
      referralSourceId: 7,
      staffId: 21,
      locationId: null
    });
    expect(mindbodyLeadFields(lead({ name: 'Cher' }), { sourceIds: {}, staffIds: {} })).toMatchObject({ firstName: 'Cher', lastName: '', referralSourceId: null, staffId: null });
    expect(mindbodyLeadFields(lead({ sourceId: null, ownerTrainerId: 't9', name: '  ' }), { sourceIds: {}, staffIds: {} })).toMatchObject({ firstName: '', lastName: '', referralSourceId: null, staffId: null });
    const untouched = lead();
    mindbodyLeadFields(untouched, { sourceIds: {}, staffIds: {} });
    expect(untouched.contact.email).toBe('l1@example.invalid');
  });
  it('stays off unless the owner enables it on a cloud build', () => {
    expect(crmEnabled(undefined, true)).toBe(false);
    expect(crmEnabled('', true)).toBe(false);
    expect(crmEnabled('false', true)).toBe(false);
    expect(crmEnabled('1', true)).toBe(false);
    expect(crmEnabled('TRUE', true)).toBe(false);
    expect(crmEnabled('true', false)).toBe(false);
    expect(crmEnabled('true', true)).toBe(true);
  });
});
