/**
 * A new client is a create intent with a stable ID, never an upsert. Separate
 * INSERT (return=minimal) from the scoped read: RLS helpers that look up a row
 * by ID may not see that row during INSERT RETURNING on every schema version.
 * A lost acknowledgement must not create a second client or overwrite a row.
 */
export interface NewClientRow {
  id: string;
  email: string;
  data: unknown;
}
export interface ObservedClientRow extends NewClientRow {
  coach_id: string;
  updated_at: string;
}
export interface ClientCreationTransport {
  read: () => Promise<ObservedClientRow[]>;
  insert: () => Promise<{ error: unknown }>;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export async function persistNewClient(
  desired: NewClientRow, coachId: string, transport: ClientCreationTransport
): Promise<string> {
  if (!coachId || !desired.id) throw { code: '42501', message: 'Client creation requires an authenticated coach' };
  const acknowledge = async () => {
    const rows = await transport.read();
    if (!Array.isArray(rows)) throw new Error('Client acknowledgement could not be verified');
    if (rows.length === 0) return null;
    const row = rows[0];
    if (rows.length !== 1 || row.id !== desired.id || row.coach_id !== coachId
        || canonical({ id: row.id, email: row.email, data: row.data }) !== canonical(desired)) {
      throw { code: '40001', message: 'Client create intent conflicts with an existing record' };
    }
    if (typeof row.updated_at !== 'string' || !row.updated_at) throw new Error('Missing client version');
    return row.updated_at;
  };
  const existing = await acknowledge();
  if (existing !== null) return existing;
  let failure: unknown;
  try {
    failure = (await transport.insert()).error;
  } catch (error) {
    failure = error;
  }
  // Even a timeout or unique violation can follow a successful prior request.
  // Only a scoped, exact read of the same ID, creator and payload proves success.
  const confirmed = await acknowledge();
  if (confirmed !== null) return confirmed;
  if (failure) throw failure;
  throw { code: '42501', message: 'Client creation was not visible to its creator' };
}

export function clientSaveProblem(code: unknown, creating: boolean): string {
  if (code === '23505') return creating
    ? 'This client could not be added because a record already uses the same identity or email. No existing client was overwritten. If another coach owns this client, ask the Head Coach for Shared access instead of adding a second record.'
    : 'A record already exists for this change. Your unsaved work has not been confirmed.';
  if (code === '42501') return 'The server did not authorize this change. Your unsaved work has not been confirmed. Check your coach access with your administrator.';
  if (code === '23503') return 'A related record is missing or changed. Your unsaved work has not been confirmed.';
  return 'A record changed on another device. Your unsaved work has not been confirmed. Reload the latest data before editing again.';
}
