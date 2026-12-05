import { describe, expect, it } from 'vitest';
import {
  activeGrant,
  actorKind,
  attributionLabel,
  canAssignTrainer,
  canGrantClient,
  checkTemplateVersion,
  clientCapability,
  guidelineProblem,
  isActiveMember,
  isAssignmentRole,
  isOrgRole,
  locationProblem,
  rosterScope,
  serverActor,
  type ClientGrant,
  type Membership
} from '../organization';

const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const TRAINER_A = '00000000-0000-4000-8000-000000000002';
const TRAINER_B = '00000000-0000-4000-8000-000000000003';
const OUTSIDER = '00000000-0000-4000-8000-000000000004';

const ownerMembership: Membership = {
  userId: OWNER_ID,
  organizationId: 'org-1',
  orgRole: 'owner',
  deactivatedAt: null
};
const trainerMembership: Membership = {
  userId: TRAINER_A,
  organizationId: 'org-1',
  orgRole: 'trainer',
  deactivatedAt: null
};

const grants: ClientGrant[] = [
  { clientId: 'client-a', userId: TRAINER_A, assignmentRole: 'primary', revokedAt: null },
  { clientId: 'client-b', userId: TRAINER_A, assignmentRole: 'primary', revokedAt: '2026-12-01' }
];

describe('roles and assignments', () => {
  it('accepts only known organization and assignment roles', () => {
    expect(isOrgRole('owner')).toBe(true);
    expect(isOrgRole('trainer')).toBe(true);
    expect(isOrgRole('admin')).toBe(false);
    expect(isOrgRole(42)).toBe(false);
    expect(isAssignmentRole('primary')).toBe(true);
    expect(isAssignmentRole('contributing')).toBe(true);
    expect(isAssignmentRole('delivering')).toBe(true);
    expect(isAssignmentRole('owner')).toBe(false);
  });

  it('treats a deactivated member as inactive and a missing one as absent', () => {
    expect(isActiveMember(trainerMembership)).toBe(true);
    expect(isActiveMember({ ...trainerMembership, deactivatedAt: '2026-12-01' })).toBe(false);
    expect(isActiveMember(undefined)).toBe(false);
  });

  it('finds only an active grant for that client and trainer', () => {
    expect(activeGrant(grants, 'client-a', TRAINER_A)?.assignmentRole).toBe('primary');
    expect(activeGrant(grants, 'client-b', TRAINER_A)).toBeUndefined();
    expect(activeGrant(grants, 'client-a', TRAINER_B)).toBeUndefined();
  });

  it('maps a verified profile role and ignores anything else', () => {
    expect(actorKind('coach')).toBe('trainer');
    expect(actorKind('client')).toBe('client');
    expect(actorKind(null)).toBe('unknown');
    expect(actorKind(undefined)).toBe('unknown');
  });
});

describe('authorization: no cross-trainer, cross-client or cross-location access', () => {
  it('gives the owner every client in the organization', () => {
    for (const clientId of ['client-a', 'client-b', 'client-c']) {
      expect(
        clientCapability({ actor: 'owner', clientId, isLegacyOwner: false, membership: ownerMembership, grants })
      ).toEqual({ read: true, manage: true, deliver: true, assignment: 'owner' });
    }
  });

  it('gives an assigned trainer only the clients they hold', () => {
    const mine = clientCapability({
      actor: 'trainer',
      clientId: 'client-a',
      isLegacyOwner: false,
      membership: trainerMembership,
      grants
    });
    expect(mine).toEqual({ read: true, manage: true, deliver: true, assignment: 'primary' });

    const other = clientCapability({
      actor: 'trainer',
      clientId: 'client-b',
      isLegacyOwner: false,
      membership: trainerMembership,
      grants
    });
    expect(other).toEqual({ read: false, manage: false, deliver: false, assignment: 'none' });
  });

  it('gives a delivering trainer session access without program editing', () => {
    const delivering: ClientGrant = {
      clientId: 'client-c',
      userId: TRAINER_B,
      assignmentRole: 'delivering',
      revokedAt: null
    };
    expect(
      clientCapability({
        actor: 'trainer',
        clientId: 'client-c',
        isLegacyOwner: false,
        membership: { ...trainerMembership, userId: TRAINER_B },
        grants: [delivering]
      })
    ).toEqual({ read: true, manage: false, deliver: true, assignment: 'delivering' });
  });

  it('keeps the legacy owner working without any grant row', () => {
    const legacy = clientCapability({
      actor: 'trainer',
      clientId: 'client-z',
      isLegacyOwner: true,
      membership: trainerMembership,
      grants: []
    });
    expect(legacy).toEqual({ read: true, manage: true, deliver: true, assignment: 'owner' });
  });

  it('denies a deactivated trainer even with an old grant', () => {
    const retired: Membership = { ...trainerMembership, deactivatedAt: '2026-12-01' };
    expect(
      clientCapability({
        actor: 'trainer',
        clientId: 'client-a',
        isLegacyOwner: false,
        membership: retired,
        grants
      })
    ).toEqual({ read: false, manage: false, deliver: false, assignment: 'none' });
  });

  it('denies a trainer without a membership and an unknown actor', () => {
    expect(
      clientCapability({ actor: 'trainer', clientId: 'client-a', isLegacyOwner: false, grants }).read
    ).toBe(false);
    expect(
      clientCapability({ actor: 'unknown', clientId: 'client-a', isLegacyOwner: true, grants }).read
    ).toBe(false);
  });

  it('lets a client reach only their own row', () => {
    expect(
      clientCapability({
        actor: 'client',
        clientId: 'client-a',
        isLegacyOwner: false,
        grants,
        ownClientId: 'client-a'
      })
    ).toEqual({ read: true, manage: false, deliver: true, assignment: 'client' });
    expect(
      clientCapability({
        actor: 'client',
        clientId: 'client-b',
        isLegacyOwner: false,
        grants,
        ownClientId: 'client-a'
      })
    ).toEqual({ read: false, manage: false, deliver: false, assignment: 'none' });
  });
});

describe('privilege escalation is refused', () => {
  it('lets only an owner or the legacy owner grant a client', () => {
    expect(canGrantClient({ actor: 'owner', isLegacyOwner: false, membership: ownerMembership })).toBe(true);
    expect(canGrantClient({ actor: 'trainer', isLegacyOwner: false, membership: trainerMembership })).toBe(false);
    expect(canGrantClient({ actor: 'trainer', isLegacyOwner: true, membership: trainerMembership })).toBe(true);
    expect(canGrantClient({ actor: 'client', isLegacyOwner: false })).toBe(false);
  });

  it('never lets a trainer grant themselves and never lets anyone self-assign', () => {
    expect(
      canAssignTrainer({
        actorUserId: TRAINER_A,
        targetUserId: TRAINER_A,
        actor: 'trainer',
        membership: trainerMembership
      })
    ).toBe(false);
    expect(
      canAssignTrainer({
        actorUserId: OWNER_ID,
        targetUserId: TRAINER_A,
        actor: 'owner',
        membership: ownerMembership
      })
    ).toBe(true);
    expect(
      canAssignTrainer({
        actorUserId: OWNER_ID,
        targetUserId: OWNER_ID,
        actor: 'owner',
        membership: ownerMembership
      })
    ).toBe(false);
    expect(
      canAssignTrainer({
        actorUserId: TRAINER_A,
        targetUserId: TRAINER_B,
        actor: 'trainer',
        membership: trainerMembership
      })
    ).toBe(false);
    expect(
      canAssignTrainer({ actorUserId: OUTSIDER, targetUserId: TRAINER_B, actor: 'unknown' })
    ).toBe(false);
  });
});

describe('attribution from server values only', () => {
  it('stamps the authenticated identity and ignores a supplied actor', () => {
    const first = serverActor(TRAINER_A);
    expect(first).toEqual({ authorId: TRAINER_A, updatedById: TRAINER_A, deliveredById: null });
    const later = serverActor(TRAINER_B, { authorId: TRAINER_A, deliveredById: null });
    expect(later).toEqual({ authorId: TRAINER_A, updatedById: TRAINER_B, deliveredById: null });
  });

  it('marks an entry with no server actor as unattributed', () => {
    expect(attributionLabel({ authorId: null, deliveredById: null, role: 'designed' })).toBe('unattributed');
    expect(attributionLabel({ authorId: 'x', deliveredById: null, role: 'delivered' })).toBe('unattributed');
    expect(attributionLabel({ authorId: TRAINER_A, deliveredById: 'y', role: 'designed' })).toBe(
      'server-recorded'
    );
    expect(attributionLabel({ authorId: null, deliveredById: TRAINER_B, role: 'delivered' })).toBe(
      'server-recorded'
    );
  });
});

describe('program versions and safe concurrency', () => {
  it('accepts a matching version and refuses a stale one', () => {
    expect(checkTemplateVersion({ id: 'p', version: 4, data: {} }, 4)).toEqual({ status: 'ok', version: 5 });
    expect(checkTemplateVersion({ id: 'p', version: 4, data: {} }, 3)).toEqual({
      status: 'conflict',
      expected: 3,
      current: 4
    });
    expect(checkTemplateVersion({ id: 'p', version: 1, data: {} }, 9)).toMatchObject({ status: 'conflict' });
  });

  it('refuses a missing or invalid version instead of overwriting', () => {
    expect(checkTemplateVersion({ id: 'p', version: 2, data: {} }, null)).toMatchObject({ status: 'invalid' });
    expect(checkTemplateVersion({ id: 'p', version: 2, data: {} }, 0)).toMatchObject({ status: 'invalid' });
    expect(checkTemplateVersion({ id: 'p', version: 2, data: {} }, 2.5)).toMatchObject({ status: 'invalid' });
  });
});

describe('owner-defined guidelines and locations', () => {
  it('validates a guideline title and body without storing anything here', () => {
    expect(guidelineProblem({ title: 'Progression', body: 'Add load only at the top of the range.' })).toBeNull();
    expect(guidelineProblem({ title: '  ', body: 'text' })).toContain('title');
    expect(guidelineProblem({ title: 'x'.repeat(121), body: 'text' })).toContain('title');
    expect(guidelineProblem({ title: 'Title', body: '' })).toContain('text');
    expect(guidelineProblem({ title: 'Title', body: 'x'.repeat(4001) })).toContain('text');
  });

  it('validates a location name and timezone', () => {
    expect(locationProblem({ name: 'Berlin', timezone: 'Europe/Berlin' })).toBeNull();
    expect(locationProblem({ name: '', timezone: 'Europe/Berlin' })).toContain('name');
    expect(locationProblem({ name: 'Berlin', timezone: 'berlin' })).toContain('timezone');
    expect(locationProblem({ name: 'Berlin', timezone: 'Europe/Berlin;drop' })).toContain('timezone');
  });
});

describe('roster scope and multi-location readiness', () => {
  it('scopes the roster by role and location', () => {
    expect(rosterScope('owner', 'owner', null)).toBe('organization');
    expect(rosterScope('owner', 'owner', 'loc-1')).toBe('location:loc-1');
    expect(rosterScope('trainer', 'trainer', null)).toBe('assigned');
    expect(rosterScope('client', null, null)).toBe('own');
    expect(rosterScope('unknown', null, null)).toBe('none');
  });
});
