# Independent coach release — 2026-12-12

A release of the trainer-requested features on the **existing Contabo coach application**, without the
commercial multi-tenant platform. It contains no control plane, tenant plane, entitlement, organization
or Realtime change, and it does not touch `main`, Production or any credential.

| Item | Value |
| --- | --- |
| Release branch | `release/coach-2026-12` |
| Base (deployed coach release) | `dcc57c7` — PR #95, the operational Contabo release |
| Feature source (reviewed) | `e568eff` — PR #97, trainer program library and client planning |
| Feature SQL for this branch | `supabase/proposals/coach_program_library.sql` (coach-scoped, no organization objects) |
| Withdrawal | `supabase/proposals/coach_program_library_withdraw.sql` (non-destructive) |

## What ships

- **Trainer program library**: numbered programs (`PF-001…`), category, goal, duration, sessions per week,
  draft/ready state, designer attribution, search, trainer and category filters.
- **Weekly assignment**: start date, training days, frequency, fixed weeks or calendar months, exact
  preview, occupied-date review, one transactional write with a retry receipt, per-workout provenance.
- **Client planning context**: goals and movement/exercise/equipment limitations, versioned, shared with
  the client read-only.
- **Attributed notes**: server-owned author identity and timestamp; a coach can see notes a client wrote
  about their own training; clients never see private notes.
- **Assignment assistant**: local text parsing, optional on-device dictation, explicit review of every
  scheduling decision, deterministic limitation/progression warnings. No provider, no network call.
- **Responsive workspace**: the client workspace gains one section navigation (Exercises, Assessment,
  Progression, Goals & Limitations, Notes, Nutrition) at 375/768/1024/1440 px.

## Verified SQL dependency chain

Apply in this order. Each file is a separate review; none is applied by this branch.

| # | File | Needed for | Applied on dcc57c7? |
| --- | --- | --- | --- |
| 1 | `supabase/proposals/phase1_coach_acceptance.sql` | `public.save_coach_workout_batch(jsonb)`, the single transactional workout write; the duration-aware result payload | No — proposal only |
| 2 | `supabase/proposals/coach_program_library.sql` | number, revision, library RPCs, context, assignment, note attribution | No |

Objects the proposal uses that are **already deployed** on the coach host: `private.basic_is_coach()`,
`private.can_manage_client(text)`, `private.my_client_id()`, `public.program_templates` (with its
`pf_update_program_template` editor and revoked direct UPDATE), `public.coach_notes_secure`,
`public.clients.coach_id`, `public.workouts` with `unique (client_id, date)`.

Two deliberate differences from the multi-tenant proposal in PR #97, both required by the deployed schema:

1. **No `version` column exists** on `public.program_templates`. This release adds an additive `revision`
   column and a `BEFORE UPDATE` trigger that advances it on every write, so the library's optimistic
   concurrency also covers the existing `pf_update_program_template` editor.
2. **No `profiles.display_name` dependency.** Coach names come from the Auth user metadata
   (`raw_user_meta_data->>'display_name'`), with the same email/UUID guards the client already applies.

Program visibility is coach-scoped: a draft is visible only to its author, a ready program is visible to
every verified coach of this single-team application. When the organization schema is adopted later, this
predicate is the only line that changes; no table, RPC or client contract changes with it.

## Data preservation

The proposal is additive. It does not rewrite, renumber or delete an existing template, workout, note,
result or account.

- Existing templates receive an immutable `program_number` and start at `revision = 1`.
- New state lives in two new private tables (`client_training_context`, `trainer_program_assignments`).
- Three nullable columns are added to `coach_notes_secure`.
- Existing rows are never copied between tables, and no customer record is read by the release tooling.

## Deployment order

```sh
# 0. Preflight — read-only, no customer rows read, prints a receipt digest.
PF_SCHEMA_DB_URL='postgresql://…' PF_RELEASE_TARGET=contabo \
  node scripts/release/check-contabo-schema.mjs --json schema-compatibility.json

# 1. Pin the reviewed commit (owner commits the manifest after review).
node scripts/release/coach-release.mjs --sha <reviewed 40-char SHA> --pin

# 2. Review run: verifies SHA, file digests, backup receipt and prints the plan. Writes nothing.
node scripts/release/coach-release.mjs --sha <SHA> --manifest release/coach-2026-12.manifest.json \
  --backup-receipt backup-receipt.json

# 3. Apply, only with both SHA approvals and the verified backup receipt.
PF_RELEASE_TARGET=contabo PF_RELEASE_DB_URL='postgresql://…' \
  node scripts/release/coach-release.mjs --sha <SHA> --manifest release/coach-2026-12.manifest.json \
  --backup-receipt backup-receipt.json --apply \
  --approve-sql=<SHA> --approve-frontend=<SHA>
```

The runner applies `phase1_coach_acceptance.sql` only when `save_coach_workout_batch` is absent, then
`coach_program_library.sql`, reloads PostgREST and runs the post-deployment probes. It refuses to apply
without `PF_RELEASE_TARGET=contabo`, both approvals equal to the release SHA, a backup receipt whose
`releaseSha` matches and whose `restoreVerified` is `true`, and a passing read-only schema check.

The **frontend is never published by the runner**. Build the reviewed commit (`npm ci --legacy-peer-deps
&& npm run build`) and publish the emitted `dist/` through the existing coach release mechanism, pinned to
the same SHA, after the SQL step and the PostgREST reload.

### Backup receipt format

```json
{ "releaseSha": "<40-hex>", "archiveSha256": "<64-hex>", "verified": true,
  "restoreVerified": true, "createdAt": "2026-12-12T10:00:00Z" }
```

It proves a restorable encrypted copy exists for this exact release and that it was restored at least once.
`PF_BACKUP_MAX_AGE_HOURS` (default 24) bounds its age. The receipt never contains credentials.

## Post-deployment validation (run by the runner, then by the owner)

Runner probes: the six RPCs exist, `authenticated` may execute them, `anon` may not, both private tables
exist, `revision` exists, and the two write triggers are enabled.

Owner smoke test on the coach host, with a consented synthetic client: create a program, mark it ready,
assign it with the assistant (text and dictation), verify 24 scheduled workouts and occupied-date
handling, edit one assigned workout and confirm `programSource` survives, add a client note and confirm
attribution, and confirm the prior template editor still saves.

## Withdrawal (rollback)

```sh
psql "$PF_RELEASE_DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coach_program_library_withdraw.sql
```

The withdrawal drops **only the six RPCs**, which is what switches the feature off; the new client falls
back to the prior template flow because it treats a missing RPC as "not installed". It deliberately keeps
every program, number, revision, goal, limitation, note, attribution, assignment receipt, scheduled
workout and provenance row, plus the additive columns, private tables and write triggers. It proves this
in its own assertions.

Withdraw the frontend first. Re-applying the proposal on the withdrawn state restores the feature on the
preserved data — CI runs exactly that cycle on a disposable Supabase stack.

A destructive purge of the new columns and tables is intentionally **not** provided. It would discard data
trainers created after the release and requires a separate decision, separate backup and separate review.

## CI evidence for this branch

| Check | What it proves |
| --- | --- |
| `validate` | strict TypeScript, unit tests, three builds, PWA, responsive 375/768/1024/1440, trainer builder, weekly board, cloud flow, program-template preview, anti-embedding guard |
| coach stack `isolated` | real Supabase: the proposal applied twice, full acceptance assertions, withdrawal preserving every row, re-apply on the preserved data, then GoTrue/SMTP/PostgREST/Realtime and the encrypted restore |
| `release-gate` | every release gate and its owner action, non-destructive |

## Remaining production prerequisites (owner)

1. An approved SSH session to the coach host and the exact reviewed SHA checked out there.
2. A fresh encrypted backup for that SHA, restored once, with a receipt as above.
3. `psql`/`node` on the host, and `PF_RELEASE_DB_URL` supplied through the operator environment (never committed).
4. The `--pin` manifest committed after review, so the digests are pinned to the release SHA.
5. Both SHA approvals, the SQL window, and the PostgREST reload.
6. Publish the pinned `dist/` and run the owner smoke test; keep the prior build for frontend rollback.

No paid service, new server, credential change or production write is part of this package.
