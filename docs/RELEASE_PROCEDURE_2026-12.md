# Release procedure and branch protection — 2026-12

Scope: how a release candidate is produced, published and protected. Nothing here deploys anything; every publish stays manual and SHA-gated.

## 1. One build, one configuration per origin

The application build carries **no organisation identity**. The Supabase URL, publishable key, tenant id and brand are read at boot from `tenant.json`, served beside `index.html` on that origin:

```json
{
  "mode": "cloud",
  "supabaseUrl": "https://<ref>.supabase.co",
  "supabaseKey": "<publishable key>",
  "tenantId": "<organization uuid>",
  "useBaselineMark": false,
  "name": "Example Training Club",
  "accent": "#229966"
}
```

- `mode: "local"` runs the shipped demo and must never be served by a commercial origin. The committed `public/tenant.json` is that placeholder; provisioning replaces it in the built output.
- `tenantId` is optional only for the legacy pilot, which has no organisation record. Every provisioned organisation sets it, and the brand returned by `pf_tenant_brand` must match it or the app shows "This workspace is unavailable."
- `tenant.json` is validated strictly: unknown fields, a non-https URL (loopback exempt), credentials or a path in the URL, a malformed tenant id, a malformed accent, or any privileged key (`sb_secret_…` or a JWT whose `role` is `service_role`) all fail closed.
- A network failure may reuse the last verified document so an installed app still starts offline. Any HTTP error, unparsable body or invalid field shows the unavailable screen; there is no fallback to demo mode.
- When the tenant changes on an origin, the previous tenant's brand cache, Auth storage keys and service-worker caches are removed before the new workspace mounts. The Auth storage key is `pf.auth.<tenantId>`, so a session cannot cross organisations.

Provisioning an origin:

1. Build once: `npm run build` (local demo) or `npx vite build` for a cloud artifact.
2. Write `tenant.json` into the build output root.
3. Publish that directory on the organisation's own origin. A distinct origin per organisation keeps the service worker and browser storage isolated.

## 2. Required checks and branch protection

Configure in GitHub → Settings → Branches for `main` and for `release/2026-12`:

| Required | Why |
| --- | --- |
| `validate` | strict TypeScript, unit tests, release gates, responsive and browser suites, runtime tenant acceptance, the anti-embedding guard |
| `platform-acceptance` | control plane and tenant plane on disposable PostgreSQL |
| `release-gate` | fails when platform acceptance is skipped or fails |
| `isolated-phase1` | Phase 1 SQL on disposable PostgreSQL, with rollback and re-application |

Rules to enable: require a pull request before merging, require these status checks, require branches to be up to date, block force pushes, block deletions.

Do **not** require `isolated-phase1-supabase`. It reads the Production schema secret and is manual-only by design (section 3). Requiring it would either block every merge or push someone to re-open the secret to branch code.

`release-gate` exists because GitHub counts a **skipped** job as a passing check. A required check that can be skipped is not a control. Any job that may be skipped must have a companion job that fails when it was skipped.

## 3. Production schema read (the trusted path)

- `.github/workflows/pf-schema-export-trusted.yml` is the only approved read of the Production schema. It lives on `main`, runs only by `workflow_dispatch`, refuses any other ref, and runs behind the protected environment `production-schema-readonly`.
- That environment holds `SUPABASE_DB_URL` and requires the owner's review. The job exports `public` and `private` **DDL only**, asserts the pg_restore list contains no table data, records the SHA-256 in `pf-schema-receipt.json`, publishes the artifact for one day, and deletes its temporary files.
- A consumer job downloads the artifact by run id. It never receives the secret.
- `pf-phase1-supabase.yml`, `pf-actual-schema-docker.yml` and `pf-coach-removed-reinvite.yml` are `workflow_dispatch`-only for this reason. They were pull-request triggered, which let the branch's own workflow file reach that secret.

**Owner actions to finish this path:** create the `production-schema-readonly` environment with you as a required reviewer and its deployment branches limited to `main`; move `SUPABASE_DB_URL` into it; merge the trusted workflow to `main`. Until then the Production-derived check stays skipped and is not counted as a pass.

## 4. Publishing

`deploy.yml` stays manual and SHA-gated on `main`: it refuses any branch other than `main` and any `reviewed_sha` that is not the full SHA of the selected commit. It builds the artifact, writes this origin's `tenant.json`, then deploys and runs the production smoke job. An unpublished push is not visible on the production URL.

## 5. Rollback

- Application: redeploy the previous reviewed SHA. `tenant.json` is data, so a configuration fault is fixed by replacing one file, not by rebuilding.
- Tenant: the organisation's stack and volumes are removed from its manifest; nothing shared is touched.
- The release candidate branch and every checkpoint commit stay recoverable; nothing is rewritten or force-pushed.
