# Contabo coach schema compatibility

The December 9 read-only inventory pins PostgreSQL 17, three coach profiles with one matching head, the existing coach-batch and timed-results fingerprints, a six-table legacy publication, and the absence of Phase 1, private broadcast and trainer library. The encrypted server archive and Mac copy matched by checksum. The inventory did not repeat decryption or provide a restored copy of the actual live schema.

## One migration

The CI review artifact contains one executable SQL file rendered by `node scripts/migration/render-contabo-coach-release.mjs` from this checkout. It applies the Phase 1 core, private Realtime from PR #96 with the scoped topic protection, and the trainer library, in one transaction. The previous batch SQL stays excluded. The guard checks the live RPC contracts, PostgreSQL version, owner shape and publication before any change; reviewed Phase 1 guards also reject catalog drift. A mismatch or SQL error stops the whole transaction. PostgREST gets a schema reload notification at commit. This file is intentionally single-application.

## Frontend and rollback

1. Use the Contabo release process to build the candidate and the rollback app from the exact same reviewed source and existing public connection configuration. Pass `VITE_PF_LEGACY_COACH_PROGRAMS=true` only for the rollback build. Record both hashes, compare the running release and backup receipt with the captured inventory, and retain the encrypted off-server copy and separately available recovery key.
2. With separate owner approval, stop application writes during cutover and stage both builds. Switch to the rollback-compatible frontend first; it supports the legacy publication before SQL and protected private signals after SQL. Reload active browser sessions before reopening access. Hold if the baseline, safe deployment pointer, backup or browser refresh cannot be confirmed.
3. Run the reviewed SQL as the approved database operator using stop-on-error. Verify scoped reads, existing coach ownership, persisted workouts and private workout and message updates before activating the full candidate. Use the approved test accounts and avoid touching real account credentials or sending real mail.
4. Before SQL commits, the old frontend and publication remain compatible. After commit, the immutable old frontend can still read and write through the existing API but cannot receive the newly private channels. For operational rollback, repoint only the frontend to the pre-staged secure build in legacy Programs mode. Restore neither the protected publication nor a stale database. Keep existing and new records, immutable program numbers, assignments, revisions and receipts.

The two builds preserve the prior Programs template path. Legacy Programs mode hides the new library, training-context editor and client note creation; it keeps the secure synchronization layer and reads the existing notes. The disposable trainer-library uninstall is never part of operational rollback.
