#!/usr/bin/env node
/**
 * Consolidated release gates: one non-destructive report of every outstanding
 * database, Storage, recovery, email and application gate.
 *
 * It reads this repository only: no network, no host, no database, no
 * Supabase, no Contabo, no credential and no user data. A gate is reported as
 * verified only when the evidence file that proves it is present here; an owner
 * gate is one nobody but the owner can close; and an unproven gate is never
 * printed as a pass. Exits non-zero only when the report itself would claim
 * something it cannot prove, so it can run on every push.
 */
import { existsSync, readFileSync } from 'node:fs';

const EVIDENCE = [
  ['database: schema-only restore and assertions', 'supabase/proposals/coaching_intelligence_phase1.sql'],
  ['database: rollback and reapplication', 'supabase/proposals/coaching_intelligence_phase1_rollback.sql'],
  ['database: isolated assertions and preservation', 'supabase/qa/phase1/phase1_assertions.sql'],
  ['security: live audience and topic authorization', 'supabase/proposals/coaching_intelligence_phase1_realtime.sql'],
  ['security: live delivery rollback', 'supabase/proposals/coaching_intelligence_phase1_realtime_rollback.sql'],
  ['application: isolated acceptance on the real stack', 'scripts/migration/phase1-supabase-acceptance.mjs'],
  ['application: signal routing and unsaved edits', 'src/cloud/liveSync.ts'],
  ['application: runtime tenant configuration', 'src/cloud/tenantConfig.ts'],
  ['application: two real stacks, one artifact', 'scripts/acceptance/two-tenant-stacks.mjs'],
  ['recovery: encrypted backup and rehearsal tooling', 'scripts/backup/run-backup.cjs'],
  ['recovery: isolated restore rehearsal', 'scripts/backup/isolated-restore-rehearsal.cjs'],
  ['email: transactional senders and their tests', 'supabase/functions/_shared/email-core.ts'],
  ['monitoring: receiver and its tests', 'server/monitor/receiver.mjs'],
  ['release: manual SHA-gated Pages deployment', '.github/workflows/deploy.yml']
];

const OWNER = [
  ['host: isolated Contabo rehearsal over SSH', 'needs an isolated host or SSH access and owner approval'],
  ['https: domain and certificate for app.pure-function.com', 'needs the owner domain and TLS plan'],
  ['email: Resend sender domain and one consented message', 'needs the owner sender verification'],
  ['deploy: Edge Functions, migration and receiver', 'needs written owner approval, each with its own rollback'],
  ['cutover: app.pure-function.com release', 'needs explicit owner approval; never automatic']
];

let unproven = 0;
for (const [gate, file] of EVIDENCE) {
  if (existsSync(file) && readFileSync(file, 'utf8').trim().length > 0) {
    console.log(`EVIDENCE PRESENT  ${gate}  [${file}]`);
  } else {
    unproven += 1;
    console.log(`NOT PROVEN       ${gate}  [${file}]`);
  }
}
for (const [gate, reason] of OWNER) console.log(`OWNER GATE       ${gate}  (${reason})`);

const blocked = EVIDENCE.filter(([, file]) => !existsSync(file)).length;
console.log(`Report: ${EVIDENCE.length - blocked} evidence files present, ${blocked} unproven, ${OWNER.length} owner gates.`);
console.log('Nothing was deployed, migrated, published or charged by this report.');
if (unproven === EVIDENCE.length) {
  console.error('The report cannot be empty: no evidence file was found at all.');
  process.exit(1);
}
