# Phase 1 validation and outstanding evidence

The 2026-12-05 read-only Production catalog review verified the exact client, workout, assignment, template and Storage policy names and expressions, the guarded results and template RPCs, and the Realtime publication membership. It queried PostgreSQL catalogs only. These definitions are represented in the synthetic fixture for PostgreSQL acceptance.

Phase 1 changes existing SELECT policies in place. The canonical client authorization helper scopes contribution to an active coach in the same organization with an active grant. A delivering trainer can call the existing locked workout result RPC with its original payload validation, and cannot rewrite the plan directly. An owner is scoped to the client's organization. Client profile updates keep their existing guard. The protected template write RPC carries its existing ownership and document checks; the new version endpoint serializes through the same row lock. No credential, row data, application deployment or live database migration is part of this PR.

## Evidence still required

- Execute the checked SQL against a disposable Supabase stack built from a complete approved schema-only baseline, including the deployed Auth hooks, Storage service and Realtime service. PostgreSQL policy tests verify Storage table visibility, but do not validate object transfer, signed URL revocation or HTTP authorization.
- Verify subscription access and revocation for each role in a real Realtime connection. PostgreSQL Changes DELETE events require separate treatment because Realtime cannot apply row access checks after deletion. The existing publication and product subscriptions were preserved. A migration to scoped private Broadcast must test reconnect, revoke, delete and refresh behavior before replacing existing subscriptions.
- Verify the legacy trainer-transfer RPC and invitation lifecycle in a disposable Supabase stack, including archive and reinstatement, the first client of a newly confirmed coach, and phase rollback after an assignment has been used. Cover goals, assessments and file visibility through the actual app roles.
- A release rollback must preserve Phase 1 audit history, program revisions and assignment metadata in an approved backup. The SQL down rehearsal removes the new structures and preserves legacy rows. It is not a data-loss-free downgrade after Phase 1 writes.

## Future modules

CRM leads, coaching analytics, scheduling, billing and integrations should carry an explicit organization identifier. Scope locations, instructors, enrollments, payment-account references and external IDs to the organization with tenant-bound foreign keys and uniqueness. Use immutable actor and source references for audit and access through RLS or narrow guarded RPCs. Keep AI inputs within the organization and client grant, separate identifiers from derived analytics, and apply retention rules to copied data. Multiple organizations for a single user will require changing the current membership key to `(organization_id, user_id)` and selecting an explicit organization context. The first release intentionally keeps one active organization per user.
