# Independent business deployments — architecture baseline

Status: Phase 1 preflight only. Pure Function's existing production and QA remain unchanged. This branch is not a release or a customer-ready white-label build.

## Ownership and trust boundary

- Core software is reusable only subject to confirmed IP/licensing rights. Keep core source and release process separate from each customer-specific installation.
- Each business controls its domain, provider accounts, invoices, customer data, email identity, and Head Coach. Its existing server is not transferred to the developer.
- Technical operations access must be explicitly approved by the business, scoped to duties, individually authenticated, revocable and auditable. No hidden privileged account or shared service credentials. Technical identity stays out of client-facing branding, not owner-facing security records.
- Use a separate app origin and backend project/instance per business, plus independent Auth, Storage, mail credentials and encrypted backup destination/key. Never reuse production or QA as a new business backend.
- Central operations should initially expose non-sensitive health/version/backup status only. Access to client records or emergency administrative actions requires separate authorization and logs. Do not aggregate client records across businesses.

## First implemented guardrail

`node scripts/tenants/validate-config.mjs config/tenant.example.json registry.json`

The example is illustrative; use a JSON array of already approved tenant metadata for registry.json (initially [] for an empty registry). Keep real registry private. This preflight rejects known Pure Function origins, duplicate registered origins and identifiers, non-HTTPS or path-based app origins, reused known email identities, and unexpected fields. Approval references must be checked independently; the string itself is not proof. URL separation alone does not prove database isolation. No remote actions are performed.

## Release gates (not implemented yet)

1. Inventory hardcoded brand assets, text, links, mail, install icons, PDF/report names and origin-specific service worker/cache assumptions. Current deployment workflow has a fixed Production URL and publishable key; do not repurpose it for another customer.
2. Introduce a central brand configuration, build-generated HTML/manifest/icons, safe per-instance application URLs and branded transactional email adapter. Replace all customer-facing hardcoding and test with a synthetic second brand.
3. Establish clean schema bootstrap including recovered migrations, server functions, Auth policies, RLS, Storage, scheduled jobs and mail; verify on disposable infrastructure without importing any customer data. A plain PostgreSQL instance is not a complete Supabase replacement.
4. Create portable static frontend and deployment packages, including managed Supabase and explicitly tested self-hosted Supabase paths. Require owner-provided infrastructure config and separate credentials; no automatic provisioning or DNS change without approval.
5. Verify two independently deployed synthetic businesses; no cross-tenant login, cache, RPC, Storage, invitation, reset or backup/restore access. Rehearse update/rollback and recovery.
6. Only after customer acceptance and written agreement, onboard Pure Function or another business. Keep launch-critical bug fixes separate from this architecture branch.

No database or deployment changes are authorized by this document.
