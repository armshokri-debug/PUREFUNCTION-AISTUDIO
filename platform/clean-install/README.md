# Clean commercial baseline

Use the complete Docker tree from upstream `self-hosted/v0.8.6` at
`d65dacdb74d173f73839c98c09d74ddcc88a6502`. The current verified PF app is
`d9dae99b83993c220d0f7b40c04d8596136c27c3`. PostgreSQL 17 and the named
self-hosted Auth, Storage, Realtime, Functions and gateway images come from
one upstream release. Every new project has generated credentials,
project-specific internal networking, fresh local database/Storage
paths, and a loopback-only gateway. No public host route, DNS, Nginx
configuration or running project is part of bootstrap. Supavisor remains
unpublished and is excluded from startup. The app uses managed service
APIs and internal PostgreSQL, so it has no dependency on a published
database pooler.

The official installers own internal Auth, Storage, PostgREST and Realtime
metadata. A clean project has no dependency on an old service migration
ledger, customer data, database passwords, JWTs, original Storage
objects, cron jobs, or VPS image snapshots. The runner must preserve the
existing encrypted backup separately from the fresh environment.

The app plane does need verified DDL for the application schemas
`public` and `private`, its role grants and RLS, and its reviewed
cross-schema registration trigger and Storage object policies. These are
app features. The app creates definitions for the four private buckets,
uses Phase 1 private Realtime topics, and retains exercise-media ownership
checks. Profiles are created through Auth after the installation. Bundled
application reference catalogs are shipped from source. Edge Function
source and approved sender secrets are separate; an old service key is
never accepted as setup data.

The verified app DDL is acquired separately using a bounded read-only
schema-only export. It is not checked into Git or attached to CI logs.
The archive and independently approved SHA-256 receipt point only to
`public`/`private` definitions on the exact candidate. Apply the archive,
cross-schema hooks, Phase 1, tenant limits, and bucket definitions in one
transaction on a verified fresh private project. The control-application
project uses `control-plane.sql` alone. Set up verified Auth operators
and organization owners through existing enrollment RPCs. App acceptance
includes Auth email/recovery, owner access, both project tokens, private
file integrity, realtime updates, customer result editing, and backups.

The branch CI uses Ubuntu standard hosted runners and synthetic identities.
It tests freshly installed Supabase and never reaches Contabo or the
production application. Passing this service lane does not certify the
authoritative application DDL, address branded inbox delivery, or establish
whether two full projects meet Contabo's real CPU, memory, I/O and workload
budgets. Final package publication is gated by integrated testing of the
fresh official projects with the verified application and a private
acceptance environment. No public cutover is implied.
