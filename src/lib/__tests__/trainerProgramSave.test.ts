import { afterEach, describe, expect, it, vi } from 'vitest';

// The regression this guards: a verified, allowlisted trainer without an
// organization membership was refused by pf_save_trainer_program, and the
// browser flattened every refusal into one sentence. The client must now keep
// the draft and report the reason.

const program = {
  id: 'template-a', name: 'Block', scope: 'program', createdAt: '2026-12-16T00:00:00.000Z',
  days: [], library: { category: 'Strength', goal: '', status: 'draft', duration: { value: 4, unit: 'weeks' }, sessionsPerWeek: 3 }
} as never;

afterEach(() => { vi.resetModules(); vi.doUnmock('../../cloud/supabase'); });

async function withRpc(error: unknown) {
  vi.doMock('../../cloud/supabase', () => ({
    supabase: { rpc: vi.fn(async () => ({ data: null, error })) },
    stableStringify: (value: unknown) => JSON.stringify(value)
  }));
  const { saveTrainerProgram } = await import('../../cloud/trainerPrograms');
  return saveTrainerProgram(program, 3);
}

describe('trainer program save diagnostics', () => {
  it('explains a permission refusal and keeps the draft available', async () => {
    await expect(withRpc({ code: '42501', message: 'Authorized trainer required' }))
      .rejects.toThrow(/cannot save programs \(Authorized trainer required\)[\s\S]*draft is still here/);
  });

  it('reports the server validation reason instead of a generic sentence', async () => {
    await expect(withRpc({ code: '22023', message: 'Invalid schedule or prescriptions' }))
      .rejects.toThrow(/server rejected this program: Invalid schedule or prescriptions/);
  });

  it('keeps the stale-revision message actionable', async () => {
    await expect(withRpc({ code: '40001', message: 'Program changed or is unavailable. Reload programs.' }))
      .rejects.toThrow(/Reload programs before editing again[\s\S]*draft is still here/);
  });

  it('falls back to the code without echoing arbitrary text', async () => {
    await expect(withRpc({ code: 'XX000', message: 'contact alex@example.invalid for details' }))
      .rejects.toThrow(/Could not save the program \(XX000\)/);
  });

  it('requires a revision receipt before clearing the editor', async () => {
    await expect(withRpc(null)).rejects.toThrow(/Save not confirmed/);
  });

  it('resolves when the server accepts the program', async () => {
    vi.doMock('../../cloud/supabase', () => ({
      supabase: { rpc: vi.fn(async () => ({ data: 4, error: null })) },
      stableStringify: (value: unknown) => JSON.stringify(value)
    }));
    const { saveTrainerProgram } = await import('../../cloud/trainerPrograms');
    await expect(saveTrainerProgram(program, 3)).resolves.toBeUndefined();
  });
});
