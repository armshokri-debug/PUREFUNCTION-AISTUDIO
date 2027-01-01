# AGENTS.md — Pure Function

## Current operating baseline — 2026-12-26

The owner reports that current Production is hosted on Contabo at
`https://app.pure-function.com/`. The former GitHub Pages app and hosted
Supabase project `rugwzvztweiffprkxfdc` are historical references, not proof of
current Production state. The current Contabo signed release pointer, deployed
Edge Function versions, current backup/restore coverage and real Resend delivery
remain unverified until fresh evidence is recorded. The repository's current
`main` SHA must be read from GitHub; never infer the live commit from a PR or
from these historical notes.

The GitHub Pages workflow is a separate legacy/manual deployment target and
must not be treated as a Contabo Production deployment. Contabo frontend
activation uses the signed release chain. Production SQL migrations remain
separately gated by explicit owner approval. The only current host-side
evidence command approved without a deployment is
`python3 scripts/release/contabo-readonly-inventory.py`; it is read-only and
does not verify backup/restore or email delivery.


Owner: Armin. Answer him in short, simple Persian. He is not a programmer.

## Current project

- Repository: https://github.com/armshokri-debug/PUREFUNCTION-AISTUDIO
- Production (owner-reported): https://app.pure-function.com/ on Contabo.
- Backend: self-hosted Supabase/Edge Functions on the Contabo deployment (live host/API/database inventory not yet independently verified).
- Legacy hosted Supabase project: `rugwzvztweiffprkxfdc` (historical; do not treat as current Production).
- Recovery branch: `recovery/stability-2026-11-13` (historical).
- Read `README.md`, `docs/BODY_FIGURE.md` and `docs/RECOVERY_STABILITY_AUDIT_2026-11-13.md` for historical context, then follow the current operating baseline above.

The owner's current mission authorizes direct development, testing, PR creation and release when critical checks pass. Old planner-only/Gemini/Claude role restrictions are superseded. Do not ask the owner to run routine commands.

## Non-negotiable rules

1. Never delete or overwrite real user data during maintenance. Never publish private records or credentials.
2. Every production database migration requires explicit owner approval. Source SQL and archived applied migrations are not approval. Never touch the old empty `messages` table; the active table is `coach_messages`.
3. Do not redraw or replace approved BodyFigure assets or change assessment/exercise logic as a design fix. Preserve the current Pure Function identity.
4. No horizontal scrolling at 375, 768, 1024 or 1440 pixels. Grid children need `min-w-0`. Use wrapping layouts and explicit single-column grids where needed. Touch targets must be at least 44px and phone inputs at least 16px.
5. Roles come from verified server profiles and RLS, never editable user metadata or a browser toggle. Cloud coaches and clients have separate workspaces. Demo role switches are local only.
6. Never put private coach notes in `clients.data`. Use the secure table. Clients may log workout results only through the existing restricted RPC and version token.
7. Do not merge or deploy with critical test failures. Never claim a mock test proves live email delivery or a real multi-account flow.
8. Update the audit and this status after major changes. The audit distinguishes implemented code, verified behavior and unfinished recovery work.

## Commands

`npm ci --legacy-peer-deps`, `npm run lint`, `npm test`, `npm run build`.

Browser checks: `e2e/responsive-check.cjs`, `e2e/cloud-flow.cjs`, `e2e/library.cjs`, `e2e/pwa.cjs`. See `e2e/README.md`.

## Code map

- `src/App.tsx`: coach/client workspaces and navigation.
- `src/cloud/useClientsStore.ts`: versioned profile/workout synchronization.
- `src/cloud/secureNotes.ts`: secure notes adapter.
- `src/cloud/Session.tsx`: login, verification and recovery.
- `src/components/coach/ClientDetail.tsx`: existing client features and assessment tabs.
- `src/components/BodyFigure.tsx`, `src/lib/bodyModel.ts`: approved figure and joint solver.
- `src/lib/spectrum.ts`: existing findings logic.
- `src/components/FoodDiary.tsx`: normalized diary adapter, separate from legacy targets.
- `src/components/PostureReports.tsx`: published client-safe summary projection.
- `src/components/coach/CoachAccounts.tsx`: existing head-coach invitation APIs.

## Status — 2026-11-13

Strict sign-in portal checks are being added on `fix/strict-signin-portals`. Coach credentials must be refused on Client sign-in and vice versa, using the database-owned role after credential verification. Recovery changes are tracked in PR #1; read its current checks and deployment record for the final release status. Source backup checksums and Git bundle restoration passed. Live read-only ownership/RLS assertions passed for the existing coach/client and an unknown authenticated identity. Local TypeScript, unit tests and build pass; 87 unit tests. Browser CI gates must pass on the release head. No production database changes or real-user test mail were performed.

Full database/Auth/Storage restoration, complete fresh-database migrations, real email delivery and the earlier private posture-review editor remain unverified or unavailable. Read the audit before claiming full recovery.

## AI Studio and release workflow

The owner can push from AI Studio only to main; Gemini cannot push or manage branches. Do not instruct the owner to push an AI Studio branch or create a duplicate PR. Maintainer integrations may use a temporary branch/PR when the diff is reviewed and CI is complete.

PR validation is not a Production deployment. The GitHub Pages workflow deploys only the legacy Pages target; it is not the current Contabo release. Never dispatch it as a substitute for Contabo activation. A Contabo frontend release requires the signed release chain, a fresh read-only live inventory, current encrypted-backup verification and isolated restore evidence. Edge Function deployment is a separate operation and must be verified independently. Production SQL migrations require explicit owner approval. Never claim that a green PR preview proves a live client workflow, email delivery, or current backup coverage.

After maintainer changes land, AI Studio must load current main before the next edit; do not overwrite newer workflows from an older snapshot. Chat response copy controls belong to AI Studio responses, never the Pure Function UI.

## Status — template editing, 2026-11-14

Template editor source is in main from cd78c8745679db1fb74e7150b9351f6d7a2f00cb; its Recovery validation run 43565679110 passed, including PWA and focused editing tests. With explicit owner approval, the exact reviewed SQL proposal was applied as Supabase migration 20261114064338 (secure_program_template_editing). The applied copy is archived in supabase/recovered_migrations/. No production test fixtures or application-record writes were executed. Catalog/privilege checks and read-only denial checks passed; anonymous HTTP RPC access returns 42501. Local synthetic tests also cover malformed payloads, two-connection stale writes and scoped schema rollback. Positive real-account template saving remains unverified. Frontend publication is separate; check its actual deployment/smoke run before claiming the editor is live. AI Studio must synchronize current main before the next task.

## Status — TypeScript strict mode, 2026-12-05

`tsconfig.json` now sets `"strict": true`; see [the strict-mode record](docs/TYPESCRIPT_STRICT_2026-12-04.md). A temporary control file proved all five strict flags are enforced, and the application sources already passed: no `any`, `@ts-ignore`, assertion or compiler setting was added or weakened. `npm run lint` is now the strict gate; run `npm test`, `npm run build`, both browser builds and the production base-path bundle before releasing. Strict mode does not publish anything, does not change the database, RLS, authentication or coach/client workflows, and does not replace the manual Deploy workflow.

## Status — reliability and error monitoring, 2026-12-05

Strict mode cannot be switched off silently: `node scripts/check-strict.cjs` runs in `validate.yml` and `deploy.yml` before lint, and its nine synthetic self-test cases prove the guard fails on a missing, disabled or string `strict` and on a turned-off null/`any` flag. Failure monitoring is centralized in `src/lib/monitoring.ts` and records allowlisted machine values only (release, build, role, category, code, class, count, times, online); unknown codes, releases, messages, names, notes, workout values, tokens and passwords are dropped, not stored. See [the record](docs/ERROR_MONITORING_2026-12-05.md). Delivery is bounded on every path (one attempt per second, 20 per minute, one request in flight, 8-second timeout, deltas that sum to the session total, separate attempted/delivered/failed/dropped counters) and a receiver that fails three times is paused instead of retried; a role, build or signed-in account change, including a same-role switch, ends the session and makes older responses stale. The prepared receiver lives in `server/monitor/` with [deployment requirements](docs/MONITORING_RECEIVER_DEPLOYMENT.md); it is **not deployed**. Nothing is sent anywhere by default: delivery needs an owner-approved https endpoint in `VITE_ERROR_ENDPOINT`, and monitoring never throws into a save, a sign-in or a render. No production, Supabase, Contabo or deployment change, and no paid service, was made.

## Status — coach acceptance, 2026-12-08

The Phase 1 coach candidate is scoped to the four coach reports. Preserve the original schematic assessment. Read [Phase 1 coach release](docs/PHASE1_COACH_RELEASE.md) and the [owner handoff](docs/PHASE1_OWNER_HANDOFF.md) for isolated Supabase evidence, the SQL prerequisite, operational holds and the rollback sequence.

## Independent coach library candidate — 2026-12-09

Pinned from the published coach baseline with PR #97 feature changes and necessary Phase 1 SQL only. See [trainer library acceptance]( docs/TRAINER_PROGRAM_LIBRARY.md). CI and actual Contabo schema acceptance remain pending at creation. Do not uninstall populated trainer schema, merge, or deploy without the owner's explicit approval.

The [Contabo coach schema compatibility record](docs/CONTABO_COACH_SCHEMA_COMPATIBILITY.md) pins the observed batch-present inventory and the secure frontend rollback.

## Coach collaboration review — 2026-12-12

The candidate starts at the verified Contabo checkpoint `1caac7b`. See [the coach collaboration audit](docs/COACH_COLLABORATION.md) for access rules, review gates and the data-preserving rollback.

## Contabo collaboration release package — 2026-12-12

One reproducible, review-only package: `scripts/migration/render-contabo-collaboration-release.mjs` renders the single additive migration (preflight, `coach_collaboration.sql`, postflight, one transaction), `scripts/migration/package-contabo-release.mjs` assembles it with the runbook and `SHA256SUMS`, and CI publishes it as the `coach-collaboration-release` artifact. Read [the release package runbook](docs/CONTABO_COLLABORATION_RELEASE.md). The package applies no previously deployed migration and deletes no rows. Deployment, merge and production changes still require explicit owner approval.

## Production consolidation candidate

Use [the consolidation audit](docs/PRODUCTION_CONSOLIDATION.md) for the frontend-only operator and its acceptance gates. Live Contabo preparation and journal reconciliation require the exact installed operator, approved inputs and the trusted host. Any live activation or rollback requires separate owner approval.

## Athlete analytics
The shared Progression/Progress/History panel is read-only. Keep completed
results separate from prescriptions, dates separate from recorded session
status, and timed results out of strength estimates. See the Phase 1 notes
in docs/PRODUCTION_STABILIZATION.md. Validate through the existing cloud
browser flow and athlete analytics unit tests.


## P0 closure — Head Coach synchronization, 2026-12-15

Independently reviewed hotfix `3e8639d` (parent: active release `2f3134f`) and
the same change in PR #106 at `7074caf`. A held duplicate create no longer sends
its workouts, a transfer follows RLS instead of evicting an authorized Head
Coach, and recovery into the canonical client is insert-only, atomic and
no-overwrite. Two sequenced releases with one command each are recorded in
[the release procedure](docs/CONTABO_RELEASE_PROCEDURE.md): the frontend-only
hotfix first, then the consolidated release after the read-model SQL. Two
cosmetic follow-ups (dead-end retry on a duplicate without workouts; a residual
review copy after successful recovery) are noted there for the next cycle.

## Stabilization after the Head Coach hotfix

The repository command is a freezer only. Use the frozen artifact and independent
stage approvals described at the top of docs/CONTABO_RELEASE_PROCEDURE.md.

## Status — shared-client W03 merged, 2026-12-28

Track A (PR #140) and W03 (PR #139) are merged on `main` at `87f181d`. CI on
that commit passed every completed job; the `darwin/arm64` build job was
cancelled by GitHub runner capacity and is being rerun. Repository-level
root-cause analysis, frontend fixes and the review-only SQL proposals are
recorded in [docs/W03_SHARED_CLIENT_ACCESS.md](docs/W03_SHARED_CLIENT_ACCESS.md).
Automated coverage exercises shared roster visibility, creating and assigning
workouts, and role-scoped private-note/assessment/message boundaries in
Chromium, WebKit and the portable PGlite acceptance chain. Both
`shared_client_access.sql` and `shared_client_roster_status.sql` remain
separate owner-approved production SQL steps. Production Contabo commit,
catalog and live assignment evidence remain unverified without approved
read-only access; no production write, SQL execution, deployment or live coach
acceptance was performed, and the shared-client roadmap milestone stays pending
until that live acceptance passes.

## Status — cross-client group workout move RPC proposal (stacked, 2026-12-31)

PR #149 (`601ac19`) made a single cross-client workout move atomic and kept
multi-workout cross-client moves blocked. A separate stacked PR adds the final
group-move design in [docs/CROSS_CLIENT_WORKOUT_MOVE_ATOMICITY.md](docs/CROSS_CLIENT_WORKOUT_MOVE_ATOMICITY.md):
the additive `supabase/proposals/cross_client_workout_move.sql` RPC with
server-side permission for both clients, expected versions of both client rows
and every workout row, deterministic locks, all-or-nothing rollback, occupied
destination and recorded-result (including weight-only) rejection, stable IDs
and server versions, and `cross_client_workout_move_rollback.sql` that drops
only the function without deleting data. The UI stays single-workout unless a
build explicitly sets `VITE_CROSS_CLIENT_MOVE_RPC=true`; `recordSync.ts` never
sends multiple independent cross-client PATCHes. Isolated PGlite, unit and
synthetic Chromium/WebKit tests cover the contract. No SQL was executed on a
real database, no merge/deploy occurred, and Production remains unchanged.
Production SQL application, backup/restore, activation and live acceptance are
separate owner-approved steps; #142/#144 stay outside this release and #109 is
not a substitute for W03.
