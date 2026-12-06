# Release procedure — 2026-12

## Security prerequisite
Review PR #92 first and follow [the credential architecture](CREDENTIAL_ARCHITECTURE_2026-12.md). Code guards do not protect repository-level secrets from arbitrary branch workflows. Create protected, main-only environments and provision the new aliases before merging the security PR or removing old aliases. Keep daily backup operational; do not require a reviewer for its scheduled environment. No rotation or deployment is authorized by this document.

## Acceptance criteria
- W2 is complete only after a trusted main-only encrypted DDL export **and** successful private archive restore and Phase 1 acceptance on the exact release candidate via `scripts/migration/verify-schema-archive.sh` (suite `phase1`). Record the source run, source commit, release commit, and sanitized PASS evidence. An encrypted archive alone, synthetic tests, skipped jobs or an unverified receipt do not qualify. Never upload plaintext or a private age key.
- W3 requires green `two-tenant-gate` for two real independent Supabase stacks, one artifact, native Auth invitation/recovery, separate GoTrue signing identities, positive same-tenant and negative cross-tenant authentication, brand/config/session/offline isolation and fail-closed mismatch. Synthetic baseline qualifies only W3, not W2.
- Release PR #91 requires green `validate`, `platform-acceptance`, `release-gate`, `isolated-phase1`, `two-tenant-gate`, and the applicable Cloudflare Pages check. Verify the actual check names and enforce them on the release candidate after owner review. Do not require W3-only checks on a security-only PR that does not contain them; do not count manual export or private W2 acceptance as automatically passed CI.
- Historical direct Production reads are retired, including `pf-phase1-supabase.yml`. Private acceptance replaces them. See the architecture document for owner steps and security review. No Production or infrastructure changes have been performed by this branch.

## Runtime provisioning
Build once (`npm run build`), then provision each organisation's `tenant.json` beside `index.html` with `mode`, `supabaseUrl`, `supabaseKey`, `tenantId`, `name`, `accent` and `useBaselineMark`. Only public/publishable browser credentials are permitted. A missing, malformed, privileged or mismatched document fails closed; offline startup may reuse the last verified document. Tenant change must clear previous tenant state. Do not deploy before acceptance.
