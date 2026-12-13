# Pure Function production stabilization

## Checkpoint and consolidation

The production checkpoint is `60aa9dd373ac07b32d214f6f7477c5917a94b477`. The public entry script carries its release marker. The audit snapshot of `main` was `bb94d7e9e12c5a2cb88ca58b99af384f79ff5f81`. It is an ancestor of production, with 49 commits on the production side and zero on the main side. This draft targets main from the deployed tree. Review app and database history before considering a merge. A Git merge conveys source history only. Production schema and deploy authorization are separate.

23 open PR heads and 129 remote branches were checked. Seven branches were ancestors of production and 122 had commits outside its ancestry. These counts classify Git history, not patch equivalence or merge readiness.

| PRs | Disposition |
| --- | --- |
| #95, #98, #100, #101, #102 | Heads are contained in the deployed checkpoint. Preserve the PRs as evidence and do not replay their changes. |
| #99 | Five commits outside deployed history. Earlier consolidation ported five persistence commits. Review by patch and behavior before any selective reuse. |
| #96, #97, #89, #91 | Separate commercial and trainer stacks. Retain their schema and tenant decisions for dedicated review. |
| #93, #94, #84, #85, #90 | Separate appearance, exercise, platform or CRM work. Keep it out of stabilization. |
| #92, #52, #50, #49, #48, #47, #29, #5 | Separate security, QA or backup history. Preserve the branches and verify each proposed contract independently. |

## Public production observations

HTTPS certificate verification succeeded. The root, app manifest, service worker and referenced entry script returned HTTP 200. Unauthenticated requests to Auth health and PostgREST returned HTTP 401, which proves the public route reached an authentication boundary. Auth settings and a PostgREST zero-row query also returned HTTP 200 with the published anonymous key. The live service-worker SHA-256 matched the checkpoint file byte for byte. These checks do not establish privileged API or database health. The live entry SHA-256 was `b3eaa90a812c51fe6f4a4128c8255fc2aedf85935be0d4cba32f3b211cf6675a`.

The previous motion review measured the closed trainer calendar at 1,072 descendant elements before and 1 after, with 11 mock API requests in both runs. Those measurements used synthetic data. Two duplicate public image pairs accounted for 3,951,440 bytes in that build. Preserve their addresses until stored media URLs are inventoried. This cycle does not change application code, motion, assets, Supabase policy or schema.

Nginx worker state, effective cache or proxy configuration, private Supabase health, resource load, slow queries, monitoring delivery, current backup recovery and application logs require authorized server-side observation. An HTTP status or disposable rehearsal cannot attest to those properties.

## Reusable operator

`scripts/release/release-chain.py` uses the existing journaled frontend lifecycle and a stable frontend pointer. The owner provisions an Ed25519 public key in the trusted store as `signing.pub`. Keep the private signing key outside the host and GitHub. Each signed manifest contains the full source commit, the SHA-256 of its signed predecessor's canonical manifest, and exact byte sizes and SHA-256 hashes for frontend files. Production ancestry is established by a one-time owner-approved bootstrap using the already active frontend and verified receipt. Bootstrap, activation and requested rollback each require a separate Ed25519 owner signature. The signing input has exactly two LF-terminated lines. The first line is `pure-function-release-approval-v1`. The second is the exact `--approve` value. Pass the detached signature with `--approval-signature`. The bootstrap approval value is `BOOTSTRAP <release-manifest-sha>`.

Build with the approved environment and run `pack --source <dist> --packet <new-dir> --commit <full-sha> --parent <active-manifest-sha> --key <offline-private-key>`. Use `--store <root> missing <packet>` on the host once its manifest and signature are present. This emits only missing object paths. For an SSH transfer, preserve partial uploads in the intake and use rsync's existing `--partial-dir=.partial --files-from=<missing-list>` with the approved host key. Every imported completed object is independently rehashed. Objects survive a failed preparation and their bytes need not be resent. A release webroot is independently checked and uses one predecessor generation of hashed assets for in-flight browser sessions. Immutable version and rollback trees are retained. The stable Nginx configuration needs an assets-only fallback rooted at the store’s `retained/` directory. That append-only fallback receives signed assets only during approved bootstrap or activation and keeps newer lazy chunks available after rollback. Never route HTML, service workers, API paths or backups through the fallback.

Run `prepare <packet>` to restore and verify through the host policy and produce a seal digest. The terminal authorization string is `ACTIVATE <release-manifest-sha> <seal-sha>`. A fresh backup invalidates an older seal. A new preparation can reseal after rehearsal and retains the earlier seal. Return to the predecessor using `rollback <release-manifest-sha> --approve 'ROLLBACK <release-manifest-sha> <seal-sha>'`. The automatic rollback path first verifies the known predecessor. After an interrupted process, only a pending journal can enter `recover <release-manifest-sha>`. Wire that command to the isolated service supervisor before operating unattended. The operator refuses concurrent writers, pending predecessor transitions and duplicate activations.

### Production boundary

The checked-in workflow uses a synthetic policy and an isolated TLS Nginx. To enable this operator on Contabo, the owner must approve the trusted store, stable Nginx root mapping and the following protected executable as `policy` under that store. The existing production Nginx root and legacy operator are untouched. The policy runs from the store with a fixed PATH, takes `phase release parent`, and returns exactly one SHA-256 receipt. Nonzero exit blocks progress.

- `bootstrap` verifies the live commit, existing activation journal and seal, and effective frontend bytes.
- `backup` verifies the latest encrypted backup and returns a digest bound to that archive.
- `rehearse` runs the approved disposable DB and Storage restore, tests the isolated candidate and rollback webroots, and returns the evidence digest.
- `health` compares live HTTPS HTML, entry JS, service worker and manifest against the selected root, checks authenticated API readiness through an authorized read-only probe, and verifies the database contract. It should fail on wrong or stale bytes.

The prior Contabo implementation remains the rollback reference. It contains verified backup restore and Nginx checks that should be adapted using a separately reviewed host policy. The policy, protected signing-key enrollment, stable Nginx root and supervised crash recovery have not been installed or validated on production.

For server-side retrieval, GitHub Actions artifacts support an Actions-read credential and issue a short-lived download redirect. Provision a least-privilege credential on the host only after approval, sanitize redirects and logs, and verify the independently signed manifest before using any object. A full GitHub ZIP can be used as a fallback, while a separately approved object endpoint or SSH delta intake offers digest-level transfer reuse. See [GitHub artifact downloads](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact).

## Rehearsal scope

The new suite exercises three successive successful activations, a partial transfer, an automatic rollback after a health failure, a killed-process state requiring recovery, requested rollback, concurrent writer refusal, activation replay refusal, signature tampering and backup resealing. The delta fixture sends 17 of 10,031 object bytes. A separate production-mode build comparison with synthetic configuration reused 25 of 30 distinct content objects and saved 16,640,669 of 17,984,341 object bytes for a change to the embedded commit stamp. The Nginx mode serves the actual pointer over local, certificate-verified HTTPS at each health boundary. The DB/Storage backup evidence in this suite is synthetic. No production SSH credentials, settings or active databases are used.
