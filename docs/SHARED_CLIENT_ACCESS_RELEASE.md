# Shared-client access release package — private-note boundary (review only)

Status: **prepared, not applied.** No production SQL, no merge activation, no
deployment and no infrastructure change is authorized by this document.

## Package contents (all already merged into main `db87d87` via PR #118)

| File | Role |
| --- | --- |
| `supabase/proposals/shared_client_access.sql` | The single additive migration: one restrictive RLS policy (`notes private boundary` on `public.coach_notes_secure`), one new `SECURITY DEFINER` helper (`private.pf_can_read_private_coach_note`), a guarded replacement of `public.pf_write_coach_note`, and a guarded replacement of `private.pf_broadcast_client_change`. One transaction; `lock_timeout` 5s, `statement_timeout` 60s; preflight fingerprints the deployed baseline and refuses with `55000` on any unrecognized definition or a second application. |
| `supabase/proposals/shared_client_access_rollback.sql` | Owner-gated reversal. Preflight fingerprints the post-migration baseline (`55000` on mismatch) and restores the prior function bodies and policy exactly — including the known contributor privacy defect, which is why rollback needs its own security review. No rows are touched. |

Semantics preserved and verified on the disposable PostgreSQL release chain:
contributing trainers keep contributing read/write, delivering assignments stay
read-only, private (non-shared) notes become invisible to contributors and their
mutation is refused by the versioned RPC, shared-note Realtime invalidations keep
reaching contributors while private-note invalidations no longer do, and the
cross-organization / no-membership denials are unchanged.

## Evidence already recorded

- PR #118 checks: 11/11 passed (github.com/armshokri-debug/PUREFUNCTION-AISTUDIO/pull/118).
- CircleCI pipeline #5 (validate + integration) PASS; portable PGlite acceptance scripts shared with GitHub.
- Independent disposable PostgreSQL 17.12 release-chain acceptance for `fcec9d8`:
  predecessor body fingerprints, real administrator grant, roster/history,
  private-note leak before and denial after, cross-org, workout
  plan/result/attribution, immediate revocation, replay/rollback refusal,
  catalog/ACL byte-exact restoration and unchanged stored rows — PASS
  (PR #118 conversation, 2026-12-18).
- Owner-supplied read-only Contabo authorization catalog (signed baseline
  `ca83b59`): contributing read/write, workout attribution and existing roster
  access are already installed in production; this package only narrows the
  private-note defect.

## Preconditions before application (each requires its own owner approval)

1. Frontend candidate: the reviewed release commit's GitHub checks green
   (WebKit browser gate included). PR #121 / #122 must be fully green before
   their merge; the running frontend does not depend on this SQL either way.
2. Signed release chain healthy on the trusted host
   (`docs/CONTABO_RELEASE_PROCEDURE.md`, "Prepare the Mac runner once").
3. §1 of the release procedure: encrypted-backup verification
   (`node scripts/backup/verify-and-decrypt.cjs`) and the isolated restore
   rehearsal (`scripts/backup/isolated-restore-rehearsal.cjs` against a
   disposable PostgreSQL 17 + `supabase/qa/phase1/contabo-coach-inventory.sql`
   inventory match) with a PASS receipt dated this window.
4. Verify both SQL files byte-for-byte against main `db87d87`
   (`git show db87d87:supabase/proposals/shared_client_access.sql`) and record
   their SHA-256 in the exit receipt before executing anything.

## Application sequence (owner-run, approved window only)

1. `psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/shared_client_access.sql`
   through the approved operator connection. The transaction either commits the
   whole package or nothing; the preflight fails closed on `55000`.
2. Postflight read-only checks (record outputs):
   - `pg_policies` shows `notes private boundary` as RESTRICTIVE/SELECT on
     `coach_notes_secure` and `notes scoped read` unchanged;
   - `md5(prosrc)` of `private.pf_can_read_private_coach_note`,
     `public.pf_write_coach_note`, `private.pf_broadcast_client_change` match
     the migration's expectations; re-running the migration returns `55000`.
3. Behavior checks on the production-shaped disposable stack (the same
   acceptance used in PR #118): contributing trainer cannot SELECT a private
   note and cannot write one (`42501`); can read/write shared notes; delivering
   assignment stays read-only; roster, history and workout writes unchanged;
   revoking the assignment removes access immediately.
4. Live coach acceptance with the real shared-client account (D'Marcus
   Crawford) after the approved frontend deployment: sees shared clients in the
   roster, opens the client, creates and assigns workouts, cannot see private
   notes/assessments/messages, and access disappears after revocation.

## Rollback

`psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/shared_client_access_rollback.sql`
only while the post-migration baseline matches (its preflight enforces this) and
only with separate owner/security approval, because it re-opens the known
privacy defect. Frontend rollback (`./pf-release rollback <release-id> <seal>`)
is independent and safe at any time; the frontend works with or without this SQL.

## Exit receipt (record with date + SHA-256s)

Backup PASS receipt; restore-rehearsal inventory match; applied SQL SHA-256s;
postflight fingerprint outputs; behavior-check results; coach-acceptance note;
rollback rehearsal verdict.
