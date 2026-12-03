# Independent business deployments — architecture baseline

Status: Phase 1 preflight, Phase 2A offline brand preview, and Phase 2B origin-bound static staging builds. Pure Function's existing production and QA remain unchanged. This branch is not a release or a customer-ready white-label build.

## Ownership and trust boundary

- Core software is reusable only subject to confirmed IP/licensing rights. Keep core source and release process separate from each customer-specific installation.
- Each business controls its domain, provider accounts, invoices, customer data, email identity, and Head Coach. Its existing server is not transferred to the developer.
- Technical operations access must be explicitly approved by the business, scoped to duties, individually authenticated, revocable and auditable. No hidden privileged account or shared service credentials. Technical identity stays out of client-facing branding, not owner-facing security records.
- Use a separate app origin and backend project/instance per business, plus independent Auth, Storage, mail credentials and encrypted backup destination/key. Never reuse production or QA as a new business backend.
- Central operations should initially expose non-sensitive health/version/backup status only. Access to client records or emergency administrative actions requires separate authorization and logs. Do not aggregate client records across businesses.

## First implemented guardrail

`node scripts/tenants/validate-config.mjs config/tenant.example.json registry.json`

The example is illustrative; use a JSON array of already approved tenant metadata for registry.json (initially [] for an empty registry). Keep real registry private. This preflight rejects known Pure Function origins, duplicate registered origins and identifiers, non-HTTPS or path-based app origins, reused known email identities, and unexpected fields. Approval references must be checked independently; the string itself is not proof. URL separation alone does not prove database isolation. No remote actions are performed.

## Phase 2A — offline brand preview

From a clean development checkout, with no VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY configured:

```sh
PF_BRAND_PREVIEW_CONFIG=config/tenant.example.json npm run build
npm run preview
```

The existing logo component becomes a local text-brand preview; page title, social title and description are replaced. The HTML no longer references the legacy install icons/manifest and the preview does not register a service worker. This is **not a complete white-label build**: existing UI/report strings, bundled legacy assets, PWA assets, color tokens, backend routing and email remain pending. Never serve a preview from a real app origin or reuse a previously installed service worker. Do not load any customer data. The normal build remains unchanged when the preview environment variable is absent. A production-capable brand/logo/manifest generator and dedicated backend binding are subsequent gates.

## Phase 2B — independent static staging build

Build from a clean checkout with no legacy VITE_SUPABASE settings and no preview configuration. Set the following environment variables in the local or private CI environment (do not commit real tenant configuration/registry):

- PF_TENANT_STAGING_CONFIG: path to an independently approved tenant metadata JSON.
- PF_TENANT_STAGING_REGISTRY: path to private existing-tenant registry JSON (array).
- PF_TENANT_PUBLIC_KEY: that staging backend's publishable key (not secret or service-role key).

Run `npm run build -- --base=/ --outDir dist-staging`. Output is a static frontend candidate for a dedicated HTTPS origin on any compatible static web host. The wrong-origin guard runs before Supabase client initialization. The candidate has no PWA install, explicit staging notice, and permanent deletion/test-client feature flags disabled. This is not a production installer: host/TLS provisioning, backend creation and configuration, email routing, real authorization checks, full branding and PWA assets are not completed. Key format validation is not proof the key belongs to the configured project. Never connect the candidate to real customer data. No deployment or infrastructure changes are performed.

## Phase 3A — runtime isolation regression (synthetic backends)

The dedicated `White-label browser isolation` workflow builds two separate static candidates, runs Chromium against distinct application origins in one browser context, and routes requests exclusively to two separate in-memory synthetic Supabase fixtures. It checks correct sign-in, rejection of foreign credentials, independent roster writes and reload, correct publishable key routing, and the wrong-origin guard before any backend request. All unrecognized network destinations are blocked. No live credentials or records are used. This is a genuine browser/runtime test, not a real hosted database or production security acceptance.

**Clean backend bootstrap blocker:** the historical `supabase/migrations/20261025060500_pf2_core_schema.sql` includes the old owner-email seed and broad early coach policies; the current security model is also represented in separately maintained proposals and later live schema. Do not execute the historical migrations as a new customer installer or use a production backup containing rows to seed a different business. A reviewed, owner-neutral, current schema-only baseline with exact Auth hooks, Storage policies, grants, RPCs and dependency ordering is still required, followed by two genuinely independent Supabase deployments with distinct signing keys and cross-instance access tests.

## Phase 3B — clean backend package rehearsal

The new `White-label clean backend rehearsal` workflow uses the existing authorized repository database connection strictly for a schema-only read-only export; it also exports application Auth trigger definitions, Storage object policies and the four known bucket configuration records (no Auth records, client records, object metadata or file bytes). The temporary archive is checked for data entries and known legacy identifiers and restored only to an empty loopback Supabase Docker instance, retaining ACLs rather than adding broad grants. It checks empty tables, RLS, private buckets, and seeds only a synthetic head coach and client after successful restore. CI files are temporary and not uploaded to public artifacts. A failed gate blocks release. This is a rehearsal, not an approved distributable installer: the schema still requires independent review and a private versioned neutral baseline; provider Auth configuration, Edge Functions, email, Realtime publication parity, backup and separate signing-key/cross-instance tests remain mandatory. No hosted database changes or data transfer.

## Release gates (not implemented yet)

1. Inventory hardcoded brand assets, text, links, mail, install icons, PDF/report names and origin-specific service worker/cache assumptions. Current deployment workflow has a fixed Production URL and publishable key; do not repurpose it for another customer.
2. Introduce a central brand configuration, build-generated HTML/manifest/icons, safe per-instance application URLs and branded transactional email adapter. Replace all customer-facing hardcoding and test with a synthetic second brand.
3. Establish clean schema bootstrap including recovered migrations, server functions, Auth policies, RLS, Storage, scheduled jobs and mail; verify on disposable infrastructure without importing any customer data. A plain PostgreSQL instance is not a complete Supabase replacement.
4. Create portable static frontend and deployment packages, including managed Supabase and explicitly tested self-hosted Supabase paths. Require owner-provided infrastructure config and separate credentials; no automatic provisioning or DNS change without approval.
5. Verify two independently deployed synthetic businesses; no cross-tenant login, cache, RPC, Storage, invitation, reset or backup/restore access. Rehearse update/rollback and recovery.
6. Only after customer acceptance and written agreement, onboard Pure Function or another business. Keep launch-critical bug fixes separate from this architecture branch.

No database or deployment changes are authorized by this document.

## Phase 4A — tenant transactional email configuration

Tenant mail now supports an explicitly selected `PF_DEPLOYMENT_MODE=tenant`, mandatory server-side brand, canonical HTTPS app URL, expected runtime backend URL, independent Resend sender domain and two explicit sender addresses (bare mailbox values). `PF_TENANT_MAIL_ENABLED=true` is required to send; absent/false returns a safe failure without contacting the provider. The tenant mail configuration rejects known legacy endpoints and sender domains, wrong runtime backend, and partially configured tenant variables. Existing known legacy and local test mode is preserved; unknown remote backends require explicit tenant configuration. Signup, client/coach invitations, password reset and reminders receive the configured brand. An actual business must verify its sender domain and use its own provider key, which are not included in this repository. Independent delivery, Auth redirect allowlist, install enforcement, approved private baseline, two distinct real database environments, encrypted backup isolation and administration remain release gates. Do not deploy these functions yet.

## Phase 5A — portable static staging package

Use a clean checkout with private tenant metadata and publishable key as described in Phase 2B. Keep all local .env files out of the checkout. Run `node scripts/tenants/package-site.mjs build /path/to/new-package` to produce a relocatable directory containing only `site/` and a SHA-256 file inventory in `manifest.json`. Legacy PWA files and the existing backup-tool pages are excluded. Verify after transfer with `node scripts/tenants/package-site.mjs verify /path/to/new-package`. A checksum manifest detects accidental tampering; it does not authenticate a release and must be obtained from a trusted source. Generate a reviewed nginx server block with `node scripts/tenants/package-site.mjs nginx /path/to/new-package 18443`. This binds only to loopback and the configured app Host; independently configure a TLS reverse proxy, preserving the original Host. Do not copy the repository or secrets to the web root. The dedicated workflow tests two actual packages on separate loopback ports of a real nginx process, with no business DNS, provider keys or remote hosts. This remains a synthetic-data static frontend package, not an end-to-end production installer; verified neutral backend baseline, provider-specific setup, TLS, backups and signed release/rollback remain separate gates.

## Phase 6A — tenant-bound encrypted backup and recovery envelope

The existing Pure Function backup jobs are unchanged. The new offline `scripts/tenants/tenant-backup.mjs` seals a trusted, already-exported tenant payload directory into a private destination. It uses existing AES-256-GCM/scrypt PFBK1 encryption, a distinct 256-bit random master key per business, and domain-separated HMAC-derived passphrases binding the tenant ID, app origin, backend origin, backup ID and each encrypted object. File names, hashes, sizes and tenant metadata are encrypted. The header exposes only format and random backup ID. All files are decrypted and verified before publication; restoration refuses other tenant contexts, wrong keys, changed objects, unsafe paths and existing destinations. It does not accept a generic tar archive or write to any live database. Use a private approved metadata file, inject `PF_TENANT_BACKUP_KEY` securely from that business's secret store, and run `node scripts/tenants/tenant-backup.mjs seal tenant.json export-dir new-backup-dir`; recover offline with `node scripts/tenants/tenant-backup.mjs recover tenant.json backup-dir new-recovery-dir`. Keep the backup key separately recoverable in the owner's vault; do not share it between businesses or store it with the backup. Transfer the complete encrypted directory to an owner-controlled off-site destination (header is the last local commit marker). This is not a trusted source-verification or live backup scheduler: the caller must verify the export's provenance and keep source files quiescent, and the final provider upload, read-back, retention, restore permissions and recovery-point consistency still require validation. The new workflow rehearses actual PostgreSQL dumps from two isolated synthetic containers and restores them in separate fresh containers, with binary media round-trips and cross-tenant/wrong-key refusal. It does not yet test full Supabase Auth/Storage recovery for each tenant. No provider credentials or existing customer data are used.

## Phase 7A — isolated Technical Admin console

A separate loopback-only read-only HTTP console (`scripts/tenants/ops-server.mjs`) is not part of the customer application bundle. The private registry contains only tenant IDs, display labels, approved commit SHAs, owner-approved access expiry timestamps, distinct Ed25519 reporter public keys and individually scoped operator IDs, SHA-256 hashes of independent random 32-byte hex access tokens, and operator expiry timestamps. Each operator can see only the intersection of its explicit tenant scope and current owner-approved access. The registry is read on every request for prompt revocation. No actual owner authorization is implied by creating a registry entry. All views and authentication denials are appended to a local private audit file; if reading the registry or writing the audit fails, the server refuses access. Never expose this HTTP endpoint publicly or reuse tokens. Run locally or use an authorized SSH tunnel; authenticate with the operator ID and its random token as Basic credentials. The host is pinned to 127.0.0.1 and responses prohibit caching/framing/external resources. Keep registry, reports and audit in private owner-controlled directories with mode 0700, files mode 0600; never commit them. 

Per-business signed reports use an exact allowlist of tenant ID, observation time, deployed SHA, four service statuses (app/database/storage/mail), last backup and restore timestamps. The reporter private key stays on the owning host. `ops-sign-report.mjs report.json private-key.pem new-envelope.json` signs an explicit attestation; transfer only the signed envelope into the private reports directory as tenantId.json using an atomic replacement. The console verifies signature and tenant identity, treats reports over 15 minutes old as stale, missing/invalid evidence as unknown/unverified, and flags revision mismatch or backup older than 26 hours. It does not collect actual health, run commands, access customer records, store provider credentials, perform updates, automate backup, or prove that signed health claims are true. A production control plane needs independent authenticated report collectors, protected transport, replay protection, durable tamper-evident audit, stronger identity/MFA, real owner approvals, and explicit approved update/rollback operations; no live access or deployment is configured here.
