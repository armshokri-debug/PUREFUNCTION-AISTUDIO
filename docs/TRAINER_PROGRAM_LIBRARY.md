# Trainer Program Library acceptance

The independent release candidate starts at Contabo-published coach checkpoint `dcc57c7ff9bd099c7abfc1a8080b59bb7e25b252` and transfers the reviewed feature changes from PR #97 at `e568eff0a890c4ac1027f318782d1db9d25f2b27`. No commercial platform or production deployment is included. This is a draft pending independent CI and actual Contabo compatibility evidence.

## Verified contract (2026-12-10 review against `c800984`)

- `public.pf_list_trainer_programs()` returns one JSON object per visible template with **top-level** `data`, `number`, `revision`, `ownerId`, `designer` and `editable`; only `id` and `days` are merged into `data`. `supabase/qa/phase1/trainer-program-library.sql` asserts this row shape and the staff attribution (`editable`, `designer`, `program_number`) with `IS DISTINCT FROM` so a missing field fails instead of comparing as NULL.
- Assignment: `pf_assign_trainer_program` recomputes the identical dates, requires the exact preview, refuses a stale program revision, a changed client context version and any occupied date the preview did not list, and writes independent workouts in one transaction with a retry receipt keyed by `(actor, request_id)`.
- Attribution: assigned workouts carry `programSource` (program, revision, creator and assigner, with names withheld when the profile display name is an email or a UUID) and it survives later client edits. Notes carry `author_id`, `authored_at` and `author_label` from the database, never from the browser.
- Frontend degradation: when the RPCs are absent the Programs view keeps the prior template flow, the client Goals section renders no extra card instead of an error, and the client note entry hides instead of failing.

Apply the additive `supabase/proposals/trainer_program_library.sql` after the Phase 1 coaching intelligence and coach acceptance proposals in isolated verification. The frontend keeps the prior library when the new RPC is unavailable. The migration assigns immutable numbers to existing templates without replacing their contents, IDs or ownership. Missing creator names display as Unassigned Designer.

- Private drafts and edits are owner-scoped. Ready programs are discoverable by authenticated trainers in the same active organization. Client context and note access retain the existing client authorization boundary. Authenticated identity and database timestamps provide attribution.
- Assignment recomputes the dates and requires confirmation of the exact preview and any occupied dates to retain. A saved program revision and client context revision guard against stale plans. One transaction writes the independent workouts and retry receipt. A fixed week means seven days. Calendar months end at the corresponding day, clamped to the last valid day, with the end date excluded.
- The trainer reviews deterministic limitation matches and suggestions. Suggestions do not modify prescriptions. Future AI request types are local interfaces with no provider, network call or credentials.

CI exercises the additive proposal on a populated disposable PostgreSQL fixture and the workflow in a Chromium browser with a synthetic API. Live rollout and production acceptance require separate approval.

## Assignment assistant

The assistant resolves supported English instructions against the signed-in coach's ready programs and active client roster. Training days, frequency, ambiguous identities, occupied dates and coaching findings are reviewed before an explicit final confirmation. The server uses the existing transactional assignment RPC, preview, revision and conflict checks.

Dictation checks for an installed on-device English language pack and keeps the transcript editable. Other browsers use the same typed request field. Mic audio, transcript, identities, goals, limitations, dates and workout history stay outside the provider interface. The optional on-device provider receives only week-day frequency and duration signals, can return advisory weekdays only, and has a strict schema, cancellation and timeout. No provider or external call ships with this feature.

Explainable review suggestions use exercise catalog tags and the client's own recent completed sets before the planned start. Logged pain and a higher first planned load may prompt review. Suggestions never modify workouts.

## Release package for the existing Contabo coach application

The proposal is additive and data-preserving: no existing template, account, workout, note or result is rewritten, renumbered or deleted. It adds one identity column, two private tables, three new columns on `coach_notes_secure`, and six RPCs, and it never drops or moves existing data.

### SQL dependencies and order

Apply in this order, each reviewed separately, each under `psql -X -v ON_ERROR_STOP=1`:

| Order | File | What this feature needs from it |
| --- | --- | --- |
| 1 | `supabase/proposals/coaching_intelligence_phase1.sql` (PR #89) | `private.basic_is_coach`, `private.pf_org_of_user`, `private.pf_org_of_client` — the organization scope used by program visibility |
| 2 | `supabase/proposals/phase1_coach_acceptance.sql` (PR #95) | `public.save_coach_workout_batch` — the single transactional workout write |
| 3 | `supabase/proposals/trainer_program_library.sql` (this PR) | the library itself |

Existing baseline objects used as-is: `public.program_templates` with its `version` column and `private.program_versions` history (the deployed program template editing migration), `public.coach_notes_secure`, and the Phase 1 `private.can_manage_client` / `private.my_client_id` authorization helpers.

### Independence from the commercial multi-tenant upgrade

The feature does **not** require the commercial upgrade (tenant plane, control plane, entitlement triggers, second stack, new server). It does require the two coach SQL proposals above, because the library's discoverability rule — a draft visible only to its owner, a ready program visible to trainers in the same active organization — is expressed with the Phase 1 organization helpers rather than a duplicate rule set.

Release options for the existing Contabo coach application:

1. **Frontend only (smallest safe step).** Deploy the reviewed build. The library and assignment entry points stay on the prior template flow, the goals card is not added, and the client note entry stays hidden. No SQL, no migration, zero database risk.
2. **Full feature.** Apply proposals 1–3 in the order above, then reload PostgREST. New columns and the identity number are additive; a partially applied proposal rolls back whole because it runs in one transaction.
3. **Commercial upgrade later.** No change to this package; the entitlement plane binds on top of the same Phase 1 schema.

Operational rollback retains all additive schema and data. Withdraw the feature only with a separately verified compatible frontend; preserve the active database and fix forward after writes. The uninstall SQL is disposable-fixture-only and refuses populated state even when its explicit fixture switch is enabled. Never run it against Contabo. In particular retain program numbers, context, assignment receipts, note attribution and workout provenance. The prior frontend against the upgraded schema still needs target-specific verification.


## Independent release gate

The standalone fixture runs proposals 1–3 on PostgreSQL 17 without commercial tables or scripts. It checks populated rollback refusal and cold-fixture uninstall separately. It does not certify target compatibility. Before any real migration: verify the current Contabo schema and which prerequisites are already applied; verify off-host backup and restoration, exact frontend configuration, effective role grants, existing account membership, prior frontend compatibility, and the dependency order. A maintenance window and owner approval remain mandatory. No new server is a requirement for preparing this candidate; target verification must not modify the live database.

## Observed Contabo profile

For the observed Phase 1-absent, batch-present host, use the [compatibility package](CONTABO_COACH_SCHEMA_COMPATIBILITY.md). The review artifact renders one atomic migration and excludes the previously applied batch proposal.
