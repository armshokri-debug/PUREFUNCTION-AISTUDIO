# Phase 1 coach acceptance · 2026-12-08

## Decision

**HOLD production.** This candidate branches from main at `bb94d7e9e12c5a2cb88ca58b99af384f79ff5f81`. The schematic Body Assessment, approved illustrations and biomechanics engine stay at the main baseline. PRs #93 and #94 and schematic experiments are excluded. The candidate contains a separate, additive SQL proposal. The public domain and application data were inspected only through unauthenticated HTTPS. This work performed no production write, shipment, email or backup operation.

## Coach changes and evidence

| Check | Expected result | Evidence |
| --- | --- | --- |
| Copy Week | Source and occupied destination survive. The occupied date keeps its stable row and all recorded results. The copied session and exercises have fresh IDs. A dedicated action confirms planned replacement and skips days with results. Repeating the same copy is a no-op. | Workout domain tests. Disposable PostgreSQL tests enforce atomic multi-day writes, retry acknowledgement, stale versions and owner restrictions. |
| Timed results | Coach and client can log duration with weight, reps and RPE. Inputs accept seconds or minutes. A timed per-side prescription presents left and right durations. Existing numeric timed entries remain visible. Missing fields from older client builds preserve existing duration; explicit null clears it. | PostgreSQL result RPC test and synthetic browser cloud flow. |
| Template start | The first planned session falls on the selected date, and subsequent offsets hold across month and year boundaries. Existing schedules and results are preserved. | Domain tests and browser template workflow with an occupied destination, failed batch, retry and reload. |
| Visceral fat | Clearing the field stores JSON null and leaves existing snapshots intact. | Synthetic browser flow and existing assessment comparisons. |

The storage model has a unique client/date constraint. Added sessions share their destination day and completion status. Their instructions, exercise IDs and superset order remain separate. Individual completion, session RPE and results still follow the existing day-level model. Schedule batches use versioned row updates and the existing RLS under a security-invoker RPC. Approval of the SQL and deployment must be coordinated because the new frontend depends on the batch endpoint and the optional duration fields.

## Contabo acceptance

| Check | State |
| --- | --- |
| Public endpoint | **PASS** for HTTPS GET to `https://app.pure-function.com/` on 2026-12-08. HTTP 200 returned `/assets/index-DWl0x69k.js` and `/assets/index-Yw8TrFnL.css`. The serving SHA was not independently recovered from public HTML. |
| Host state | **HOLD.** Owner handoff reports 11/11 healthy services, release `e785831`, encrypted local backups and a QA Head Coach. Real Head Coach and Developer Coach were absent. This environment has no approved Contabo SSH session or redacted catalog/backup manifest to confirm those internal items. |
| Actual email, invite and recovery | **HOLD.** The application uses server-owned roles, verified emails, dedicated invite/recovery handlers and a fresh sign-in after recovery. Existing recovery uses the configured APP_URL and only selects between its known alternate domains when one was configured. Production's effective APP_URL, Auth redirect allowlist, provider identity and inbox receipt need host and owner verification. Browser mocks exercise the UI only. |
| Isolation / sync | **PASS** for native GoTrue, scoped reads and Supabase Realtime workout updates against the recorded schema in [the isolated CI run](https://github.com/armshokri-debug/PUREFUNCTION-AISTUDIO/actions/runs/48037154234). **HOLD** for acceptance against a fresh Contabo schema and configuration. See the [owner handoff](PHASE1_OWNER_HANDOFF.md). |
| Backup and recovery | **HOLD** for current Contabo. Repository backup tooling includes database, Auth and Storage metadata and media export. The prior encrypted Drive upload and isolated restore in the backup guide describe the hosted Supabase project. Obtain redacted Contabo path/timestamp/hash, encryption and offsite-transfer verification, plus isolated service-restore evidence. Inventory Nginx/compose, Auth signing and email configuration and dependent secrets separately in owner-controlled encrypted storage. |

### Supported account setup after approval

1. Rehearse on an isolated host with synthetic coach and client records, a local SMTP catcher, isolated keys and no production volumes. Pin the reviewed Supabase and app releases. Confirm that client browsers get the intended trusted frontend origin and that token-bearing links and logs keep secrets private.
2. On production, first capture redacted checks of the server-owned head-coach setting and allowlist, verified profiles, current roster ownership, runtime APP_URL/Auth allowlist, sender configuration and whether a role change affects the QA account. Preserve the QA record and its ownership. The head-coach setting is singular in the referenced architecture, so switching it requires explicit approval and before/after ownership checks.
3. Register the approved Head Coach email through the reviewed server settings/allowlist procedure after approval. Use the existing verified coach activation path. The recipient owns their password and the owner never needs to share it.
4. Use the supported Head Coach invitation path for the approved Developer Coach identity. Restrict its roster and privileges to explicitly approved synthetic fixtures or keep it in isolated QA. Do not assign real clients or give a head-coach role by default. Check client-facing directory, messages and profile view to confirm invisibility. An invisible developer with real-client permissions remains unapproved and unverified.
5. With consent, verify one delivered branded invite and one recovery link to owner-controlled inboxes, exact callback origin, portal selection, expired/reused link behavior and sign-out/fresh sign-in after password update. Test isolation for two coaches and two clients with realistic workflow data in the isolated stack.

### Release and rollback after approval

1. Freeze the reviewed Git SHA and asset hashes. Capture deployed artifact, reverse-proxy target and prior function definition/grants. Verify encrypted offsite copies and a network-isolated restore with DB, Auth, media bytes and configuration.
2. Apply the proposal to a schema-faithful dry run first, using actual catalog signatures. Compare pre/post security attributes. Confirm PostgREST discovers the batch RPC. Validate invitation, recovery, empty/occupied calendar, template, coach/client results, conflicts, RLS, media and assessment history. Run desktop, mobile and WebKit checks.
3. Under explicit SQL and rollout approvals, stage the SQL before the frontend. Verify both releases coexist against additive data. Deploy the reviewed frontend through the existing Contabo release mechanism with the prior build retained. Validate public origin, version, login and save smoke. Stop on any preservation, permission, delivery or save failure.
4. Roll back the frontend to the previously recorded build first, leaving additive SQL in place so earlier clients preserve new duration keys. Do not roll back customer data. A SQL revert requires a separate review of active clients and stored duration; the original function cannot be restored blindly once those values exist. Keep rollback steps separate from invitation or role changes.

## Next commercial phase

PR #89 (`b7dd340`) supplies the freeze, prior isolated Auth/Realtime acceptance and approved schema evidence. PR #91 (`8cc8039`) adds control-plane and tenant-plane SQL, clean-target guard, registry, branding and entitlement wiring, operator UI/CLI, and two-stack acceptance. PR #92 (`044add7`) separates credential consumers and the protected encrypted schema export. They remain separate from this coach release.

| Dependency | Remaining gate |
| --- | --- |
| First real Pure Function organization | Establish verified owner and mailbox, validate existing client boundaries, and use the supported registration path. Decide whether the existing app must stay as its own environment or needs a separately approved data-preserving transition. Never point the clean-target initializer at a populated store. |
| Independent customers | Pin isolated Supabase versions and schema-only inputs. Measure two-stack capacity; separate volumes, origins, keys, SMTP, backup rotation and restore targets. |
| Isolation and branding | Prove token/Realtime/storage isolation with two independent stacks; scope brand and entitlement revision to the configured tenant ID. Verify origin, wordmark and branded emails. |
| Central administration | Deploy the private registry and operator interface only after operator authorization and audit acceptance. Verify least privilege, revision receipts, subscription gates and operational ownership. |
| Provisioning | Rehearse idempotent registration, signed-config/secret injection, empty database guard, invitation, recovery, revocation and second-customer rollback. Reuse trusted schema export and recorded backups. |

## Deferred AI Program Designer

Use isolated tenant methodology versions maintained by authorized trainers with audit history. Retrieve only minimum authorized client context server-side under the existing roster boundary. Validate structured draft plans against exercise IDs, schedule, prescriptions, units, constraints and authorization. Show draft provenance and changes to a trainer for explicit approval. Assignment goes through the same versioned, idempotent calendar write and preserves existing results. Store generation/draft/approval/assignment versions and audit events. Keep AI credentials in server-side secret storage with tenant limits, redaction and provider controls. Define approved methodology, schema, retention and evaluation cases before integration.
