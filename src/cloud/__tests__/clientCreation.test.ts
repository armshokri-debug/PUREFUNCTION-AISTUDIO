import { describe, expect, it, vi } from 'vitest';
import { persistNewClient, clientSaveProblem, type ObservedClientRow } from '../clientCreation';
const row = { id: 'synthetic-id', email: 'synthetic@example.test', data: { name: 'Synthetic', assessment: { value: 1 } } };
const saved: ObservedClientRow = { ...row, coach_id: 'coach-a', updated_at: 'server-version' };
function fixture(initial: ObservedClientRow[] = []) {
  let rows = initial;
  const read = vi.fn(async () => rows);
  const insert = vi.fn(async () => { rows = [saved]; return { error: null }; });
  return { read, insert, set: (value: ObservedClientRow[]) => { rows = value; } };
}
describe('new client creation', () => {
  it('acknowledges a separate scoped read after insert', async () => {
    const f = fixture();
    expect(await persistNewClient(row, 'coach-a', f)).toBe('server-version');
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it('recognizes a prior exact create without writing again', async () => {
    const f = fixture([saved]);
    expect(await persistNewClient(row, 'coach-a', f)).toBe('server-version');
    expect(f.insert).not.toHaveBeenCalled();
  });
  it('recovers a committed request whose network acknowledgement was lost', async () => {
    const f = fixture();
    f.insert.mockImplementationOnce(async () => { f.set([saved]); throw { status: 0 }; });
    expect(await persistNewClient(row, 'coach-a', f)).toBe('server-version');
  });
  it('accepts a concurrent identical create only after exact readback', async () => {
    const f = fixture();
    f.insert.mockImplementationOnce(async () => { f.set([saved]); return { error: { code: '23505' } } as unknown as { error: null }; });
    expect(await persistNewClient(row, 'coach-a', f)).toBe('server-version');
  });
  it('rejects a foreign owner even when the payload matches', async () => {
    const f = fixture([{ ...saved, coach_id: 'coach-b' }]);
    await expect(persistNewClient(row, 'coach-a', f)).rejects.toMatchObject({ code: '40001' });
    expect(f.insert).not.toHaveBeenCalled();
  });
  it('rejects a changed existing record without overwriting it', async () => {
    const f = fixture([{ ...saved, data: { name: 'Edited' } }]);
    await expect(persistNewClient(row, 'coach-a', f)).rejects.toMatchObject({ code: '40001' });
    expect(f.insert).not.toHaveBeenCalled();
  });
  it('does not claim a hidden duplicate or unauthorized insert succeeded', async () => {
    const f = fixture();
    f.insert.mockImplementationOnce(async () => { throw { code: '23505' }; });
    await expect(persistNewClient(row, 'coach-a', f)).rejects.toMatchObject({ code: '23505' });
    expect(clientSaveProblem('23505', true)).toContain('No existing client was overwritten');
    expect(clientSaveProblem('23505', true)).toContain('Head Coach for Shared access');
    expect(clientSaveProblem('42501', true)).toContain('authorize');
  });
  it('requires a verified server version', async () => {
    const f = fixture([{ ...saved, updated_at: '' }]);
    await expect(persistNewClient(row, 'coach-a', f)).rejects.toThrow('Missing client version');
  });
});
