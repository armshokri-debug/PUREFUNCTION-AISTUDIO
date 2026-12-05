/**
 * Synthetic CRM data for the Phase 1 dashboard.
 *
 * Every record is invented: addresses use example.invalid, the phone number is a
 * reserved drama number, the trainers are labelled synthetic and the client ids
 * are fake. Nothing here is read from, or written to, Supabase or Mindbody.
 */

import { addDays } from '../../lib/workouts';
import {
  DEFAULT_PIPELINE,
  type Lead,
  type PipelineStage,
  type ReferralSource
} from '../../lib/crm';

/** A fixed "today", so the demo, its tests and its screenshots never shift. */
export const CRM_DEMO_TODAY = '2026-12-05';

/** The shipped pipeline; the owner may rename or reorder this copy. */
export const CRM_DEMO_PIPELINE: readonly PipelineStage[] = DEFAULT_PIPELINE;

export const CRM_DEMO_SOURCES: readonly ReferralSource[] = [
  { id: 'demo-source-instagram', label: 'Instagram' },
  { id: 'demo-source-referral', label: 'Client referral' },
  { id: 'demo-source-walkin', label: 'Walk-in' },
  { id: 'demo-source-paper', label: 'Paper list (archived)', archived: true }
];

/** Synthetic staff, so no screen ever shows a real trainer's name. */
export const CRM_DEMO_TRAINERS: readonly { id: string; label: string }[] = [
  { id: 'demo-trainer-nadia', label: 'Nadia (synthetic)' },
  { id: 'demo-trainer-marcus', label: 'Marcus (synthetic)' }
];

const day = (offset: number) => addDays(CRM_DEMO_TODAY, offset);

function lead(input: Pick<Lead, 'id' | 'name' | 'stageId' | 'createdAt'> & Partial<Lead>): Lead {
  return {
    contact: { email: `${input.id}@example.invalid`, phone: '+44 7700 900123' },
    sourceId: null,
    organizationId: 'demo-organization',
    locationId: null,
    ownerTrainerId: null,
    updatedAt: input.createdAt,
    activities: [],
    followUps: [],
    consultation: null,
    convertedClientId: null,
    mindbodyClientId: null,
    ...input
  };
}

export const CRM_DEMO_LEADS: readonly Lead[] = [
  lead({
    id: 'demo-lead-01',
    name: 'Synthetic Lead 01',
    stageId: 'new',
    sourceId: 'demo-source-instagram',
    ownerTrainerId: 'demo-trainer-nadia',
    createdAt: day(-9),
    activities: [
      {
        id: 'demo-lead-01-a1',
        at: day(-9),
        kind: 'note',
        note: 'Synthetic note: asked about small-group coaching times.',
        actorTrainerId: 'demo-trainer-nadia'
      }
    ],
    followUps: [
      { id: 'demo-lead-01-f1', dueDate: day(-1), title: 'Synthetic follow-up: first call', done: false }
    ]
  }),
  lead({
    id: 'demo-lead-02',
    name: 'Synthetic Lead 02',
    stageId: 'contacted',
    sourceId: 'demo-source-referral',
    ownerTrainerId: 'demo-trainer-marcus',
    createdAt: day(-12),
    activities: [
      {
        id: 'demo-lead-02-a1',
        at: day(-4),
        kind: 'call',
        note: 'Synthetic note: left a message, asked to call back after 6pm.',
        actorTrainerId: 'demo-trainer-marcus'
      }
    ],
    followUps: [
      { id: 'demo-lead-02-f1', dueDate: day(2), title: 'Synthetic follow-up: send timetable', done: false }
    ]
  }),
  lead({
    id: 'demo-lead-03',
    name: 'Synthetic Lead 03',
    stageId: 'consult-booked',
    sourceId: 'demo-source-walkin',
    ownerTrainerId: 'demo-trainer-nadia',
    createdAt: day(-6),
    consultation: { id: 'demo-consult-03', scheduledFor: day(3), status: 'scheduled', updatedAt: day(-2) },
    activities: [
      {
        id: 'demo-lead-03-a1',
        at: day(-2),
        kind: 'consultation',
        note: 'Synthetic note: booked the consultation at the front desk.',
        actorTrainerId: 'demo-trainer-nadia'
      }
    ]
  }),
  lead({
    id: 'demo-lead-04',
    name: 'Synthetic Lead 04',
    stageId: 'consulted',
    sourceId: 'demo-source-referral',
    ownerTrainerId: 'demo-trainer-nadia',
    createdAt: day(-18),
    consultation: { id: 'demo-consult-04', scheduledFor: day(-5), status: 'completed', updatedAt: day(-5) },
    activities: [
      {
        id: 'demo-lead-04-a1',
        at: day(-5),
        kind: 'consultation',
        note: 'Synthetic note: consultation held, ready to convert.',
        actorTrainerId: 'demo-trainer-nadia'
      }
    ],
    followUps: [
      { id: 'demo-lead-04-f1', dueDate: day(1), title: 'Synthetic follow-up: send programme outline', done: false }
    ]
  }),
  lead({
    id: 'demo-lead-05',
    name: 'Synthetic Lead 05',
    stageId: 'converted',
    sourceId: 'demo-source-instagram',
    ownerTrainerId: 'demo-trainer-marcus',
    createdAt: day(-25),
    updatedAt: day(-20),
    convertedClientId: 'demo-client-05',
    consultation: { id: 'demo-consult-05', scheduledFor: day(-21), status: 'completed', updatedAt: day(-21) },
    activities: [
      {
        id: 'demo-lead-05-a1',
        at: day(-20),
        kind: 'conversion',
        note: 'Synthetic note: converted into a client record.',
        actorTrainerId: 'demo-trainer-marcus'
      }
    ]
  }),
  lead({
    id: 'demo-lead-06',
    name: 'Synthetic Lead 06',
    stageId: 'lost',
    sourceId: 'demo-source-paper',
    ownerTrainerId: 'demo-trainer-nadia',
    createdAt: day(-30),
    updatedAt: day(-15),
    consultation: { id: 'demo-consult-06', scheduledFor: day(-16), status: 'no_show', updatedAt: day(-15) },
    activities: [
      {
        id: 'demo-lead-06-a1',
        at: day(-15),
        kind: 'consultation',
        note: 'Synthetic note: did not attend, no reply after two calls.',
        actorTrainerId: 'demo-trainer-nadia'
      }
    ]
  }),
  lead({
    id: 'demo-lead-07',
    name: 'Synthetic Lead 07',
    stageId: 'new',
    createdAt: day(-2),
    activities: [
      { id: 'demo-lead-07-a1', at: day(-2), kind: 'email', note: 'Synthetic note: web form enquiry, no owner yet.' }
    ]
  })
];
