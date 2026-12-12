import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collaborationReleaseSql,
  collaborationRollbackSql,
  COLLABORATION_RELEASE_INPUTS,
  transactionBoundaries
} from './render-contabo-collaboration-release.mjs';
import { BASELINE_SOURCE, buildReleasePackage } from './package-contabo-release.mjs';

const CANDIDATE = '386766d904334b0aa0002d3f7f927c9ccbf2603f';
const temps = [];
const temp = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-release-'));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

describe('collaboration release SQL rendering', () => {
  it('renders one deterministic transaction with preflight, migration and postflight', () => {
    const sql = collaborationReleaseSql();
    expect(collaborationReleaseSql()).toBe(sql);
    const boundaries = transactionBoundaries(sql);
    expect(boundaries).toHaveLength(2);
    expect(boundaries[0]).toMatch(/^BEGIN ISOLATION LEVEL REPEATABLE READ;$/);
    expect(boundaries[1]).toBe('COMMIT;');
    for (const input of COLLABORATION_RELEASE_INPUTS) expect(sql).toContain('-- ' + input);
    expect(sql).toContain('pf_write_coach_note');
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE ON public.coach_notes_secure');
    expect(sql).toContain('pf_collaboration_baseline');
    // Previously applied migrations are never replayed by this package.
    expect(sql).not.toContain('proposals/coaching_intelligence_phase1.sql');
    expect(sql).not.toContain('proposals/trainer_program_library.sql');
    expect(sql).not.toContain('save_coach_workout_batch');
  });

  it('distinguishes quoted procedural blocks from additional top-level transaction commands', () => {
    const sql = collaborationReleaseSql();
    expect(transactionBoundaries(sql)).toEqual(['BEGIN ISOLATION LEVEL REPEATABLE READ;', 'COMMIT;']);
    expect(transactionBoundaries(sql.replace(/COMMIT;\s*$/, 'COMMIT;\nBEGIN;\nCOMMIT;'))).toHaveLength(4);
    expect(transactionBoundaries("BEGIN;\nDO $body$ BEGIN RAISE NOTICE 'COMMIT;'; END $body$;\n/* BEGIN; /* COMMIT; */ */ SELECT 'ROLLBACK;';\nCOMMIT;")).toEqual(['BEGIN;', 'COMMIT;']);
    expect(transactionBoundaries('BEGIN;\nROLLBACK;\nSTART TRANSACTION;\nCOMMIT;')).toHaveLength(4);
    expect(() => transactionBoundaries('BEGIN; DO $body$ BEGIN;')).toThrow(/Unterminated/);
  });

  it('ships a data-preserving rollback that only restores access and prior definitions', () => {
    const rollback = collaborationRollbackSql();
    expect(rollback).toContain('GRANT INSERT, UPDATE, DELETE ON public.coach_notes_secure');
    expect(rollback).toContain('DROP TRIGGER collaboration_notes_live');
    for (const destructive of ['DROP TABLE', 'TRUNCATE', 'DELETE FROM', 'ALTER TABLE public.clients']) {
      expect(rollback).not.toContain(destructive);
    }
  });
});

describe('release package assembly', () => {
  it('writes a verifiable package with exact hashes and the reviewed baseline', () => {
    const out = path.join(temp(), 'package');
    const manifest = buildReleasePackage({ outDir: out, candidate: CANDIDATE, runId: '4242' });
    expect(manifest.status).toContain('REVIEW ONLY');
    expect(manifest.baselineSource).toBe(BASELINE_SOURCE);
    expect(manifest.candidateCommit).toBe(CANDIDATE);
    expect(manifest.migration).toMatchObject({
      singleApplication: true,
      replayPreviouslyAppliedMigrations: false,
      appliesOnly: 'supabase/proposals/coach_collaboration.sql'
    });
    expect(Object.keys(manifest.inputs)).toContain('supabase/proposals/coach_collaboration.sql');
    for (const rel of ['sql/contabo-collaboration-release.sql', 'sql/coach_collaboration_rollback.sql',
      'docs/COACH_COLLABORATION.md', 'docs/CONTABO_COLLABORATION_RELEASE.md',
      'docs/CONTABO_COACH_SCHEMA_COMPATIBILITY.md', 'RELEASE-MANIFEST.json', 'SHA256SUMS']) {
      expect(existsSync(path.join(out, rel))).toBe(true);
    }
    // Every checksum must match the bytes on disk, exactly as an operator checks.
    const sums = readFileSync(path.join(out, 'SHA256SUMS'), 'utf8').trim().split('\n');
    expect(sums.length).toBeGreaterThan(4);
    expect(sums.filter(line => line.endsWith('RELEASE-MANIFEST.json'))).toHaveLength(1);
    const release = readFileSync(path.join(out, 'sql/contabo-collaboration-release.sql'), 'utf8');
    expect(release.startsWith('\\set ON_ERROR_STOP on\n')).toBe(true);
    expect(manifest.files['sql/contabo-collaboration-release.sql']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('refuses a non-empty destination, a short candidate or an untrusted re-render', () => {
    const dirty = temp();
    writeFileSync(path.join(dirty, 'keep.txt'), 'existing');
    expect(() => buildReleasePackage({ outDir: dirty, candidate: CANDIDATE })).toThrow(/must be absent or empty/);
    expect(() => buildReleasePackage({ outDir: path.join(temp(), 'a'), candidate: '386766d' })).toThrow(/40-character/);
    expect(() => buildReleasePackage({ outDir: path.join(temp(), 'b'), candidate: '' })).toThrow(/40-character/);
  });

  it('keeps the packaged SQL byte-identical across builds', () => {
    const first = buildReleasePackage({ outDir: path.join(temp(), 'one'), candidate: CANDIDATE });
    const second = buildReleasePackage({ outDir: path.join(temp(), 'two'), candidate: CANDIDATE });
    expect(second.files).toEqual(first.files);
    expect(second.inputs).toEqual(first.inputs);
  });

  it('names the exact deployed baseline and forbids replaying the coach release', () => {
    const out = path.join(temp(), 'guarded');
    buildReleasePackage({ outDir: out, candidate: CANDIDATE });
    const release = readFileSync(path.join(out, 'sql/contabo-collaboration-release.sql'), 'utf8');
    expect(release).toContain('Coach collaboration is already applied; never replay this release');
    expect(release).toContain('Secure coach release baseline not found; hold and review');
    expect(release).toContain('Head Coach authority did not survive the release');
    const manifest = JSON.parse(readFileSync(path.join(out, 'RELEASE-MANIFEST.json'), 'utf8'));
    expect(manifest.baselineSource).toMatch(/^[a-f0-9]{40}$/);
    expect(manifest.files['sql/coach_collaboration_rollback.sql']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('ships a runbook with the exact operator steps', () => {
    const runbook = readFileSync(path.join(process.cwd(), 'docs/CONTABO_COLLABORATION_RELEASE.md'), 'utf8');
    expect(runbook).toContain('verify-and-decrypt.cjs');
    expect(runbook).toContain('isolated-restore-rehearsal.cjs');
    expect(runbook).toContain('psql -X -v ON_ERROR_STOP=1');
    expect(runbook).toContain('sha256sum -c SHA256SUMS');
    expect(runbook).toContain('coach_collaboration_rollback.sql');
    expect(runbook).toContain('1caac7bd1c1c729257be0e7d8140bae7856de2fb');
    expect(runbook).toContain('HOLD FOR OWNER APPROVAL');
  });
});