# Coaching intelligence: Phase 1 architecture

Scope: the secure foundation for a multi-location coaching platform on top of the existing independent coach-roster model. Nothing here is deployed: the SQL is a reviewed proposal, validated in disposable PostgreSQL, and every production step needs explicit owner approval.

## Audit of the current model (verified from the repository)

- `public.profiles` (id → `auth.users`, `role` in coach/client, `client_id`) is the only link between an identity and its data; `private.my_client_id()` and `private.is_coach()` are the security-definer helpers the RLS policies use.
- `public.clients` is one row per client with a JSONB document and an immutable `coach_id`; `public.workouts` is one row per client per date with a JSONB document and `updated_at`; `public.program_templates` is one JSONB row per template.
- Every coach today reads and writes every client: the `clients`, `workouts` and `exercises` policies grant a coach access by role alone (`private.is_coach()`). Ownership is single-coach and immutable, so there is no authorized second trainer and no organization boundary. That is the gap Phase 1 closes; narrowing these policies is a deliberate, reversible change, not an additive one.
- Concurrency is already per-row: `updated_at` is echoed back and compared on update, a stale value raises `40001`, and workout results go through `save_workout_results_secure` with an expected version. Program template edits use `pf_update_program_template` with an expected document.
- Nothing records who changed what: JSONB documents keep content and `updated_at`, but there is no actor, no history and no audit trail. A coach could not be shown to have written or completing anything.
- Invitation, activation, deactivation and recovery already exist for coaches (`coach_allowlist`, `pf_list_trainers_v2`, `pf_manage_team_coach`, invitation Edge Functions) and for clients (one-email invitation, verified password activation). Phase 1 keeps them and adds organization membership and client-level authority.

## Target architecture (Phase 1 foundation)

- **Organization** (`public.organizations`): one owner today, many later. Every client row carries `organization_id`; a single organization is created from the current installation, so no record moves.
- **Location** (`public.locations`): named within an organization with a timezone; a client may belong to one location. It is the future dimension for multi-location analytics.
- **Membership** (`public.org_members`): `owner` or `trainer`, one row per user, with `deactivated_at`. The database decides the role, never the browser and never user metadata.
- **Authorized trainer-client access** (`public.client_trainers`): the single source of truth for *who may work with which client*, with `primary`, `contributing` or `delivering`. It never copies client data: a trainer shares the one client row. The legacy `clients.coach_id` stays as the primary owner for compatibility and is backfilled into the grant table.
- **Server-enforced attribution**: `author_id`, `updated_by` and `delivered_by` on workouts and `updated_by` on templates are written by a trigger from `auth.uid()`. A client-supplied actor is overwritten, and a later update cannot change the original author.
- **Audit trail** (`private.audit_events`): append-only, written by security-definer triggers on inserts and updates of clients, workouts, templates, notes, assessments and goals. It records actor, organization, client, location, action, subject id and a server timestamp, plus the *names* of the changed fields — never their values, so no health or coaching content enters the trail.
- **Program versions** (`private.program_versions`) and a `version` column on templates: each edit stores the previous document, the actor and a server timestamp; `pf_update_template_version` refuses a stale expected version with `PT409`, so concurrent edits cannot lose work.
- **Attribution roles apart**: the *designer* is the author of the template a session came from, a *contributing* trainer may edit the same client's program, and the *delivering* trainer is whoever logged the session, recorded on the workout row.
- **AI foundation, without any external service**: owner-authored `private.org_guidelines` (the owner's own rules, never client data) and `pf_owner_activity_report`, an owner-only aggregate (sessions per trainer, clients per location, completion counts) with no names, notes or documents. Any future analysis reads that shape, never raw client content, and no data leaves the host.

## Access rules (database-enforced)

| Actor | Reads | Writes |
| --- | --- | --- |
| Owner | every client, location and report in the organization | membership, grants, guidelines, any client |
| Trainer | own clients, granted clients, their own templates | own/granted clients' workouts and notes |
| Delivering trainer | one granted client's session | that session's results only |
| Client | own row and own sessions | own results through the existing versioned RPC |

Any coach without a grant, any other organization, and any browser-supplied role is refused (`42501`). An owner cannot be removed by another trainer; a trainer cannot grant themselves a client.

## Migration and rollback

- The proposal is **additive first**: new tables, columns, helpers and triggers; the only replaced objects are the four `clients`/`workouts` SELECT/INSERT/UPDATE policies, which are restored verbatim by the rollback file.
- Order: guard on the baseline shape → create the organization and backfill every client → backfill membership and grants from `coach_id` → narrow policies → install attribution and audit triggers → install versioning → grant the owner-only report.
- Rollback restores the original policies, drops the triggers before their functions, then the added tables and columns. Historical documents are untouched, so no record is lost either way; `organization_id` and the attribution columns are dropped only after their values are no longer needed.
- Validation is isolated: disposable PostgreSQL 17, a synthetic baseline fixture, synthetic accounts and rolled-back writes. No production connection, no real rows, no deployment.

## Foundation delivered in this phase

`supabase/proposals/coaching_intelligence_phase1.sql` with `..._rollback.sql`, the isolated fixture and assertions in `supabase/qa/phase1/`, the CI workflow `pf-coaching-intelligence-phase1-docker.yml`, and the typed application model in `src/lib/organization.ts` with tests. Next milestone: the multi-location analytics screens and the owner guidelines editor, both reading only the aggregate shape above.
