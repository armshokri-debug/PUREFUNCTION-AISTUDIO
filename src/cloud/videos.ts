import { supabase } from './supabase';

export type VideoBucket = 'exercise-videos' | 'client-videos';
const BUCKET: VideoBucket = 'exercise-videos';
/** Cloud storage limit per file (Supabase free plan). */
export const CLOUD_VIDEO_MAX_BYTES = 50 * 1024 * 1024;

// Keep bearer URLs in memory only, bounded and scoped to the current session.
// Auth changes invalidate cached URLs and in-flight results. Already issued
// links remain valid on the server until expiry; this is not token revocation.
const SIGNED_TTL_SECONDS = 3600;
const MAX_SIGNED_ENTRIES = 128;
const signed = new Map<string, { url: string; expires: number }>();
const pending = new Map<string, Promise<string | null>>();
let generation = 0;
let activeUser: string | null = null;
function invalidateSignedVideos() {
  generation++;
  signed.clear();
  pending.clear();
}
supabase?.auth.onAuthStateChange((event, session) => {
  const uid = session?.user.id ?? null;
  if (uid !== activeUser || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
    activeUser = uid;
    invalidateSignedVideos();
  }
});
function validVideoPath(path: string) {
  return !!path && !path.split('/').some(part => !part || part === '.' || part === '..') && !/[\\\u0000-\u001f]/.test(path);
}
function videoFileFormat(file: File): {ext:string;contentType:string} {
  if (file.size <= 0 || file.size > CLOUD_VIDEO_MAX_BYTES) throw new Error('Choose a video up to 50 MB.');
  const ext = file.name.match(/\.(mp4|m4v|mov|webm)$/i)?.[1].toLowerCase();
  if (!ext) throw new Error('Choose an MP4, MOV or WebM video.');
  const contentType = ext === 'mov' ? 'video/quicktime' : ext === 'webm' ? 'video/webm' : ext === 'm4v' ? 'video/x-m4v' : 'video/mp4';
  const compatible = file.type === contentType || (ext === 'm4v' && file.type === 'video/mp4');
  if (file.type && file.type !== 'application/octet-stream' && !compatible) throw new Error('Video file extension and format do not match.');
  return {ext,contentType:compatible?file.type:contentType};
}

export async function uploadExerciseVideo(exerciseId: string, file: File): Promise<string> {
  if (!supabase) throw new Error('Cloud is not configured');
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user?.id) throw new Error('Sign in to upload a video');
  // Storage RLS independently checks the authenticated UID as the first path segment.
  return uploadVideo(BUCKET, `${data.user.id}/${exerciseId.replace(/[^a-zA-Z0-9_-]/g, '_')}`, file);
}

/** Private assessment video: stored under the client's own folder (only coach + that client can read). */
export async function uploadClientVideo(clientId: string, file: File): Promise<string> {
  return uploadVideo('client-videos', clientId, file);
}

async function uploadVideo(bucket: VideoBucket, folder: string, file: File): Promise<string> {
  if (!supabase) throw new Error('Cloud is not configured');
  if (!validVideoPath(folder)) throw new Error('Invalid video folder.');
  const {ext,contentType} = videoFileFormat(file);
  const path = `${folder}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage.from(bucket).upload(path, file, {
    contentType,
    upsert: false
  });
  if (error) throw error;
  return path;
}

/** Short-lived link for playing a private video (cached until shortly before it expires). */
export async function videoUrl(path: string, bucket: VideoBucket = BUCKET): Promise<string | null> {
  if (!supabase || !validVideoPath(path)) return null;
  const client = supabase;
  const requestedGeneration = generation;
  try {
    const {data: sessionData,error: sessionError} = await client.auth.getSession();
    const uid = sessionData.session?.user.id ?? null;
    if (sessionError || !uid || generation !== requestedGeneration) return null;
    if (uid !== activeUser) {
      activeUser = uid;
      invalidateSignedVideos();
    }
    const epoch = generation;
    const k = `${uid}/${bucket}/${path}`;
    const hit = signed.get(k);
    if (hit && hit.expires > Date.now() + 60_000) {
      signed.delete(k); signed.set(k,hit);
      return hit.url;
    }
    signed.delete(k);
    const existing = pending.get(k);
    if (existing) return existing;
    const request = (async () => {
      try {
        const {data,error} = await client.storage.from(bucket).createSignedUrl(path,SIGNED_TTL_SECONDS);
        if(error || !data?.signedUrl || generation !== epoch || activeUser !== uid) return null;
        signed.set(k,{url:data.signedUrl,expires:Date.now()+SIGNED_TTL_SECONDS*1000});
        while(signed.size>MAX_SIGNED_ENTRIES) signed.delete(signed.keys().next().value!);
        return data.signedUrl;
      } catch { return null; }
    })();
    pending.set(k,request);
    try { return await request; }
    finally { if(pending.get(k)===request) pending.delete(k); }
  } catch { return null; }
}

export async function deleteExerciseVideo(path: string, bucket: VideoBucket = BUCKET): Promise<void> {
  if (!supabase) throw new Error('Cloud is not configured');
  const { data, error } = await supabase.storage.from(bucket).remove([path]);
  if (error) throw error;
  if (!data?.some((item) => item.name === path)) {
    throw new Error('Video was not removed. Check your connection and access.');
  }
  // Invalidate in-flight signatures as well as cached ones after a confirmed deletion.
  invalidateSignedVideos();
}
