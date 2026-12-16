# Recovery and stability audit — 2026-11-13

## Scope and release contract

Repository: https://github.com/armshokri-debug/PUREFUNCTION-NEW

Production: https://armshokri-debug.github.io/PUREFUNCTION-NEW/

Supabase: `rugwzvztweiffprkxfdc`. Work is on `recovery/stability-2026-11-13`.
No production DDL, migrations, Auth account changes, or application-record edits are authorized by this audit.
Merge only after required validation passes. Source migration files are not permission to execute SQL.

## Recovery evidence

- Inspected all four commits in the new repository through baseline `236417f`.
- The requested audit file did not exist at that baseline.
- Verified SHA256 checksums for the owner's source recovery ZIP and complete Git bundle.
- Cloned the bundle locally and verified it with `git bundle verify`; source assets and all four commits restored.
- This is a successful **source restoration drill**, not a production database restoration drill.
- The existing source backup excludes live database rows, Auth accounts, private Storage bytes, service secrets, email configuration, and hosting settings. Its own README correctly says so.
- Added a dependency lockfile so installs use reproducible package versions.
- Archived the two applied November 5 ownership migrations under `supabase/recovered_migrations/`.
- Captured live column, constraint, policy, grant, trigger and function definitions in `supabase/schema-reference-2026-11-13.json`. It contains no client rows or credentials and is **not a restorable full backup**.
- Recovered all six deployed Edge Function implementations, including previously absent `invite-trainer` and `food-parse`.

## Database comparison

Production contains `coach_notes_secure`, `food_entries`, `food_items`, `favorite_meals`, `posture_reviews_secure`, `posture_public_reports`, independent coach ownership and `save_workout_results_secure` which the imported frontend did not use.
Migration filenames in the imported repository do not match all applied versions; several changes were made outside recorded migration history. Never replay the old migration directory against production.

Read-only integrity checks found four client records, eleven workouts, no ownerless clients, no orphan workouts and no public Storage buckets. One coach and one client account were present; no second real coach was created for testing.

## Implemented repairs

- Cloud roles come from the database profile. Role preview switches are available only in local demo mode.
- Key cloud workspaces by account ID and reject invalid profile roles; ignore stale profile requests after logout/account changes.
- Handle the deployed signup email-verification contract, consume verification links and provide a resend action. Recovery tokens are removed from the URL before use.
- Read/write coach notes in the secure table. Never put them into the client-readable profile JSON. Clients only render the server-filtered shared notes.
- Send client workout results through the existing restricted RPC with a version token and an explicit field whitelist. Clients cannot upload a replacement prescription.
- Use version-conditional profile/workout updates and deletes. Conflicts stop automatic retries and require a fresh load. Pending local changes are not replaced by incoming realtime updates.
- Restore the existing normalized food diary contract with manual portion/calorie/protein entry, unknown-value handling, server-side authorization and an idempotency key. Keep legacy nutrition targets and daily logs.
- Display client-safe published posture summaries from the existing report projection. Keep the approved body illustration, movement solver, PRI/ROM/strength testing and assessment history intact.
- Restore head-coach account invitation controls through the existing RPCs; client ownership remains automatic and cannot be transferred by this UI.
- Show unavailable template/data states rather than silently hiding them.
- Remove the competing Pages workflow which published the repository directly. Deploy built output only after validation.
- Pin browser CI to supported Ubuntu 24.04, add responsive/cloud/library/PWA checks and fix test mocks to reflect independent coach ownership and verified signup.
- Await exercise-library persistence before closing the editor; failed writes retain the form and existing uploaded media. Replaced media is not automatically deleted.
- Upgrade vulnerable development test dependencies; npm audit returned zero findings after the upgrade.

## Security verification

Inspected live RLS policies and privileged function bodies, not just the RLS enabled flags.
A read-only transaction impersonated each existing account using JWT claim settings and the `authenticated` role, then rolled back. Assertions passed for:

- Coach client rows belong to that coach.
- Client profiles and workouts belong only to that client.
- Clients cannot select private coach notes or internal posture reviews.
- An unknown authenticated subject cannot select clients, workouts or secure notes.

This does not replace a test with two independently verified real coaches. Mock tests are separately labeled and never claimed as live authentication or email-delivery tests.

Existing Supabase advisors identify extension placement, public referral RPCs, authenticated SECURITY DEFINER APIs, and disabled leaked-password protection. The legitimate RPCs were reviewed for authorization checks; advisor warnings are not automatically proof of a bypass. Private backup/allowlist tables with RLS and no policies intentionally deny access. No advisor-driven production SQL was executed.

## Remaining limits and release gates

- Full disaster recovery remains unverified until a private database/Auth/Storage backup is restored to an isolated project. Never test restore against production.
- The recovered schema reference and archived migrations do not establish a clean, replayable schema from an empty database; dependencies and migration-history drift need an approved isolated reconciliation.
- No real invitation, signup, password-reset delivery, or two-device account test was performed. Sending mail to real users was not used as a test fixture.
- Email-link resolution now maps missing or retired production URL settings to the recovered site while preserving explicit staging URLs. Unit tests cover this mapping. Function deployment and public smoke results are recorded in PR #1; actual inbox delivery remains unverified. Secrets were not read or changed.
- The full earlier private Posture interpretation/review interface is not present in this source history. Existing secure drafts are preserved; this repair exposes published summaries, not a fabricated replacement editor.
- Automatic food parsing, photo nutrition, favorite-meal editing and historical review authoring are not verified by this release. The existing data and deployed parsing function are preserved.
- Exercise edits and exercise videos use the existing shared library authorization model, not per-coach ownership. Do not store private client information in the shared catalog.
- Live concurrent coach/client workout edits are rejected on a stale version; automatic merge of conflicting edits is intentionally not attempted.

## Validation record

Local TypeScript checks, unit suite and production build passed; the suite has 87 tests after recovery-contract coverage was added.
Local Chromium execution is restricted by the workspace; browser validation runs in GitHub Actions.
Completed pre-release browser runs reported zero responsive failures and zero unvisited views at all four sizes, plus passing library, PWA and cloud-flow checks. Later changes add messaging, independent-coach isolation, secure-note/food persistence, failed-save and cancelled-recovery coverage.

The authoritative final head SHA, check conclusions, merge state, Edge Function versions and production smoke result are recorded in [PR #1](https://github.com/armshokri-debug/PUREFUNCTION-NEW/pull/1) and its linked Actions runs. This document does not infer deployment from a source commit. No production database migration is part of this release.


## Follow-up: strict sign-in portals

The Coach/Client selector previously changed the form copy but accepted either account type, routing it to its database role. The follow-up rejects a mismatch before mounting any workspace and signs that attempted session out on this device only. The account's role remains server-controlled. Correct-portal, wrong-password, wrong-portal, reload/session and other-device session cases are covered by the cloud browser suite.

Remaining recovery work is separate from this UI fix. The Supabase connector exposes no full backup/Auth/Storage export or backup-restore drill capability; no development branch exists. The old `audiovido/Purefunction-2` repository returned 404 during source recovery discovery. No missing editor or complete disaster-recovery backup is claimed restored from those unavailable sources.

## Follow-up: template preview and main-only AI Studio pushes

PR #3 adds a read-only program-template preview and focused synthetic browser tests, including long unbroken text at all four required widths. The preview does not change template persistence or prescriptions. Local reviewer TypeScript, 87 unit tests, build and test syntax checks passed; reviewer local Chromium execution was blocked by the environment. Author-reported browser results are distinguished from GitHub validation on the integrated commit.

AI Studio supports owner pushes to main only. Main pushes now trigger validation while Pages publication is a separate manual workflow requiring the full reviewed main SHA. Both validation and deployment run the new preview test. No production SQL or data modification is part of this follow-up. Actual CI, merge and release outcomes are recorded in PR #3 and its Actions runs; this document does not infer publication from a source push.

## Owner-approved template editing backend — 2026-11-14

- Explicit owner approval authorized only the reviewed `supabase/proposals/program_template_editing.sql`; its test script was not executed against production.
- Applied migration: `20261114064338_secure_program_template_editing`, archived verbatim with provenance under `supabase/recovered_migrations/`. The original proposal warning describes its pre-approval state; this record identifies the actual applied version. Do not replay the archive.
- The affected table was empty immediately before and after installation. Preflight captured its policies/grants and confirmed the new function/trigger names were absent. Existing coach ownership helpers matched the locally tested definitions. No client/workout/Auth rows were changed.
- Live verification: RLS remains enabled; existing SELECT/INSERT/DELETE ownership policies remain unchanged; direct UPDATE is denied to anon/authenticated; the RPC has an empty search_path and is executable by authenticated only; the invariant trigger is enabled; malformed payloads are rejected. Read-only rolled-back calls by anonymous and unknown authenticated subjects were denied. An anonymous HTTP request reached the registered RPC and returned SQLSTATE 42501.
- Isolated PostgreSQL checks passed for the revised SQL test suite, malformed payload regressions, direct-write denial, two simultaneous connections rejecting a stale save with 40001, and scoped schema rollback. These used synthetic fixtures and a minimal compatible schema with the actual ownership-helper definitions, not a full production restore.
- The advisor added the expected authenticated SECURITY DEFINER API notice for this RPC. Authorization is explicit inside the static function; no anonymous execute privilege was introduced. Other advisor findings were unchanged. Reference: https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable .
- Frontend source cd78c8745679db1fb74e7150b9351f6d7a2f00cb passed run https://github.com/armshokri-debug/PUREFUNCTION-NEW/actions/runs/43565679110 including 91 unit tests, responsive/library/PWA/cloud checks and focused editor validation. Mock browser tests do not prove positive live account saves. Frontend publication and smoke results must be checked separately.

## Independent coach library candidate — 2026-12-09

Pinned from the published coach baseline with PR #97 feature changes and necessary Phase 1 SQL only. See [trainer library acceptance]( TRAINER_PROGRAM_LIBRARY.md). CI and actual Contabo schema acceptance remain pending at creation. Do not uninstall populated trainer schema, merge, or deploy without the owner's explicit approval.

See the [Contabo coach schema compatibility record](CONTABO_COACH_SCHEMA_COMPATIBILITY.md) for the inventory-specific atomic cutover and frontend rollback.

## Coach collaboration review

See [the production-baseline audit and operational rollback](COACH_COLLABORATION.md) for the isolated coach collaboration candidate.

## Production consolidation review
See [release readiness and the open-PR audit](PRODUCTION_CONSOLIDATION.md) for the branch based on the verified Contabo checkpoint.

### Program stabilization after 3e8639d
Synthetic authenticated SQL tests cover membership, rollback, assignment
replay and private Head Coach delivery. The Mac freezer binds the original
Head Coach packet and builds from two clean commit archives. Local acceptance
does not establish production host state, owner approval or recovery of a real draft.
