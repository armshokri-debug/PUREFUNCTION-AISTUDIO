/**
 * Coaching intelligence: the typed foundation for organizations, locations,
 * authorized trainer-client access and attribution.
 *
 * These helpers mirror the database rules so the interface can show the right
 * controls, and nothing here decides access on its own: the database policy is
 * the authority, and a mismatch must fail closed. No personal or health value is
 * ever derived, formatted or sent by this module.
 */
import type { Role } from '../types';

export type OrgRole = 'owner' | 'trainer';
export type AssignmentRole = 'primary' | 'contributing' | 'delivering';
export type ActorKind = 'owner' | 'trainer' | 'client' | 'unknown';

export interface Membership {
  userId: string;
  organizationId: string;
  orgRole: OrgRole;
  deactivatedAt: string | null;
}

export interface Location {
  id: string;
  organizationId: string;
  name: string;
  timezone: string;
  archivedAt: string | null;
}

export interface ClientGrant {
  clientId: string;
  userId: string;
  assignmentRole: AssignmentRole;
  revokedAt: string | null;
}

/** What one actor may do with one client, as the interface shows it. */
export interface ClientCapability {
  read: boolean;
  manage: boolean;
  deliver: boolean;
  /** The trainer's part in this client's work, for labelling only. */
  assignment: AssignmentRole | 'owner' | 'client' | 'none';
}

const ORG_ROLES: readonly OrgRole[] = ['owner', 'trainer'];
const ASSIGNMENT_ROLES: readonly AssignmentRole[] = ['primary', 'contributing', 'delivering'];

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === 'string' && ORG_ROLES.some((role) => role === value);
}

export function isAssignmentRole(value: unknown): value is AssignmentRole {
  return typeof value === 'string' && ASSIGNMENT_ROLES.some((role) => role === value);
}

/** Active means present, not revoked and not deactivated. */
export function isActiveMember(membership: Membership | undefined): boolean {
  return Boolean(membership) && membership?.deactivatedAt === null;
}

export function activeGrant(
  grants: readonly ClientGrant[],
  clientId: string,
  userId: string
): ClientGrant | undefined {
  return grants.find(
    (grant) => grant.clientId === clientId && grant.userId === userId && grant.revokedAt === null
  );
}

/**
 * The capability for one actor and one client. `isLegacyOwner` is the existing
 * `clients.coach_id`, kept for compatibility with records created before grants.
 */
export function clientCapability(input: {
  actor: ActorKind;
  clientId: string;
  isLegacyOwner: boolean;
  membership?: Membership;
  grants: readonly ClientGrant[];
  ownClientId?: string | null;
}): ClientCapability {
  if (input.actor === 'client') {
    const own = Boolean(input.ownClientId) && input.ownClientId === input.clientId;
    return { read: own, manage: false, deliver: own, assignment: own ? 'client' : 'none' };
  }
  if (input.actor !== 'owner' && input.actor !== 'trainer') {
    return { read: false, manage: false, deliver: false, assignment: 'none' };
  }
  const owner = input.actor === 'owner' || input.isLegacyOwner ||
    (isActiveMember(input.membership) && input.membership?.orgRole === 'owner');
  if (owner) return { read: true, manage: true, deliver: true, assignment: 'owner' };
  // A trainer without an active membership keeps nothing, even with an old grant.
  if (!isActiveMember(input.membership)) {
    return { read: false, manage: false, deliver: false, assignment: 'none' };
  }
  const grant = activeGrant(input.grants, input.clientId, input.membership?.userId ?? '');
  if (!grant) return { read: false, manage: false, deliver: false, assignment: 'none' };
  const manages = grant.assignmentRole === 'primary' || grant.assignmentRole === 'contributing';
  return { read: true, manage: manages, deliver: true, assignment: grant.assignmentRole };
}

/** A trainer may only work with a client through an active grant. */
export function canGrantClient(input: {
  actor: ActorKind;
  membership?: Membership;
  isLegacyOwner: boolean;
}): boolean {
  if (input.actor === 'owner') return true;
  if (input.actor !== 'trainer') return false;
  if (!isActiveMember(input.membership)) return false;
  return input.membership?.orgRole === 'owner' || input.isLegacyOwner;
}

/** Nobody grants themselves; the owner grants, a trainer may not escalate. */
export function canAssignTrainer(input: {
  actorUserId: string;
  targetUserId: string;
  actor: ActorKind;
  membership?: Membership;
}): boolean {
  if (input.actor !== 'owner' && input.membership?.orgRole !== 'owner') return false;
  if (input.actorUserId === input.targetUserId) return false;
  return isActiveMember(input.membership);
}

/** Whose name an entry is attributed to, from server values only. */
export function attributionLabel(input: {
  authorId: string | null;
  deliveredById: string | null;
  role: 'designed' | 'delivered';
}): 'unattributed' | 'server-recorded' {
  const value = input.role === 'designed' ? input.authorId : input.deliveredById;
  return value ? 'server-recorded' : 'unattributed';
}

/**
 * Who the server stamps on a write: the authenticated identity and nothing the
 * browser sent. A previous author is kept; a delivered trainer is never taken
 * from the submitted document.
 */
export function serverActor(
  authenticatedUserId: string,
  previous?: { authorId?: string | null; deliveredById?: string | null }
): { authorId: string; updatedById: string; deliveredById: string | null } {
  return {
    authorId: previous?.authorId ?? authenticatedUserId,
    updatedById: authenticatedUserId,
    deliveredById: previous?.deliveredById ?? null
  };
}

/** A program edit needs the version the editor loaded. */
export interface VersionedTemplate {
  id: string;
  version: number;
  data: unknown;
}

export type VersionCheck =
  | { status: 'ok'; version: number }
  | { status: 'conflict'; expected: number; current: number }
  | { status: 'invalid'; reason: string };

export function checkTemplateVersion(
  current: VersionedTemplate,
  expected: number | null
): VersionCheck {
  if (expected === null || !Number.isInteger(expected) || expected < 1) {
    return { status: 'invalid', reason: 'Reload the program before saving.' };
  }
  if (expected !== current.version) {
    return { status: 'conflict', expected, current: current.version };
  }
  return { status: 'ok', version: current.version + 1 };
}

/** The owner's own guidelines; never a client's health record. */
export function guidelineProblem(input: { title: string; body: string }): string | null {
  const title = input.title.trim();
  const body = input.body.trim();
  if (title.length < 1 || title.length > 120) return 'Enter a guideline title of 1–120 characters.';
  if (body.length < 1 || body.length > 4000) return 'Enter guideline text of 1–4000 characters.';
  return null;
}

/** A location is valid when it has a name and a timezone the platform accepts. */
export function locationProblem(input: { name: string; timezone: string }): string | null {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) return 'Enter a location name of 1–120 characters.';
  if (!/^[A-Za-z]+\/[A-Za-z_]+$/.test(input.timezone)) return 'Choose a timezone such as Europe/Berlin.';
  return null;
}

/** How the roster groups clients: one trainer's, the owner's or one location's. */
export function rosterScope(actor: ActorKind, orgRole: OrgRole | null, locationId: string | null): string {
  if (orgRole === 'owner') return locationId ? `location:${locationId}` : 'organization';
  if (actor === 'trainer') return 'assigned';
  if (actor === 'client') return 'own';
  return 'none';
}

/** Who signed in, from the verified profile role only. */
export function actorKind(role: Role | null | undefined): ActorKind {
  if (role === 'coach') return 'trainer';
  if (role === 'client') return 'client';
  return 'unknown';
}
