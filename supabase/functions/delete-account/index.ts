// Self-service account deletion (verify_jwt = true). Caller deletes only their own account.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.49.4';
import type { ClientStorageBucket } from '../delete-client/handler.ts';
import { handleDeleteAccount } from './handler.ts';

function isBucketNotFound(error: unknown): boolean {
  const msg =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : String(error ?? '');
  return /bucket not found|not found/i.test(msg);
}

function isUserNotFound(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error && (error as { status?: unknown }).status === 404) {
    return true;
  }
  const msg =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : String(error ?? '');
  return /user not found/i.test(msg);
}

async function listBucketPrefix(
  admin: SupabaseClient,
  bucket: ClientStorageBucket,
  prefix: string,
  depth = 0
): Promise<{ paths: string[]; error: unknown }> {
  if (depth > 5) return { paths: [], error: new Error('Storage traversal depth exceeded') };
  const collected: string[] = [];
  const pageSize = 100;
  let offset = 0;

  while (true) {
    const { data, error } = await admin.storage.from(bucket).list(prefix, {
      limit: pageSize,
      offset,
      sortBy: { column: 'name', order: 'asc' }
    });
    if (error) {
      if (isBucketNotFound(error)) return { paths: [], error: null };
      return { paths: [], error };
    }
    const items = data ?? [];
    for (const item of items) {
      const fullPath = `${prefix}/${item.name}`;
      if (item.id === null && !item.metadata) {
        const nested = await listBucketPrefix(admin, bucket, fullPath, depth + 1);
        if (nested.error) return nested;
        collected.push(...nested.paths);
      } else {
        collected.push(fullPath);
      }
    }
    if (items.length < pageSize) break;
    offset += pageSize;
  }

  return { paths: collected, error: null };
}

Deno.serve(async (req) => {
  const url = Deno.env.get('SUPABASE_URL')!;
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false }
  });

  return handleDeleteAccount(req, {
    getUserByToken: async (token) => {
      const { data } = await admin.auth.getUser(token);
      return data.user ? { id: data.user.id } : null;
    },
    getOwnProfile: async (uid) => {
      const { data, error } = await admin
        .from('profiles')
        .select('role, client_id')
        .eq('id', uid)
        .maybeSingle();
      return { data, error };
    },
    countOwnedClients: async (coachId) => {
      const { count, error } = await admin
        .from('clients')
        .select('id', { count: 'exact', head: true })
        .eq('coach_id', coachId);
      return { count: count ?? 0, error };
    },
    listClientStoragePaths: (bucket, clientId) => listBucketPrefix(admin, bucket, clientId),
    removeStoragePaths: async (bucket, paths) => {
      for (let i = 0; i < paths.length; i += 100) {
        const chunk = paths.slice(i, i + 100);
        const { error } = await admin.storage.from(bucket).remove(chunk);
        if (error) return { error };
      }
      return { error: null };
    },
    setAuthUserBanned: async (uid, banned) => {
      const { error } = await admin.auth.admin.updateUserById(uid, {
        ban_duration: banned ? '876000h' : 'none'
      });
      if (error && isUserNotFound(error)) return { error: null };
      return { error };
    },
    deleteClientRow: async (clientId) => {
      const { error } = await admin.from('clients').delete().eq('id', clientId);
      return { error };
    },
    deleteAuthUser: async (uid) => {
      const { error } = await admin.auth.admin.deleteUser(uid);
      if (error && isUserNotFound(error)) {
        const cleanup = await admin.from('profiles').delete().eq('id', uid);
        return { error: cleanup.error };
      }
      return { error };
    }
  });
});
