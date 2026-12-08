# Phase 4 integrated candidate — 2026-12-08

Frozen parents: commercial foundation `8cc803936bd6612ca891c0e76c256921625584c0` (PR #91), operational Contabo release `dcc57c7ff9bd099c7abfc1a8080b59bb7e25b252` (PR #95). This is a new draft integration branch. No main merge, production migration, credential change, deployment or account operation is authorized by this commit.

- Preserve all four coach fixes, explicit recovery-link redemption, existing Assessment art, and exact approved Phase 1 SQL. Preserve commercial runtime tenant configuration, separate control and tenant databases, entitlement and branding, and private Realtime design.
- Integration uses exact published blobs for 26 nonoverlapping paths and a three-way source combination for five common paths. Keep both CI gates, both acceptance documentation sets, and the existing synthetic test coverage. The native coach acceptance workflow additionally permits this exact draft branch.
- Parent CI evidence: PR #91 runs 47646013673, 47646013565, 47646013691, 47646013726 passed; PR #95 runs 48061526046 and 48061526324 passed. Parent results do not establish integration correctness.
- Owner-reported Contabo evidence: release published at dcc57c7, nine functional acceptance checks passed, isolated DB/Auth/REST/Gateway/Storage/Realtime/Edge and TLS recovery passed. Fresh-host recovery, scheduler activation, independent key custody and Head Coach handover remain open. These reports concern the existing installation, not this candidate.

## Acceptance gates

1. All integrated strict/lint/unit/browser, coach stack, platform and two-tenant CI checks pass on the new head. The two-tenant stack applies both the commercial tenant plane and the Phase 1 coach SQL, then exercises actual GoTrue client onboarding, quota/subscription transitions, coach workout writes, private Realtime and client result logging on both isolated Supabase instances. Do not assume separate parent suites prove cross-feature integration.
2. Validate the combined SQL order against the privately captured current Contabo schema in a disposable environment. The tenant clean-target initializer must never run on the populated operational Pure Function stack. Use a separate fresh control plane and a clean second tenant; prove role, JWT, Realtime, Storage, subscription and branding isolation. No private schema archive or credentials in Git.
3. Keep the hosted legacy project's credential-boundary work separate (PR #92 and protected environments). No live credential reads from the draft branch.
4. No production promotion without owner review, fresh-host capacity evidence, and a data-preserving migration/rollback plan. Do not make actual customer accounts or subscriptions as test fixtures.

## Private Contabo schema compatibility

Use the existing trusted encrypted-export receipt format. The receipt must identify a recent **Contabo** capture of the intended source, the source run and commit, the archive SHA-256, and the `public/private` schema-only scope. Independently confirm source provenance through the trusted operator. A previously exported hosted-project schema cannot certify Contabo. A partially applied or already commercial schema needs a reviewed migration-state comparison.

On a dedicated, network-isolated rehearsal machine with locally cached images and a local Docker daemon, check out the exact reviewed release. Keep the mounted working directory and temporary storage private and encrypted. Run:

```sh
PF_OFFLINE_REHEARSAL=yes scripts/migration/verify-schema-archive.sh \
  "$PRIVATE_SCHEMA_DIR" "$PRIVATE_AGE_IDENTITY" \
  "$EXPORT_RUN_ID" "$EXPORT_SHA" "$RELEASE_SHA" phase4
```

The verifier decrypts locally, checks receipt, digest and archive inventory, rejects row data and restores only to its disposable loopback stack. It runs the same schema assembly as the two-tenant CI and rolls back its synthetic enrollment transaction. Record only the sanitized result and pinned identifiers. This validates application DDL, the Auth hook, roles, private Realtime catalog and clean enrollment. The archive scope excludes Storage policies, provider credentials and rows. Service-level verification for the captured Contabo configuration and populated upgrade remains a separate gate.

## Two rollout paths

| Existing Pure Function | New organizations |
| --- | --- |
| Pin the current deployed frontend, functions, effective database schema, Auth origin/signing identity, private Storage policy inventory and routing. Rehearse on the already recovered clone if it matches the current backup and release. | Create a dedicated app stack from the reviewed schema only. Pin supported images and provision independent origin, keys, TLS, SMTP, volumes and backup rotation. |
| Record IDs and ownership for the existing organization, coach/client assignments, Auth profiles and memberships. Validate all clients resolve to the same intended organization, the one confirmed Head Coach remains its owner and existing QA records retain access and identity. Compare row counts and stable content hashes for workouts/results, assessments, templates, and Storage objects. | Apply the empty-target guard, the shared schema order and the approved Storage/Edge cross-schema configuration, then register through the separately protected control plane and apply the matching revision to the tenant stack. Bind `tenant.json` to the returned tenant ID and verify the public config, verified owner invitation and private tenant health on its own origin. |
| Run the reviewed [transactional adoption migration](../platform/sql/adopt-existing-tenant.sql) with the existing organization and verified Head Coach UUIDs. It preserves the organization, accounts and assignments, locks roster writes, seeds counters using the quota predicates and commits the entitlement and quota triggers together. | Reuse the empty initializer, idempotent registry apply and acknowledgement. A provisioning failure leaves that new tenant private. Retry only the exact pending revision after checking its DB identity and status. |

The populated-state rehearsal on the private Contabo recovery clone remains a release dependency. The shipped `pf_tenant_apply` initializer refuses populated stores. Do not run it against Pure Function, substitute a new organization UUID, change the head-coach setting, or use a legacy data import.

### Adoption inputs and retry

Use a dedicated administrative `psql -X -v ON_ERROR_STOP=1` session on the approved target after the Phase 1 organization schema is verified. Pass the pinned pending control-plane values as `-v tenant_id=… -v revision=… -v name=… -v accent=… -v owner_email=… -v subscription=… -v term_end=… -v max_clients=… -v max_coaches=…` and the target's verified `-v organization_id=… -v owner_id=…`. Run `-f platform/sql/adopt-existing-tenant.sql`. The tenant and organization IDs are distinct roles. The name must match the existing organization, and the owner must match its sole active, email-confirmed Head Coach. Existing quotas count all client rows and all profiles with the role `coach`. The plan must cover both.

A lock timeout or validation error rolls back the binding and any newly installed tenant-plane DDL. Retry with the same pinned values after resolving the blocker. An exact retry returns current counters without resetting them. A conflicting binding or revision stops. Recheck the pinned desired revision before sending the returned receipt to `pf_platform_record_applied` through the trusted operator flow. An older receipt must never overwrite a newer revision. The migration has no browser RPC and performs no cross-database calls.

## Populated Contabo rehearsal entry point

On the dedicated recovered host, run from the exact reviewed checkout with the locked Node dependencies, Chromium and local PostgreSQL tools already installed:

```sh
node scripts/migration/rehearse-contabo-upgrade.mjs "$RELEASE_SHA" "$PRIVATE_MANIFEST" "$MANIFEST_SHA256"
```

Use a Linux network namespace or offline VM with only loopback addresses, the recovered DB and Gateway inside that boundary, no forwarding or tunnels, and disposable local volumes. Pause scheduled jobs and isolate Auth, SMTP and the monitor from outbound traffic. The local PostgreSQL socket must use passwordless access for the dedicated database administrator. During restore, set the clone's database setting `pf.rehearsal_id` to a fresh UUID. The verifier matches that marker and the PostgreSQL system identifier before it connects to the Gateway or runs SQL changes. The release checkout must have the reviewed Phase 1 schema and private Realtime already present on the clone. If those prerequisites differ, record the drift and rehearse the separately reviewed SQL sequence before proceeding.

The private JSON manifest contains these fields. Keep the manifest and artifacts on the isolated host. Pin the manifest SHA separately.

| Fields | Source |
| --- | --- |
| `releaseSha`, `source` | Exact Git SHA and literal `contabo-recovery`. |
| `cloneId`, `systemId`, `socket`, `dbName`, `dbRole`, `dbPort`, `gateway` | Clone marker UUID, `pg_control_system().system_identifier`, absolute canonical Unix socket directory, local DB identity and literal `http://127.0.0.1:PORT` Gateway origin. |
| `backupSha`, `recoveryReceipt`, `recoveryReceiptSha`, `schemaReceipt`, `schemaReceiptSha` | Verified encrypted off-host archive digest and local receipt files with their SHA-256 digests. The recovery receipt must contain the backup digest. |
| `prior`, `candidate`, `config`, `storage` | Canonical absolute roots for the two privately built frontends, the recovered configuration bundle, and the recovered filesystem-backed Storage data. Both frontend artifacts must use the recovered Gateway only. Candidate must include its reviewed local `tenant.json`. Include Auth, signing, Storage, Edge, proxy, TLS and scheduler configuration in the configuration bundle. |
| `priorSha`, `candidateSha`, `configSha` | Tree digests using the same script with `--digest-tree ABSOLUTE_PATH`. The digest covers filenames, modes and bytes. |
| `observerTokenFile`, `adoption` | Existing clone Head Coach’s short-lived access token in a private local file. Use the exact pending adoption variables listed above as JSON keys, with `revision` supplied as a number. |

The runner compares database rows across Auth, application, private and Storage schemas, and fingerprints Storage bytes and configuration. It executes the exact migration in rollback-only mode, checks that the tenant DDL and binding rolled back, then applies and retries the migration on the disposable clone. The UI check opens the prior build before and after adoption, and the candidate under the adopted tenant. It checks the rendered sign-in screen and candidate brand. A private Realtime nonce is delivered to the existing authorized coach using a read-only Auth lookup. No sign-in, refresh or account changes are performed. The full workout and authorization scenarios remain covered by integrated CI. The runner leaves the disposable clone adopted after a commit, even when a subsequent check fails. A database restore after new writes is a separate disaster-recovery action.

## Deployment, backup and rollback sequence

1. Pin the reviewed head, frontend asset hashes, effective `tenant.json` digest, functions, SQL and schema compatibility receipt. Verify the matched encrypted off-host archive and independent key custody. Include DB and globals, Auth/JWT configuration, Storage metadata and bytes, Edge and reverse proxy config, TLS material, job definitions and timers. Reuse the verified component restore when the receipt matches. Close the outstanding fresh-host restart, scheduler execution and credential-custody checks in the isolated recovery environment. Record sanitized timings, RPO/RTO and archive digests.
2. Rehearse the populated upgrade and compare the preservation inventory before and after. Confirm prior frontend behavior against the new schema before approving a frontend-only rollback. In particular, the prior client may use Postgres Changes, while this release uses private signals. Do not restore broad table streaming as a shortcut. If the old build cannot safely use the updated data plane, keep a tested compatible rescue build or hold the rollout.
3. Under separate rollout approval, freeze writes for the coordinated window and take a verified recovery point. Apply only the reviewed adoption sequence to the intended tenant, reload PostgREST, validate ACLs and revisions, then switch the pinned frontend/config/functions pair. Validate consented email, private Realtime, read/write paths and account boundaries before reopening. Coordinate admin/control-plane enablement separately, with approved private operator identities and audited revisions.
4. On failure keep or return to the tested compatible frontend/config/functions pair and preserve the existing database. Before reopening writes, any database rollback must use the reviewed dependency order and prove preservation. After new writes, prefer a compatible forward fix and preserve new data. A full archive recovery goes first to a fresh isolated host with measured data-loss window and explicit incident approval. Never overwrite the only live copy.

## Release holds and single owner handoff

The prior successful Phase 1 component recovery is reusable evidence only for its exact pinned backup and deployed release; it does not certify the commercial upgrade. If that rehearsal destroyed its disposable resources, a fresh isolated clone is required for the populated adoption. Never rerun the retired launch package to promote this candidate. The full private operational plan must be assembled on the authorized isolated host, not in GitHub Actions, and no private receipts or keys should be committed. A PASS is evidence for an owner release decision, not permission to deploy.

Run final operational acceptance from the reviewed checkout on the recovered, loopback-only Linux host. Reuse the verified encrypted archive, schema and recovery receipts, and prior frontend artifact. Keep the clone fresh for the final adoption transaction.

```sh
node platform/bin/operational-acceptance.mjs "$RELEASE_SHA" "$PRIVATE_ACCEPTANCE_PLAN" "$PLAN_SHA256"
```

Use absolute, canonical paths. References below use `{ "path": "…", "sha256": "…" }`. The plan, child manifests, review and inbox receipts, and monitor token file must be readable only by the private operator. Pin digests independently.

| Plan field | Private input |
| --- | --- |
| `releaseSha`, `upgrade`, `encryptedBackup` | Exact checkout SHA, reference to the populated-rehearsal manifest, and either the single encrypted archive path or `{ "format": "contabo-age-bundle", "manifest": "/absolute/path/SHA256SUMS" }`. For the existing three-component Contabo bundle, `upgrade.backupSha` and the reviewed recovery receipt must bind the SHA-256 of the original `SHA256SUMS` bytes. The verifier streams and compares all three encrypted components (`database.dump.age`, `globals.sql.age`, `storage.tar.age`) without decryption or repackaging. A different receipt format or additional backup components require a separately reviewed mapping. |
| `capacityBudgets` | Array of references for the [host capacity budgets](../platform/README.md#isolated-contabo-handoff), one per separate data/backup filesystem. |
| `review` | Reference to the operator's reviewed record. Copy `releaseSha`, `priorSha`, `candidateSha`, `configSha`, and `backupSha` from the verified inputs. Record `freshVolumeRestore`, `independentKeyRecovery`, `scheduledBackup`, `twoTenantPeakCapacity`, `monitorAlertDelivery`, `deploymentDependencies`, and `rollbackDependencies` as true only after their corresponding evidence is verified. Include the effective `backupCalendar` with an explicit timezone. |
| `secondTenant` | Private configuration of the separately prepared, empty second tenant and control plane: `origin`, `controlOrigin` (distinct literal loopback HTTP origins, also distinct from the recovered gateway), `tenantId`, numeric `revision`, `name`, `accent`, `plan`, `subscription` (`trial` or `active`), numeric `maxClients`, `maxCoaches`, `publicKey`, `controlPublicKey`, and `operatorTokenFile` (private local file with the short-lived authenticated control-plane operator JWT). Public keys must be publishable or legacy anon keys. Never use worker or service-role credentials. The revision must already be acknowledged in the registry; no actual customer enrollment is performed. |
| `monitor` | Local `origin` at `http://127.0.0.1:PORT` and private `tokenFile` for the admin token. |
| `email` | `receipt` reference, expected HTTPS `appOrigin`, `brand`, exact `sender` and consented `recipient`, and `maxAgeHours` (1–168). The receipt has `releaseSha`, `transport: "verified-provider"` and two `messages` of kind `invite` and `recovery`. Each records `delivered`, `sender`, `recipient`, `subject`, ISO `receivedAt`, and the captured `link`. Keep tokens private. |

The runner checks each pinned receipt, the encrypted archive or existing three-component bundle digest, scheduler syntax, measured host capacity, monitor health and admin access, and the captured branded link destinations. Before adopting the recovered clone, it also checks the three live loopback gateways for distinct public Auth signing identities and public keys, the second tenant's brand, denial of anonymous control-plane access, and the exact acknowledged second-tenant revision, plan, limits and zero usage via the operator-only registry. The operator credential is sent only to the control-plane gateway. This is a read-only verification of the separately prepared stacks, not a provisioning command or a substitute for full second-tenant service acceptance. It does not re-run a verified archive restore or send or open inbox links. The operator review covers effective deployment dependencies and the prior artifact, database compatibility, recovery point and approved rollback order. It also covers actions outside the runner such as independent key recovery, scheduler execution and alert delivery. A missing or mismatched gate stops the package before the final upgrade. The existing rehearsal runs last and verifies both frontend builds, private Realtime and rollback on the populated clone. A post-commit HOLD leaves the disposable clone for review. The package never deploys or grants release approval.

- **Security:** Verify effective deployment-role grants, protected environments and PR #92 credential boundaries before making the operator surface available. Keep the service role out of browser config. No tenant or coach account changes as part of this PR.
- **Monitoring:** The receiver is available in source. Verify private/admin access, redaction, health alerts, scheduled-job alerting and disk/backup growth on the target before enabling it. Use two-tenant capacity measurements on the intended host before authorizing separate stacks.
- **Commercial:** The [second-tenant provisioner and Contabo handoff](../platform/README.md#second-tenant-and-recovery) cover a pinned revision, signing identity, public tenant configuration, retry boundaries and host capacity. Platform acceptance exercises its acknowledgement recovery with disposable PostgreSQL. Rehearse existing-tenant adoption and the second prepared stack privately before operator enablement. Manual plan revisions remain sufficient for the first launch.
- **Single handoff:** Give the authorized private operator the isolated host and pinned acceptance plan, with the existing recovery receipts, reviewed dependencies and consented inbox evidence linked inside it. Keep keys, private archives and credentials on the owner-controlled path. Release approval is a separate decision after review of the sanitized result.
