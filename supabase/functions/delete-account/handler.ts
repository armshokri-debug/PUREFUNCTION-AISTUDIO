import { cors, json } from '../_shared/email-core.ts';
import { CLIENT_STORAGE_BUCKETS, type ClientStorageBucket } from '../delete-client/handler.ts';

export interface OwnProfile {
  role: string | null;
  client_id: string | null;
}

export interface DeleteAccountDeps {
  getUserByToken: (token: string) => Promise<{ id: string } | null>;
  getOwnProfile: (uid: string) => Promise<{ data: OwnProfile | null; error: unknown }>;
  /** Coach safety check: a coach who still owns client records must not vanish with them. */
  countOwnedClients: (coachId: string) => Promise<{ count: number; error: unknown }>;
  listClientStoragePaths: (
    bucket: ClientStorageBucket,
    clientId: string
  ) => Promise<{ paths: string[]; error: unknown }>;
  removeStoragePaths: (
    bucket: ClientStorageBucket,
    paths: string[]
  ) => Promise<{ error: unknown }>;
  /** Reversible lock before any permanent step; reversed if data deletion fails. */
  setAuthUserBanned: (uid: string, banned: boolean) => Promise<{ error: unknown }>;
  /** Admin delete of the caller's own client row; dependent rows cascade in the DB. */
  deleteClientRow: (clientId: string) => Promise<{ error: unknown }>;
  /** Permanent Auth deletion (profile row cascades from auth.users). Last step. */
  deleteAuthUser: (uid: string) => Promise<{ error: unknown }>;
}

/**
 * Self-service account deletion (Apple Guideline 5.1.1(v)).
 *
 * The caller can only ever delete their own account: identity comes from the
 * verified JWT, never from the request body. Order mirrors delete-client:
 * lock sign-in -> delete data rows (cascade) -> delete stored media ->
 * delete the Auth account last. If data deletion fails, the lock is reversed
 * and nothing permanent has happened.
 *
 * A coach who still owns client records is refused (409): those records are
 * other people's data and clients.coach_id has no cascade, so the coach must
 * delete or transfer their clients first. A coach with no clients, a client,
 * and an account with no profile (e.g. sign-up never granted access) can all
 * delete themselves fully.
 */
export async function handleDeleteAccount(req: Request, deps: DeleteAccountDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json(401, { error: 'Sign in again.' });

  const user = await deps.getUserByToken(token);
  const uid = user?.id;
  if (!uid) return json(401, { error: 'Sign in again.' });

  const body = (await req.json().catch(() => null)) as { confirm?: unknown } | null;
  if (!body || body.confirm !== true) {
    return json(400, { error: 'Explicit confirmation is required before deleting your account.' });
  }

  const profileRes = await deps.getOwnProfile(uid);
  if (profileRes.error) {
    return json(503, { error: 'Could not verify your account. Nothing was deleted; retry safely.', retryable: true });
  }
  const profile = profileRes.data;

  if (profile?.role === 'coach') {
    const owned = await deps.countOwnedClients(uid);
    if (owned.error) {
      return json(503, { error: 'Could not verify your client records. Nothing was deleted; retry safely.', retryable: true });
    }
    if (owned.count > 0) {
      return json(409, {
        error: 'Your coach account still owns client records. Delete or transfer those clients first, then delete your account.',
        retryable: false
      });
    }
  }

  const clientId = profile?.role === 'client' ? profile.client_id : null;

  // Snapshot stored media before any mutation (fail closed).
  const storage: Array<{ bucket: ClientStorageBucket; paths: string[] }> = [];
  if (clientId) {
    for (const bucket of CLIENT_STORAGE_BUCKETS) {
      const listed = await deps.listClientStoragePaths(bucket, clientId);
      if (listed.error) {
        return json(503, { error: 'Could not verify your stored files. Nothing was deleted; retry safely.', retryable: true });
      }
      if (listed.paths.length > 0) storage.push({ bucket, paths: listed.paths });
    }
  }

  // Lock sign-in first so no concurrent writes race the deletion.
  const locked = await deps.setAuthUserBanned(uid, true);
  if (locked.error) {
    return json(503, { error: 'Could not pause your sign-in account. Nothing was deleted; retry safely.', retryable: true });
  }

  if (clientId) {
    const deletedRow = await deps.deleteClientRow(clientId);
    if (deletedRow.error) {
      const restored = await deps.setAuthUserBanned(uid, false);
      return json(503, {
        error: restored.error
          ? 'Could not delete your records. Retry to safely resume or restore your account.'
          : 'Could not delete your records. Your account was restored and nothing was permanently deleted.',
        retryable: true,
        authRestored: !restored.error
      });
    }
  }

  for (const entry of storage) {
    const removed = await deps.removeStoragePaths(entry.bucket, entry.paths);
    if (removed.error) {
      return json(503, {
        error: 'Your records were removed and sign-in is locked, but file cleanup did not finish. Retry to complete deletion.',
        retryable: true
      });
    }
  }

  const deletedAuth = await deps.deleteAuthUser(uid);
  if (deletedAuth.error) {
    return json(503, {
      error: 'Your records were removed and sign-in is locked, but deleting the sign-in account failed. Retry to finish.',
      retryable: true
    });
  }

  return json(200, { ok: true, status: 'completed' });
}
