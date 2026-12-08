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
