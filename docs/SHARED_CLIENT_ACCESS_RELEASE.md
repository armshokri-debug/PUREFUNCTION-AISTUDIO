# Shared-client access release package — private-note boundary (review only)

> **Historical snapshot — 2026-12-26.** The `main 4a08fc4`, PR #121/#122 and “prepared, not applied” statements below describe an earlier repository state. They are not evidence of the current `main` or the live Contabo release. The project owner reports that current Production is on Contabo (`app.pure-function.com`); the live pointer has not yet been independently inventoried in this workflow. Do not use this document as proof of Production state or as authorization to apply SQL. Re-check the current signed pointer and current repository SHA first.
>
> For the merged W03 status and current rollout gates see [docs/W03_SHARED_CLIENT_ACCESS.md](W03_SHARED_CLIENT_ACCESS.md); this page remains the earlier release-package snapshot.


Status: **prepared, not applied.** No production SQL, no merge activation, no
deployment and no infrastructure change is authorized by this document.

## Current release state

- Main `4a08fc4`. The package's two SQL files landed with PR #118 (`76605b6`)
  and are byte-identical today: nothing merged after `76605b6` touches
  `public.coach_notes_secure`, `public.pf_write_coach_note` or
  `private.pf_broadcast_client_change`, so the pinned preflight fingerprints
  still describe the deployed baseline.
- PR #121 (custom-exercise classification) is merged on top of `db87d87`; PR
  #122 (time-prescription UX) is frontend-only and green.
- The application works with or without this SQL, so the SQL window and the
  next frontend release can run in either order. Applying it needs only the
  approval chain below.

## Package contents (merged into main at `76605b6` via PR #118)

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

- PR #118 checks: 11/11 passed, `independent-coach-library` and `Scoped data
  architecture` included
  (github.com/armshokri-debug/PUREFUNCTION-AISTUDIO/pull/118).
- CircleCI validate and integration on that head PASS (workflow
  `2e6a7204-8455-475d-9c0f-1e81f8acf098`); the portable acceptance scripts are
  shared with GitHub.
- The same contract is re-exercised headlessly on every run: the
  `independent-coach-library` job runs
  `supabase/qa/phase1/trainer-program-library-acceptance.cjs`, which applies
  this SQL to the reconstructed deployed baseline, asserts the contributor
  denial on private notes, the shared-note writes, workout writes and
  attribution, and immediate revocation, then proves the rollback restores
  functions, ACLs and stored rows byte-exactly and that both files refuse a
  replay (`55000`).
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

1. Signed release chain healthy on the trusted host: the packaged operator is
   installed (`docs/CONTABO_RELEASE_PROCEDURE.md`, "Prepare the Mac runner
   once") and `python3 scripts/release/contabo-chain-install.py inventory`
   prints a live commit matching the active release pointer.
2. §1 of the release procedure: encrypted-backup verification
   (`node scripts/backup/verify-and-decrypt.cjs`) and the isolated restore
   rehearsal (`scripts/backup/isolated-restore-rehearsal.cjs` against a
   disposable PostgreSQL 17 + `supabase/qa/phase1/contabo-coach-inventory.sql`
   inventory match) with a PASS receipt dated this window.
3. Reviewed frontend candidate: its own head's GitHub checks green (WebKit
   browser gate included). PR #121 is merged; PR #122 must be fully green
   before its merge. The running frontend does not depend on this SQL either
   way.
4. Verify both SQL files byte-for-byte against main `4a08fc4` — unchanged since
   `76605b6` (`git show 4a08fc4:supabase/proposals/shared_client_access.sql`)
   — and record their SHA-256 in the exit receipt before executing anything.

## Application sequence (owner-run, approved window only)

1. `psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/shared_client_access.sql`
   through the approved operator connection. The transaction either commits the
   whole package or nothing; the preflight fails closed on `55000`.
2. Postflight read-only checks (record outputs):
   - `pg_policies` shows `notes private boundary` as RESTRICTIVE/SELECT on
     `coach_notes_secure` and `notes scoped read` unchanged;
   - `md5(prosrc)` of `private.pf_can_read_private_coach_note`,
     `public.pf_write_coach_note` and `private.pf_broadcast_client_change`
     equal the three post-migration fingerprints pinned in the rollback
     preflight (`supabase/proposals/shared_client_access_rollback.sql`). Those
     are exactly the values a later rollback demands, so recording them proves
     the rollback gate will open. Re-running the migration returns `55000`.
3. Behavior checks on the production-shaped disposable stack — the acceptance
   recorded in PR #118, now a CI script:
   `node supabase/qa/phase1/trainer-program-library-acceptance.cjs`.
   Contributing trainer cannot SELECT a private note and cannot write one
   (`42501`); can read/write shared notes; delivering assignment stays
   read-only; roster, history and workout writes unchanged; revoking the
   assignment removes access immediately.
4. Live coach acceptance with the real shared-client account (D'Marcus
   Crawford) after the approved frontend deployment: sees shared clients in the
   roster, opens the client, creates and assigns workouts, cannot see private
   notes/assessments/messages, and access disappears after revocation.

## Frontend activation (separate approval; outside this SQL window)

This package ships no frontend byte. The next frontend release goes out through
§4 of `docs/CONTABO_RELEASE_PROCEDURE.md` on the signed chain
(`database=retain`: prepare → seal → a separate activation approval), or, for
the GitHub Pages build, with the manual `Deploy to GitHub Pages` dispatch on
`main` carrying its full reviewed commit SHA as `reviewed_sha` — a wrong branch
or a short/mismatching SHA fails before building. Neither path depends on this
SQL, so the two approvals cannot block each other.

## Rollback

`psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/shared_client_access_rollback.sql`
only while the post-migration baseline matches (its preflight enforces this) and
only with separate owner/security approval, because it re-opens the known
privacy defect. Frontend rollback (`./pf-release rollback <release-id> <seal>`)
is independent and safe at any time; the frontend works with or without this SQL.

## Exit receipt (record with date + SHA-256s)

Backup PASS receipt; restore-rehearsal inventory match; the main SHA the SQL
bytes were compared against (`4a08fc4`) with the two file SHA-256s; postflight
fingerprint outputs; behavior-check results; coach-acceptance note; rollback
rehearsal verdict.
