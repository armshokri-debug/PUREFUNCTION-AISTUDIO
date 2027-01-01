// In-memory Supabase for Playwright: auth, the sign-up Edge Function, PostgREST
// (profiles / clients / workouts / exercises), Storage (exercise-videos) and the
// Realtime websocket. It mirrors the database rules in supabase/migrations:
//  - coach = the configured coach email; client = an email the coach added
//  - coach reads/writes everything; a client only their own client row and workouts
//  - clients can't delete workouts or write exercises; strangers see nothing
const crypto = require('crypto');
require('tsx/cjs');
const { projectCoachDashboard } = require('../src/lib/coachDashboard.ts');

module.exports = function createMock({ coachEmail = 'coach@example.com', otherCoachEmail = 'othercoach@example.com' } = {}) {
  const db = { users: [], profiles: [], clients: [], workouts: [], exercises: [], files: {}, clientFiles: {}, emails: [], resetTokens: {}, verificationTokens: {}, inviteTokens: {}, coach_messages: [], coach_notes_secure: [], food_entries: [], food_items: [], posture_public_reports: [], program_templates: [], deletionJobs: {}, assignments: [], trainerAssignments: [], workoutMoveHook: null, groupMoveHook: null, failWorkoutReads: false };
  const log = [];
  const realtimeLog = [];
  /** Mirrors the SQL recorded-results guard, including a weight-only edited load. */
  const workoutHasRecordedResults = (data) => {
    if (!data || typeof data !== 'object' || data.status !== 'planned' || data.completedAt != null) return true;
    if (data.sessionRpe != null || (typeof data.clientFeedback === 'string' && data.clientFeedback.trim())) return true;
    const blocks = Array.isArray(data.blocks) ? data.blocks : [];
    return blocks.some((block) => block && typeof block === 'object' && (
      block.rpe != null || block.pain === true ||
      (typeof block.clientNote === 'string' && block.clientNote.trim()) ||
      (Array.isArray(block.loggedSets) ? block.loggedSets : []).some((set) => set && typeof set === 'object' && (
        set.completed === true || set.reps != null || set.durationSec != null ||
        set.durationLeftSec != null || set.durationRightSec != null ||
        (set.kg != null && Number(set.kg) !== Number(block.loadKg))
      ))
    ));
  };
  // A complete CORS shape for both the preflight and the actual response.
  // WebKit validates the real response's headers and the preflight separately,
  // so an allow-headers value on the preflight alone is not enough; it rejected
  // the summary RPC with "due to access control checks" while Chromium accepted
  // it. Nothing about the fixture's data behaviour changes.
  const requestedHeaders = request =>
    request.headers()['access-control-request-headers'] || 'authorization, apikey, content-type, accept, x-client-info';
  const corsFor = request => ({
    'access-control-allow-origin': /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.headers().origin)
      ? request.headers().origin : '*',
    'access-control-allow-methods': 'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': requestedHeaders(request),
    'access-control-max-age': '600',
    'access-control-expose-headers': 'content-range, range, location, content-location, x-supabase-api-version',
    vary: 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method'
  });
  const json = (route, status, body) =>
    route.fulfill({ status, headers: { ...corsFor(route.request()), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  /** JSON with sorted keys, so the same data compares equal regardless of the
   * key order each side builds (the SQL RPC compares jsonb, not text). */
  const stableJson = (v) => Array.isArray(v) ? '[' + v.map(stableJson).join(',') + ']'
    : v && typeof v === 'object'
      ? '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort()
          .map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}'
      : JSON.stringify(v) ?? 'null';
  const sessionFor = (u) => ({
    access_token: 'tok-' + u.id,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'ref-' + u.id,
    user: { id: u.id, aud: 'authenticated', role: 'authenticated', email: u.email, user_metadata: u.meta || {}, app_metadata: {}, created_at: new Date().toISOString() }
  });
  const uidFrom = (req) => {
    const m = (req.headers()['authorization'] || '').match(/tok-(.+)$/);
    return m && m[1];
  };
  const profileOf = (uid) => db.profiles.find((p) => p.id === uid);

  function linkUser(u) {
    if (profileOf(u.id)) return;
    if ([coachEmail.toLowerCase(), otherCoachEmail.toLowerCase()].includes(u.email.toLowerCase())) {
      db.profiles.push({ id: u.id, role: 'coach', display_name: (u.meta && u.meta.display_name) || u.email.split('@')[0], client_id: null });
      return;
    }
    const c = db.clients.find((c) => c.email && c.email.toLowerCase() === u.email.toLowerCase());
    if (c) db.profiles.push({ id: u.id, role: 'client', display_name: c.data.name, client_id: c.id });
  }

  const ownsTestOrganization = (prof, client) => !!client && client.organization_id &&
    db.orgOwners?.[client.organization_id] === prof?.id;
  const assignmentFor = (prof, client) => prof?.role === 'coach' && client
    ? (db.assignments || []).find((a) => a.coach_id === prof.id && a.client_id === client.id && !a.revoked_at)
    : undefined;
  const clientRole = (prof, client) => {
    if (!prof || !client) return null;
    if (prof.role !== 'coach') return client.id === prof.client_id ? 'client' : null;
    if (client.coach_id === prof.id) return 'primary';
    if (ownsTestOrganization(prof, client)) return 'owner';
    const assignment = assignmentFor(prof, client);
    return assignment ? assignment.assignment_role : null;
  };
  const mayReadClient = (prof, client) => !!client && (prof?.role === 'coach'
    ? Boolean(clientRole(prof, client))
    : client.id === prof?.client_id);
  const canManageClient = (prof, client) => {
    const role = clientRole(prof, client);
    return role === 'primary' || role === 'owner' || role === 'contributing';
  };
  const canRead = (prof, table, row) => {
    if (!prof) return false;
    if (prof.role === 'coach') {
      if (table === 'clients') return mayReadClient(prof, row);
      if (table === 'profiles') return row.id === prof.id || db.clients.some(c => c.id === row.client_id && mayReadClient(prof, c));
      if (table === 'exercises') return true;
      if (table === 'program_templates') return row.owner_id === prof.id;
      if (table === 'coach_notes_secure') {
        const client = db.clients.find(c => c.id === row.client_id);
        const role = clientRole(prof, client);
        if (!role) return false;
        if (row.shared) return true;
        if (!db.privateNoteBoundary) return true;
        return role === 'primary' || role === 'owner' || role === 'delivering';
      }
      if (table === 'coach_messages') {
        const client = db.clients.find(c => c.id === row.client_id);
        const role = clientRole(prof, client);
        return role === 'primary' || role === 'owner' || role === 'contributing';
      }
      return db.clients.some(c => c.id === row.client_id && mayReadClient(prof, c));
    }
    if (table === 'profiles') return row.id === prof.id;
    if (table === 'clients') return row.id === prof.client_id;
    if (['food_entries','food_items','posture_public_reports'].includes(table)) return row.client_id === prof.client_id;
    if (table === 'coach_messages') return row.client_id === prof.client_id;
    if (table === 'coach_notes_secure') return row.client_id === prof.client_id && row.shared;
    if (table === 'workouts') return row.client_id === prof.client_id;
    if (table === 'exercises') return true;
    return false;
  };
  const canWrite = (prof, table, row) => {
    if (!prof) return false;
    if (prof.role === 'coach') {
      if (table === 'clients') {
        const existing = db.clients.find(c => c.id === row.id);
        return !existing || canManageClient(prof, existing) || row.coach_id === prof.id;
      }
      if (table === 'exercises') return !row.owner_id || row.owner_id === prof.id;
      if (table === 'program_templates') return !row.owner_id || row.owner_id === prof.id;
      if (table === 'workouts') {
        const client = db.clients.find(c => c.id === row.client_id);
        return canManageClient(prof, client);
      }
      if (table === 'coach_notes_secure') {
        const client = db.clients.find(c => c.id === row.client_id);
        const role = clientRole(prof, client);
        if (!role) return false;
        if (row.shared) return role === 'primary' || role === 'owner' || role === 'contributing';
        if (!db.privateNoteBoundary) return role === 'primary' || role === 'owner' || role === 'contributing' || role === 'delivering';
        return role === 'primary' || role === 'owner';
      }
      return canRead(prof, table, row);
    }
    if (table === 'clients') return row.id === prof.client_id;
    if (table === 'coach_messages') return row.client_id === prof.client_id && !row.from_coach;
    return false;
  };

  function matches(row, params) {
    for (const [k, v] of params) {
      if (['select', 'order', 'on_conflict', 'limit', 'columns'].includes(k)) continue;
      let m = v.match(/^eq\.(.*)$/);
      if (m && String(row[k]) !== m[1]) return false;
      m = v.match(/^ilike\.(.*)$/);
      if (m && String(row[k]).toLowerCase() !== m[1].replace(/\\([\\%_])/g, '$1')) return false;
      m = v.match(/^in\.\((.*)\)$/);
      if (m) {
        const list = m[1].split(',').map((x) => x.replace(/^"|"$/g, ''));
        if (!list.includes(String(row[k]))) return false;
      }
    }
    return true;
  }

  async function handler(route) {
    const req = route.request();
    const cors = corsFor(req);
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();
    if (method === 'OPTIONS') {
      // Authorization is a CORS non-wildcard request header. Mirror the
      // preflight's explicit list for this browser-only synthetic origin.
      return route.fulfill({ status: 204, headers: cors });
    }
    log.push(`${method} ${path}${url.search.slice(0, 100)}`);

    // ---------------- Edge Function: sign-up ----------------
    if (path === '/functions/v1/sign-up') {
      const b = JSON.parse(req.postData() || '{}');
      const email = String(b.email || '').trim().toLowerCase();
      if (String(b.password || '').length < 8) return json(route, 400, { error: 'Password must be at least 8 characters.' });
      const allowed = [coachEmail.toLowerCase(), otherCoachEmail.toLowerCase()].includes(email) || db.clients.some((c) => c.email && c.email.toLowerCase() === email);
      if (!allowed) return json(route, 200, { ok: true, verificationRequired: true });
      let u = db.users.find((u) => u.email === email);
      if (!u) {
        u = { id: crypto.randomUUID(), email, password: b.password, confirmed: false, meta: { display_name: b.name } };
        db.users.push(u); linkUser(u);
      }
      const token = 'verify-' + crypto.randomUUID(); db.verificationTokens[token] = u.id;
      db.emails.push({ to: email, kind: 'verify', token });
      return json(route, 200, { ok: true, verificationRequired: true });
    }

    // ---------------- Edge Functions: email ----------------
    if (path === '/functions/v1/invite-trainer') {
      const head=db.teamHeadEnabled&&db.users.some(u=>u.id===uidFrom(req)&&u.email===coachEmail.toLowerCase())&&profileOf(uidFrom(req))?.role==='coach';
      if(!head) return json(route,403,{error:'Head coach only'});
      const email=String(JSON.parse(req.postData()||'{}').email||'').trim().toLowerCase();
      const u=db.users.find(u=>u.email===email);
      if(!u?.coachInvite||profileOf(u.id)?.role!=='removed_coach') return json(route,409,{error:'Invitation unavailable'});
      const token='coach-reinvite-'+crypto.randomUUID();
      db.verificationTokens[token]=u.id;
      db.emails.push({to:email,kind:'coach-invite',token});
      return json(route,200,{ok:true});
    }
    if (path === '/functions/v1/send-invite') {
      const prof = profileOf(uidFrom(req));
      if (!prof || prof.role !== 'coach') return json(route, 403, { error: 'Only the coach can send invites.' });
      const b = JSON.parse(req.postData() || '{}');
      const c = db.clients.find((c) => c.id === b.clientId);
      if (!c || c.coach_id !== prof.id || !c.email) return json(route, 400, { error: 'This client has no email yet.' });
      let u = db.users.find(u => u.email === c.email);
      if (u?.confirmed && u.password) return json(route, 409, { error: 'This client already has an active account.' });
      if (!u) {
        u = { id: crypto.randomUUID(), email: c.email, password: null, confirmed: false,
          meta: { display_name: c.data.name } };
        db.users.push(u); linkUser(u);
      }
      const token = 'invite-' + crypto.randomUUID();
      db.inviteTokens[token] = u.id;
      db.emails.push({ to: c.email, kind: 'invite', token });
      return json(route, 200, { ok: true });
    }
    if (path === '/functions/v1/reset-password') {
      const b = JSON.parse(req.postData() || '{}');
      const email = String(b.email || '').trim().toLowerCase();
      const u = db.users.find((u) => u.email === email);
      if (u) {
        const token = 'rst-' + crypto.randomUUID();
        db.resetTokens[token] = u.id;
        db.emails.push({ to: email, kind: 'reset', token });
      }
      return json(route, 200, { ok: true });
    }
    if (path === '/functions/v1/delete-client') {
      const uid = uidFrom(req);
      const prof = profileOf(uid);
      if (!uid) return json(route, 401, { error: 'Sign in again.' });
      if (!prof || prof.role !== 'coach') return json(route, 403, { error: 'Only the coach can delete a client.' });
      const b = JSON.parse(req.postData() || '{}');
      const clientId = String(b.clientId || '').trim();
      if (!clientId || b.confirm !== true) {
        return json(route, 400, { error: 'Explicit coach confirmation is required before deleting a client.' });
      }
      let job = db.deletionJobs[clientId];
      if (job) {
        if (job.coachId !== prof.id) return json(route, 403, { error: 'Only the owning coach may delete this client.' });
        if (!job.isTestClient && String(b.confirmName || '').trim().toLowerCase() !== job.clientName.toLowerCase()) {
          return json(route, 400, { error: 'Type the client’s full name to confirm permanent deletion.' });
        }
        if (job.status === 'completed') {
          return json(route, 200, { ok: true, status: 'completed', alreadyCompleted: true, deletedClientId: clientId, deletedAuthUsers: job.linkedAuthUserIds.length, deletedFiles: job.filePaths.length });
        }
        job.attempts += 1;
      } else {
        const c = db.clients.find((row) => row.id === clientId);
        if (!c || c.coach_id !== prof.id) {
          return json(route, 403, { error: 'Only the owning coach may delete this client.' });
        }
        const isTest = Boolean(c.data && c.data.isTestClient);
        const storedName = String((c.data && c.data.name) || '').trim();
        if (!isTest && (!storedName || String(b.confirmName || '').trim().toLowerCase() !== storedName.toLowerCase())) {
          return json(route, 400, { error: 'Type the client’s full name to confirm permanent deletion.' });
        }
        const linked = db.profiles.filter((p) => p.client_id === clientId);
        if (linked.some((p) => p.role !== 'client' || p.id === prof.id)) {
          return json(route, 409, { error: 'Refused: this client record is linked to a coach account.' });
        }
        job = {
          clientId,
          coachId: prof.id,
          clientName: storedName || clientId,
          isTestClient: isTest,
          status: 'pending',
          linkedAuthUserIds: [...new Set(linked.map((p) => p.id))],
          filePaths: Object.keys(db.clientFiles).filter((k) => k.startsWith(clientId + '/')),
          attempts: 1
        };
        db.deletionJobs[clientId] = job;
      }

      // Stage 1: reversible auth lock
      if (job.status === 'pending') {
        db.users.forEach((u) => { if (job.linkedAuthUserIds.includes(u.id)) u.banned = true; });
        job.status = 'auth_disabled';
      }
      // Stage 2: DB delete first (before permanent Auth delete)
      if (job.status === 'auth_disabled') {
        db.clients = db.clients.filter((row) => row.id !== clientId);
        db.workouts = db.workouts.filter((row) => row.client_id !== clientId);
        db.coach_messages = db.coach_messages.filter((row) => row.client_id !== clientId);
        db.coach_notes_secure = db.coach_notes_secure.filter((row) => row.client_id !== clientId);
        db.food_entries = db.food_entries.filter((row) => row.client_id !== clientId);
        db.food_items = db.food_items.filter((row) => row.client_id !== clientId);
        db.posture_public_reports = db.posture_public_reports.filter((row) => row.client_id !== clientId);
        job.status = 'db_deleted';
      }
      // Stage 3: permanent Auth delete only after DB delete
      if (job.status === 'db_deleted') {
        const linkedIds = new Set(job.linkedAuthUserIds);
        db.users = db.users.filter((u) => !linkedIds.has(u.id));
        db.profiles = db.profiles.filter((p) => !linkedIds.has(p.id) && p.client_id !== clientId);
        job.status = 'auth_deleted';
      }
      // Stage 4: storage cleanup
      if (job.status === 'auth_deleted') {
        job.filePaths.forEach((k) => { delete db.clientFiles[k]; });
        job.status = 'completed';
      }
      return json(route, 200, { ok: true, status: 'completed', deletedClientId: clientId, deletedAuthUsers: job.linkedAuthUserIds.length, deletedFiles: job.filePaths.length });
    }

    // ---------------- Auth ----------------
    if (path === '/auth/v1/verify' && method === 'POST') {
      const b = JSON.parse(req.postData() || '{}');
      const verification = ['signup', 'magiclink', 'invite'].includes(b.type);
      const tokens = b.type === 'invite' ? db.inviteTokens : verification ? db.verificationTokens : db.resetTokens;
      const id = tokens[b.token_hash];
      delete tokens[b.token_hash];
      if (verification && id) db.users.find(u => u.id === id).confirmed = true;
      const u = id && db.users.find((u) => u.id === id);
      return u ? json(route, 200, sessionFor(u)) : json(route, 403, { code: 'otp_expired', msg: 'Email link is invalid or has expired' });
    }
    if (path === '/auth/v1/user' && method === 'PUT') {
      const u = db.users.find((u) => u.id === uidFrom(req));
      if (!u) return json(route, 401, {});
      const b = JSON.parse(req.postData() || '{}');
      if (b.password) u.password = b.password;
      return json(route, 200, sessionFor(u).user);
    }
    if (path === '/auth/v1/token') {
      const b = JSON.parse(req.postData() || '{}');
      if (url.searchParams.get('grant_type') === 'password') {
        const u = db.users.find((u) => u.email === String(b.email).toLowerCase() && u.password === b.password);
        if (!u) return json(route, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials', code: 'invalid_credentials' });
        if (u.confirmed === false) return json(route, 400, { msg: 'Email not confirmed' });
        return json(route, 200, sessionFor(u));
      }
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        const m = String(b.refresh_token || '').match(/^ref-(.+)$/);
        const u = m && db.users.find((u) => u.id === m[1]);
        return u ? json(route, 200, sessionFor(u)) : json(route, 400, { error: 'invalid_grant' });
      }
      return json(route, 400, { error: 'unsupported' });
    }
    if (path === '/auth/v1/logout') return route.fulfill({ status: 204, headers: cors });
    if (path === '/auth/v1/user') {
      const u = db.users.find((u) => u.id === uidFrom(req));
      return u ? json(route, 200, sessionFor(u).user) : json(route, 401, {});
    }

    // ---------------- Storage ----------------
    // private client videos: coach everything, a client only their own folder
    let cm = path.match(/^\/storage\/v1\/object\/(sign\/)?client-videos\/(.+)$/);
    if (cm) {
      const key = decodeURIComponent(cm[2]);
      const prof = profileOf(uidFrom(req));
      const folderOk = prof && (prof.role === 'coach' || key.split('/')[0] === prof.client_id);
      if (cm[1] && method === 'POST') {
        if (!folderOk || !db.clientFiles[key]) return json(route, 400, { message: 'Object not found' });
        return json(route, 200, { signedURL: `/object/sign/client-videos/${cm[2]}?token=t` });
      }
      if (cm[1] && method === 'GET') {
        const f = db.clientFiles[key];
        return f ? route.fulfill({ status: 200, headers: { ...cors, 'content-type': f.type }, body: f.body }) : route.fulfill({ status: 404, headers: cors, body: '' });
      }
      if (!cm[1] && method === 'POST') {
        if (!prof || prof.role !== 'coach') return json(route, 403, { message: 'new row violates row-level security policy' });
        db.clientFiles[key] = { type: 'video/webm', body: Buffer.alloc(0) };
        return json(route, 200, { Key: 'client-videos/' + cm[2] });
      }
    }
    let m = path.match(/^\/storage\/v1\/object\/sign\/exercise-videos\/(.+)$/);
    if (m && method === 'POST') {
      const key = decodeURIComponent(m[1]);
      const prof = profileOf(uidFrom(req));
      if (!prof || !db.files[key]) return json(route, 400, { message: 'Object not found' });
      return json(route, 200, { signedURL: `/object/sign/exercise-videos/${m[1]}?token=t` });
    }
    if (m && method === 'GET') {
      const f = db.files[decodeURIComponent(m[1])];
      if (!f) return route.fulfill({ status: 404, headers: cors, body: '' });
      return route.fulfill({ status: 200, headers: { ...cors, 'content-type': f.type }, body: f.body });
    }
    m = path.match(/^\/storage\/v1\/object\/exercise-videos\/(.+)$/);
    if (m && method === 'POST') {
      const prof = profileOf(uidFrom(req));
      if (!prof || prof.role !== 'coach' || decodeURIComponent(m[1]).split('/')[0] !== prof.id)
        return json(route, 403, { message: 'new row violates row-level security policy' });
      let body = req.postDataBuffer() || Buffer.alloc(0);
      let type = req.headers()['content-type'] || '';
      const bm = type.match(/boundary=(.+)$/);
      if (bm) {
        // multipart: take the file part
        const text = body.toString('latin1');
        const parts = text.split('--' + bm[1]).filter((p) => p.includes('filename='));
        if (parts[0]) {
          const [head, ...rest] = parts[0].split('\r\n\r\n');
          type = (head.match(/Content-Type: ([^\r\n]+)/i) || [])[1] || 'video/webm';
          body = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n$/, ''), 'latin1');
        }
      }
      db.files[decodeURIComponent(m[1])] = { type, size: body.length, body };
      return json(route, 200, { Key: 'exercise-videos/' + m[1], Id: crypto.randomUUID() });
    }
    if (path === '/storage/v1/object/exercise-videos' && method === 'DELETE') {
      const b = JSON.parse(req.postData() || '{}');
      const prof = profileOf(uidFrom(req));
      if (!prof || prof.role !== 'coach' || (b.prefixes || []).some(p => p.split('/')[0] !== prof.id))
        return json(route, 403, { message: 'Not the video owner' });
      (b.prefixes || []).forEach((p) => delete db.files[p]);
      return json(route, 200, []);
    }

    // Roster read model (supabase/proposals/roster_read_model.sql): same scope
    // contract as the SQL — a coach sees their own roster, a client their own
    // row, and a non-visible client is an empty result, never an error. The
    // summary ships exactly the closed field set the client transport validates.
    const canSeeClient = (profile, id) => !!id && db.clients.some(c => c.id === id &&
      mayReadClient(profile, c));
    const summaryDateWindow = (today, days) => {
      const cutoff = new Date(today + 'T00:00:00Z'); cutoff.setUTCDate(cutoff.getUTCDate() - days);
      return cutoff.toISOString().slice(0, 10);
    };
    if (path === '/rest/v1/rpc/pf_roster_summaries') {
      if (db.legacyRoster) return json(route, 404, { code: 'PGRST202' });
      const profile = profileOf(uidFrom(req));
      if (!profile) return json(route, 200, []);
      const today = url.searchParams.get('p_today') ?? new Date().toISOString().slice(0, 10);
      const painWindow = summaryDateWindow(today, 13);
      const missedWindow = summaryDateWindow(today, 27);
      const rows = db.clients.filter(c => canSeeClient(profile, c.id)).map((c) => {
        const mine = db.workouts.filter(w => w.client_id === c.id);
        const dates = mine.map(w => w.date);
        const painRow = mine.filter(w => w.date >= painWindow && w.date <= today)
          .flatMap(w => (w.data.blocks ?? []).map(b => ({ date: w.date, pain: b.pain === true })))
          .filter(b => b.pain).sort((a, b) => b.date.localeCompare(a.date))[0];
        const futurePlanned = mine.filter(w => w.date >= today && w.data.status === 'planned')
          .map(w => w.date).sort()[0];
        const recentMissed = mine.filter(w => w.date >= missedWindow && w.date <= today && w.data.status === 'missed')
          .map(w => w.date).sort().at(-1);
        const assessments = (c.data.assessments ?? []).map(a => a.date)
          .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= today).sort().at(-1);
        const dashboard = projectCoachDashboard({ ...c.data, workouts: mine.map(w => ({ ...w.data, date: w.date })) }, today);
        const int = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
        return {
          id: c.id, email: c.email ?? '', updatedAt: c.updated_at,
          name: c.data.name ?? '', avatarId: c.data.avatarId ?? 'a',
          photoUrl: c.data.photoUrl || undefined,
          archived: c.data.archived === true, isTestClient: c.data.isTestClient === true, dashboard, invitedAt: c.data.invitedAt || undefined,
          phaseNumber: int(c.data.phaseNumber, 1),
          phaseName: c.data.phaseName ?? 'Reposition',
          currentWeek: int(c.data.currentWeek, 0),
          adherenceCompleted: dashboard.completed,
          adherenceTotal: dashboard.scheduled,
          nextAssessmentDays: 0,
          lastAssessmentDate: assessments,
          lastSessionDate: dates.length ? dates.sort().at(-1) : undefined,
          nextDueDate: futurePlanned,
          lastPainDate: painRow?.date,
          lastMissedDate: recentMissed
        };
      });
      return json(route, 200, rows.sort((a, b) => a.id.localeCompare(b.id)));
    }
    if (path === '/rest/v1/rpc/pf_client_workouts') {
      const profile = profileOf(uidFrom(req));
      const args = req.method() === 'GET'
        ? { p_client: url.searchParams.get('p_client'), p_before_date: url.searchParams.get('p_before_date'), p_limit: url.searchParams.get('p_limit') }
        : JSON.parse(req.postData() || '{}');
      if (!canSeeClient(profile, args.p_client)) return json(route, 200, []);
      if (db.failClientReadFor === args.p_client) {
        return json(route, 503, { code: 'PGRST002', message: 'Simulated client history failure' });
      }
      if (args.p_before_date && db.failHistoryCursorFor === args.p_client) {
        return json(route, 503, { code: 'PGRST002', message: 'Simulated later page failure' });
      }
      const limit = Math.max(1, Math.min(Number(args.p_limit) || 60, 200));
      const rows = db.workouts
        .filter(w => w.client_id === args.p_client && (!args.p_before_date || w.date < args.p_before_date))
        .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
        .slice(0, limit)
        .map(w => ({ id: w.id, client_id: w.client_id, date: w.date, data: w.data, updatedAt: w.updated_at }));
      return json(route, 200, rows);
    }

    if (path === '/rest/v1/rpc/pf_my_trainer_first_name') {
      const profile = profileOf(uidFrom(req));
      const assigned = profile?.role === 'client' && db.clients.find(row => row.id === profile.client_id);
      const coach = assigned && profileOf(assigned.coach_id);
      const verified = coach?.role === 'coach' && db.users.find(u => u.id === coach.id && u.confirmed);
      const name = verified && coach.display_name?.trim();
      return json(route, 200, name && !name.includes('@') && name.toLowerCase() !== verified.email.split('@')[0].toLowerCase()
        ? name.split(/\s+/, 1)[0] : null);
    }

    if (db.trainingContexts && path === '/rest/v1/rpc/pf_get_training_context') {
      const id = url.searchParams.get('p_client');
      const profile = profileOf(uidFrom(req));
      const client = db.clients.find(c => c.id === id);
      const canEdit = canManageClient(profile, client);
      if (!mayReadClient(profile, client) && profile?.client_id !== id) return json(route, 403, { code: '42501' });
      return json(route, 200, { ...(db.trainingContexts[id] ?? { data: null, version: 0 }), canEdit });
    }
    if (db.trainingContexts && path === '/rest/v1/rpc/pf_save_training_context') {
      const { p_client, p_version, p_data } = JSON.parse(req.postData());
      const profile = profileOf(uidFrom(req));
      if (!canManageClient(profile, db.clients.find(c => c.id === p_client))) return json(route, 403, { code: '42501' });
      const current = db.trainingContexts[p_client]?.version ?? 0;
      if (p_version !== current) return json(route, 409, { code: '40001' });
      db.trainingContexts[p_client] = { data: p_data, version: current+1 };
      return json(route, 200, current+1);
    }
    if (db.trainerLibraryEnabled && path === '/rest/v1/rpc/pf_list_trainer_programs') {
      const prof = profileOf(uidFrom(req));
      if (!prof || prof.role !== 'coach') return json(route, 403, { code: '42501' });
      const rows = db.program_templates
        .filter(row => row.owner_id === prof.id)
        .map(row => ({
          data: { ...row.data, id: row.id, days: Array.isArray(row.data?.days) ? row.data.days : [] },
          number: row.program_number,
          revision: row.version,
          ownerId: row.owner_id,
          designer: prof.display_name || null,
          editable: row.owner_id === prof.id
        }))
        .sort((a, b) => b.number - a.number);
      return json(route, 200, rows);
    }
    if (db.trainerLibraryEnabled && path === '/rest/v1/rpc/pf_assign_trainer_program') {
      const prof = profileOf(uidFrom(req));
      const args = JSON.parse(req.postData() || '{}');
      const client = db.clients.find(c => c.id === args.p_client);
      if (!prof || prof.role !== 'coach' || !client || !canManageClient(prof, client)) {
        return json(route, 403, { code: '42501', message: 'Client unavailable' });
      }
      const prior = (db.trainerAssignments || []).find(a => a.actor === prof.id && a.request_id === args.p_request_id);
      if (prior) return json(route, 200, prior.receipt);
      const source = db.program_templates.find(row => row.id === args.p_program && row.owner_id === prof.id);
      if (!source || (source.data?.library?.status ?? 'ready') !== 'ready') {
        return json(route, 403, { code: '42501', message: 'Ready program unavailable' });
      }
      if (source.version !== args.p_revision) {
        return json(route, 409, { code: '40001', message: 'Program changed. Preview it again.' });
      }
      const contextVersion = db.trainingContexts?.[args.p_client]?.version ?? 0;
      if ((args.p_context_version ?? 0) !== contextVersion) {
        return json(route, 409, { code: '40001', message: 'Client goals or limitations changed. Review them again.' });
      }
      const preview = Array.isArray(args.p_preview) ? args.p_preview : [];
      const days = [...(source.data?.days ?? [])].sort((a, b) => a.offset - b.offset);
      if (!preview.length || preview.length !== days.length) {
        return json(route, 409, { code: '40001', message: 'Schedule changed. Preview it again.' });
      }
      const skip = [...(args.p_skip ?? [])].sort();
      const actualSkip = db.workouts
        .filter(w => w.client_id === args.p_client && preview.includes(w.date))
        .map(w => w.date)
        .sort();
      if (JSON.stringify(actualSkip) !== JSON.stringify(skip)) {
        return json(route, 409, { code: '40001', message: 'Resolve occupied dates in the preview' });
      }
      const changes = [];
      for (let i = 0; i < days.length; i++) {
        if (skip.includes(preview[i])) continue;
        const newId = `pa-${args.p_request_id}-${i + 1}`;
        const templateWorkout = days[i].workout;
        const blocks = (templateWorkout.blocks ?? []).map((block, index) => ({
          ...block,
          id: `${newId}-${index + 1}`,
          loggedSets: Array.from({ length: Math.max(0, Math.min(100, Number(block.sets) || 0)) }, (_, setIndex) => ({
            setNumber: setIndex + 1,
            kg: Number(block.loadKg) > 0 ? Number(block.loadKg) : null,
            reps: null,
            completed: false
          }))
        }));
        changes.push({
          id: newId,
          client_id: args.p_client,
          date: preview[i],
          data: {
            ...templateWorkout,
            id: newId,
            date: preview[i],
            status: 'planned',
            blocks,
            programSource: {
              programId: source.id,
              programNumber: source.program_number,
              revision: source.version,
              assignedBy: prof.id,
              assignmentId: args.p_request_id
            }
          }
        });
      }
      if (!changes.length) return json(route, 422, { code: '22023', message: 'All scheduled dates are occupied' });
      for (const row of changes) {
        const created = { ...row, updated_at: new Date().toISOString() };
        db.workouts.push(created);
        broadcast('workouts', 'INSERT', created);
      }
      const receipt = {
        programId: source.id,
        programNumber: source.program_number,
        revision: source.version,
        assignedBy: prof.id,
        assignmentId: args.p_request_id,
        assigned: changes.length,
        skipped: actualSkip.length
      };
      db.trainerAssignments.push({ actor: prof.id, request_id: args.p_request_id, receipt });
      return json(route, 200, receipt);
    }
    if (path === '/rest/v1/rpc/pf_my_password_ready') {
      const u = db.users.find(u => u.id === uidFrom(req));
      return json(route, 200, !!(u && u.confirmed && u.password));
    }
    if (path === '/rest/v1/rpc/pf_joined_client_ids') {
      const coach = profileOf(uidFrom(req));
      if (!coach || coach.role !== 'coach') return json(route, 200, []);
      return json(route, 200, db.profiles
        .filter(p => p.role === 'client' && db.clients.some(c => c.id === p.client_id && mayReadClient(coach, c)))
        .filter(p => db.users.some(u => u.id === p.id && u.confirmed && !!u.password))
        .map(p => p.client_id));
    }
    if (path === '/rest/v1/rpc/pf_coach_invite_pending') {
      const uid=uidFrom(req), profile=profileOf(uid), user=db.users.find(u=>u.id===uid);
      return json(route,200,!!(user?.confirmed&&user.coachInvite&&(!profile||profile.role==='client'||profile.role==='removed_coach')&&!db.clients.some(c=>c.id===profile?.client_id||c.email===user.email)));
    }
    if (path === '/rest/v1/rpc/pf_accept_coach_invite') {
      const uid=uidFrom(req), profile=profileOf(uid);
      const user=db.users.find(u=>u.id===uid);
      if(!user?.confirmed||!user.password||!user.coachInvite||(profile&&!['client','removed_coach'].includes(profile.role))||db.clients.some(c=>c.id===profile?.client_id||c.email===user.email)) return json(route,200,false);
      if(profile){profile.role='coach'; profile.client_id=null;}
      else db.profiles.push({id:uid,role:'coach',display_name:user.email.split('@')[0],client_id:null});
      user.coachInvite=false;
      return json(route,200,true);
    }
    const isTeamHead = () => db.teamHeadEnabled && db.users.some(u=>u.id===uidFrom(req)&&u.email===coachEmail.toLowerCase()) && profileOf(uidFrom(req))?.role==='coach';
    if (path === '/rest/v1/rpc/pf_head_coach') return json(route,200,!!isTeamHead());
    if (path === '/rest/v1/rpc/pf_manage_trainer') {
      if(!isTeamHead()) return json(route,403,{message:'Head coach only'});
      const args=JSON.parse(req.postData()||'{}');
      const u=db.users.find(u=>u.email===String(args.p_email||'').trim().toLowerCase());
      if(args.p_action!=='invite'||!u||!u.confirmed||profileOf(u.id)?.role!=='removed_coach'||db.clients.some(c=>c.coach_id===u.id||c.email===u.email)) return json(route,409,{message:'Invitation conflict'});
      u.coachInvite=true;
      return json(route,200,true);
    }
    if (path === '/rest/v1/rpc/pf_coach_team_directory') {
      if(!isTeamHead()) return json(route,403,{message:'Head coach only'});
      return json(route,200,db.profiles.filter(p=>['coach','archived_coach','removed_coach'].includes(p.role)).map(p=>{
        const u=db.users.find(u=>u.id===p.id);
        if(p.role==='removed_coach'&&u.coachInvite) return {email:u.email,coach_id:null,display_name:p.display_name,verified:!!u.confirmed,existing_invitation:true,team_role:'pending',is_head:false,clients:[],templates:[]};
        return {email:u.email,coach_id:p.id,display_name:p.display_name,verified:!!u.confirmed,existing_invitation:false,team_role:p.role,is_head:u.email===coachEmail.toLowerCase(),clients:db.clients.filter(c=>c.coach_id===p.id).map(c=>({id:c.id,name:c.data.name})),templates:db.program_templates.filter(t=>t.owner_id===p.id).map(t=>({id:t.id,name:t.data.name,scope:t.data.scope,day_count:t.data.days.length}))};
      }));
    }
    if (path === '/rest/v1/rpc/pf_manage_team_coach') {
      if(!isTeamHead()) return json(route,403,{message:'Head coach only'});
      const args=JSON.parse(req.postData()||'{}'), p=profileOf(args.p_coach_id);
      if(!p) return json(route,409,{message:'Coach not found'});
      if(args.p_action==='rename') p.display_name=args.p_display_name;
      else if(p.id===uidFrom(req)) return json(route,403,{message:'Head protected'});
      else if(args.p_action==='restore') { if(p.role!=='archived_coach') return json(route,409,{message:'Only archived coaches can be restored'}); p.role='coach'; }
      else if(db.clients.some(c=>c.coach_id===p.id)) return json(route,409,{message:'Transfer clients first'});
      else p.role=args.p_action==='archive'?'archived_coach':'removed_coach';
      return json(route,200,true);
    }
    if (path === '/rest/v1/rpc/pf_list_client_coach_access') {
      if (!isTeamHead()) return json(route, 403, { code: '42501' });
      const args = req.method() === 'GET' ? { p_client: url.searchParams.get('p_client') } : JSON.parse(req.postData() || '{}');
      const client = db.clients.find(c => c.id === args.p_client);
      if (!client) return json(route, 403, { code: '42501' });
      return json(route, 200, db.profiles.filter(p => p.role === 'coach' && db.users.some(u => u.id === p.id && u.confirmed)).map(p => {
        const assignment = (db.assignments || []).find(a => a.client_id === client.id && a.coach_id === p.id && !a.revoked_at);
        return {
          id: p.id,
          role: client.coach_id === p.id ? 'primary' : (assignment ? assignment.assignment_role : null),
          label: p.display_name || db.users.find(u => u.id === p.id).email
        };
      }));
    }
    if (path === '/rest/v1/rpc/pf_set_client_coach_access') {
      if (!isTeamHead()) return json(route, 403, { code: '42501' });
      const args = JSON.parse(req.postData() || '{}');
      const client = db.clients.find(c => c.id === args.p_client);
      const coach = profileOf(args.p_coach);
      if (!client || !coach || coach.role !== 'coach' || !db.users.some(u => u.id === coach.id && u.confirmed) || args.p_coach === client.coach_id
          || (args.p_role !== null && !['contributing', 'delivering'].includes(args.p_role))) {
        return json(route, 403, { code: '42501' });
      }
      const current = (db.assignments || []).find(a => a.client_id === client.id && a.coach_id === args.p_coach && !a.revoked_at);
      const prior = current ? current.assignment_role : null;
      if (prior === args.p_role) return json(route, 200, null);
      if (prior !== (args.p_expected ?? null)) return json(route, 409, { code: '40001', message: 'Coach access changed. Refresh first.' });
      if (args.p_role === null) {
        if (current) current.revoked_at = new Date().toISOString();
      } else if (current) {
        current.assignment_role = args.p_role;
      } else {
        db.assignments = db.assignments || [];
        db.assignments.push({ coach_id: args.p_coach, client_id: client.id, assignment_role: args.p_role, revoked_at: null });
      }
      broadcast('clients', 'UPDATE', client);
      return json(route, 200, null);
    }
    if (path === '/rest/v1/rpc/pf_transfer_team_client') {
      if(!isTeamHead()) return json(route,403,{message:'Head coach only'});
      const args=JSON.parse(req.postData()||'{}'), c=db.clients.find(c=>c.id===args.p_client_id&&c.coach_id===args.p_expected_coach_id);
      if(!c||profileOf(args.p_new_coach_id)?.role!=='coach') return json(route,409,{message:'Assignment changed'});
      const priorOwner=c.coach_id;
      c.coach_id=args.p_new_coach_id; c.updated_at=new Date().toISOString();
      db.assignments = (db.assignments || []).filter(a => !(a.client_id === c.id && a.coach_id === priorOwner));
      const next = (db.assignments || []).find(a => a.client_id === c.id && a.coach_id === args.p_new_coach_id);
      if (next) { next.assignment_role = 'primary'; next.revoked_at = null; }
      else { db.assignments = db.assignments || []; db.assignments.push({ coach_id: args.p_new_coach_id, client_id: c.id, assignment_role: 'primary', revoked_at: null }); }
      broadcast('clients', 'UPDATE', c);
      return json(route,200,true);
    }
    // The atomic coach batch RPC exists in every deployed schema, so the mock
    // must answer it always, not only for the organization fixture: a
    // multi-row coach write (a week copy replace, a template apply) would
    // otherwise hit an unmocked 404 and hold records that production saves.
    // Mirror the SQL contract (phase1_coach_acceptance.sql): an
    // order-insensitive data match acknowledges an identical retry, a matching
    // expected_version authorizes the CAS update, a null version stays
    // insert-only behind the (client_id, date) uniqueness, and any refusal
    // leaves every row unchanged.
    if (path === '/rest/v1/rpc/save_coach_workout_batch') {
      const prof = profileOf(uidFrom(req));
      const batch = JSON.parse(req.postData() || '{}').p_changes;
      const stagedInserts = [];
      const stagedUpdates = [];
      const identical = [];
      for (const { expected_version, ...row } of batch) {
        if (prof?.role !== 'coach' || !canManageClient(prof, db.clients.find(client => client.id === row.client_id))) {
          return json(route, 403, { code: '42501' });
        }
        const found = db.workouts.find(existing => existing.id === row.id);
        if (found) {
          if (found.client_id !== row.client_id) return json(route, 409, { code: '40001' });
          if (stableJson(found.data) === stableJson(row.data) && found.date === row.date) {
            // A retry after a lost response must acknowledge an identical write.
            identical.push({ workout_id: found.id, updated_version: found.updated_at });
            continue;
          }
          if (expected_version == null || found.updated_at !== expected_version) {
            return json(route, 409, { code: '40001' });
          }
          if ([...db.workouts, ...stagedInserts].some(existing =>
              existing.id !== found.id && existing.client_id === row.client_id && existing.date === row.date)) {
            return json(route, 409, { code: '23505' });
          }
          stagedUpdates.push({ found, row });
          continue;
        }
        if (expected_version || [...db.workouts, ...stagedInserts].some(existing => existing.client_id === row.client_id && existing.date === row.date))
          return json(route, 409, { code: '23505' });
        stagedInserts.push(row);
      }
      const now = new Date().toISOString();
      const ack = [...identical];
      for (const { found, row } of stagedUpdates) {
        Object.assign(found, { data: row.data, date: row.date, updated_at: now });
        broadcast('workouts', 'UPDATE', found);
        ack.push({ workout_id: found.id, updated_version: now });
      }
      for (const row of stagedInserts) {
        const created = { ...row, updated_at: now };
        db.workouts.push(created);
        broadcast('workouts', 'INSERT', created);
        ack.push({ workout_id: created.id, updated_version: now });
      }
      return json(route, 200, ack);
    }
    if (path === '/rest/v1/rpc/pf_move_workouts_between_clients') {
      const prof = profileOf(uidFrom(req));
      const args = JSON.parse(req.postData() || '{}');
      const deny = (status, code, message) => json(route, status, { code, message });
      const source = db.clients.find((client) => client.id === args.p_source_client);
      const destination = db.clients.find((client) => client.id === args.p_destination_client);
      const moves = Array.isArray(args.p_moves) ? args.p_moves : null;
      if (prof?.role !== 'coach' || !canManageClient(prof, source) || !canManageClient(prof, destination)) {
        return deny(403, '42501', 'Client unavailable');
      }
      if (!source || !destination || source.id === destination.id ||
          !args.p_source_version || !args.p_destination_version ||
          !moves || moves.length < 1 || moves.length > 100) {
        return deny(400, '22023', 'Invalid cross-client workout move');
      }
      if (String(source.updated_at) !== String(args.p_source_version) ||
          String(destination.updated_at) !== String(args.p_destination_version)) {
        return deny(409, 'PT409', 'Client changed. Refresh first.');
      }
      if (db.groupMoveHook === 'deny') return deny(403, '42501', 'Client unavailable');
      if (db.groupMoveHook === 'stale-client') {
        source.updated_at = new Date().toISOString();
        broadcast('clients', 'UPDATE', source);
        return deny(409, 'PT409', 'Client changed. Refresh first.');
      }
      if (moves.some((move) => !move || typeof move !== 'object' || typeof move.id !== 'string' || !move.id ||
          !/^\d{4}-\d{2}-\d{2}$/.test(String(move.source_date)) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(String(move.target_date)) ||
          typeof move.expected_version !== 'string')) {
        return deny(400, '22023', 'Invalid cross-client workout move');
      }
      const seenIds = new Set(), seenSources = new Set(), seenTargets = new Set();
      if (moves.some((move) => {
        if (seenIds.has(move.id) || seenSources.has(move.source_date) || seenTargets.has(move.target_date)) return true;
        seenIds.add(move.id); seenSources.add(move.source_date); seenTargets.add(move.target_date);
        return false;
      })) return deny(400, '22023', 'Invalid cross-client workout move');
      if (db.groupMoveHook === 'fill-destination') {
        const last = moves[moves.length - 1];
        const competitorId = 'concurrent-' + crypto.randomUUID();
        const competitor = {
          id: competitorId, client_id: destination.id, date: last.target_date,
          data: { id: competitorId, date: last.target_date, title: 'Concurrent session', focus: '', blocks: [], status: 'planned' },
          updated_at: new Date().toISOString()
        };
        db.workouts.push(competitor);
        broadcast('workouts', 'INSERT', competitor);
        return deny(409, '23505', 'Destination day occupied');
      }
      const sorted = [...moves].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (db.groupMoveHook === 'second-row-fail' && sorted.length > 1) {
        const row = db.workouts.find((entry) => entry.id === sorted[1].id);
        if (row) {
          row.updated_at = new Date(Date.parse(row.updated_at || 0) + 1000).toISOString();
          broadcast('workouts', 'UPDATE', row);
        }
        return deny(409, 'PT409', 'Workout changed. Refresh first.');
      }
      const planned = [];
      for (const move of sorted) {
        const row = db.workouts.find((entry) => entry.id === move.id);
        if (!row || row.data?.id !== move.id) return deny(409, 'PT409', 'Workout changed. Refresh first.');
        const already = row.client_id === destination.id && row.date === move.target_date &&
          row.data?.date === move.target_date;
        if (!already && !(row.client_id === source.id && row.date === move.source_date &&
            row.updated_at === move.expected_version)) {
          return deny(409, 'PT409', 'Workout changed. Refresh first.');
        }
        if (workoutHasRecordedResults(row.data)) return deny(409, 'PT409', 'Workout has recorded results');
        if (db.workouts.some((other) => other.id !== row.id &&
            other.client_id === destination.id && other.date === move.target_date)) {
          return deny(409, '23505', 'Destination day occupied');
        }
        planned.push({ row, move, already });
      }
      if (db.groupMoveHook === 'drop-before-commit') return route.abort('failed');
      const oldStamps = planned.filter((entry) => !entry.already)
        .map((entry) => Date.parse(entry.row.updated_at || '') || 0);
      const stamp = new Date(Math.max(Date.now(), ...oldStamps.map((value) => value + 1))).toISOString();
      const ack = [];
      for (const entry of planned) {
        if (!entry.already) {
          entry.row.client_id = destination.id;
          entry.row.date = entry.move.target_date;
          entry.row.data = { ...entry.row.data, date: entry.move.target_date };
          entry.row.updated_at = stamp;
          broadcast('workouts', 'UPDATE', entry.row);
        }
        ack.push({ workout_id: entry.row.id, updated_version: entry.row.updated_at });
      }
      if (db.groupMoveHook === 'drop-after-commit-read-fail') db.failWorkoutReads = true;
      if (db.groupMoveHook === 'drop-after-commit' || db.groupMoveHook === 'drop-after-commit-read-fail') {
        return route.abort('failed');
      }
      if (db.groupMoveHook === 'delay-after-commit') {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
          return await json(route, 200, ack);
        } catch {
          return undefined;
        }
      }
      return json(route, 200, ack);
    }
    if (path === '/rest/v1/rpc/save_workout_results_secure') {
      const prof = profileOf(uidFrom(req)); const x = JSON.parse(req.postData() || '{}');
      const row = db.workouts.find(w => w.id === x.p_workout_id && w.client_id === x.p_client_id);
      const allowed = prof?.role === 'client'
        ? prof.client_id === x.p_client_id
        : prof?.role === 'coach' && mayReadClient(prof, db.clients.find(c => c.id === x.p_client_id));
      if (!prof || !allowed || !row) return json(route, 403, { code: '42501', message: 'Own workout only' });
      if (row.updated_at !== x.p_expected_version) return json(route, 409, { code: '40001', message: 'VERSION_CONFLICT' });
      const r = x.p_results;
      if (Object.keys(r).some(k => !['status','blocks','completedAt','sessionRpe','clientFeedback'].includes(k))) return json(route, 403, { code: '42501', message: 'Result fields only' });
      if (r.blocks.length !== row.data.blocks.length || r.blocks.some(b => !row.data.blocks.some(o => o.id === b.id))) return json(route, 403, { code: '42501', message: 'Block mismatch' });
      row.data = { ...row.data, ...r, blocks: row.data.blocks.map(b => ({ ...b, ...r.blocks.find(x => x.id === b.id) })) };
      row.updated_at = new Date().toISOString(); broadcast('workouts', 'UPDATE', row);
      return json(route, 200, [{ updated_version: row.updated_at }]);
    }
    if (path === '/rest/v1/rpc/pf_save_food_entry') {
      const prof = profileOf(uidFrom(req)); const x = JSON.parse(req.postData() || '{}');
      if (!prof || prof.role !== 'client' || prof.client_id !== x.p_client_id) return json(route, 403, { code: '42501', message: 'Own meal only' });
      let row = db.food_entries.find(r => r.client_id === x.p_client_id && r.idempotency_key === x.p_key);
      if (!row) { row = { id: crypto.randomUUID(), client_id: x.p_client_id, idempotency_key: x.p_key }; db.food_entries.push(row); }
      Object.assign(row, { date: x.p_date, description: x.p_description, status: x.p_status });
      db.food_items = db.food_items.filter(i => i.entry_id !== row.id);
      db.food_items.push(...x.p_items.map(i => ({ ...i, id:crypto.randomUUID(), entry_id: row.id, client_id: row.client_id })));
      return json(route, 200, row.id);
    }
    // ---------------- REST ----------------
    m = path.match(/^\/rest\/v1\/(\w+)$/);
    if (m) {
      const table = m[1];
      const rows = db[table];
      if (!rows) return json(route, 404, { message: 'no table' });
      const uid = uidFrom(req);
      if (!uid) return json(route, 200, []); // anon: RLS returns nothing
      const prof = profileOf(uid);

      if (method === 'GET') {
        if (table === 'workouts' && db.failWorkoutReads) return json(route, 503, { message: 'Simulated workout read failure' });
        if (table === 'coach_notes_secure' && (url.searchParams.get('select') || '').split(',').includes('revision')) {
          return json(route, 400, { code: '42703', message: 'Legacy notes have no revision column' });
        }
        let out = rows.filter((r) => canRead(prof, table, r) && matches(r, url.searchParams));
        // Emulate keyset pagination and the real PostgREST count/row cap on roster reads.
        if (['clients','workouts','food_entries','food_items'].includes(table) && url.searchParams.get('order')==='id.asc') {
          out = out.filter(r => !url.searchParams.get('id')?.startsWith('gt.') ||
            String(r.id) > url.searchParams.get('id').slice(3));
          out.sort((a,b) => String(a.id)<String(b.id)?-1:String(a.id)>String(b.id)?1:0);
          const total=out.length;
          const limit=Math.min(1000,Number(url.searchParams.get('limit')||1000));
          const page=out.slice(0,limit);
          if ((req.headers()['prefer']||'').includes('count=exact')) {
            return route.fulfill({status:200,headers:{...cors,'content-type':'application/json','content-range':page.length?'0-'+(page.length-1)+'/'+total:'*/'+total},body:JSON.stringify(page)});
          }
          return json(route,200,page);
        }
        if ((req.headers()['accept'] || '').includes('vnd.pgrst.object')) {
          return out.length ? json(route, 200, out[0]) : json(route, 406, { code: 'PGRST116', message: 'no rows' });
        }
        return json(route, 200, out);
      }
      if (method === 'POST') {
        if (table === 'coach_notes_secure' && db.failNextCoachNoteWrite) {
          db.failNextCoachNoteWrite = false;
          return json(route, 503, { message: 'Simulated note failure' });
        }
        if (table === 'exercises' && db.failNextExerciseWrite) { db.failNextExerciseWrite = false; return json(route, 503, { message: 'Simulated write failure' }); }
        const body = JSON.parse(req.postData() || '[]');
        const arr = Array.isArray(body) ? body : [body];
        for (const r of arr) {
          if (table === 'coach_messages') { r.id ??= crypto.randomUUID(); r.created_at ??= new Date().toISOString(); if (r.from_coach !== (prof?.role === 'coach')) return json(route, 403, { code: '42501', message: 'Sender mismatch' }); }
          if (table === 'exercises') {
            const existing = rows.find(e => e.id === r.id);
            if (existing?.owner_id && existing.owner_id !== prof?.id)
              return json(route, 403, { code: '42501', message: 'Exercise belongs to another coach' });
            if (r.owner_id && r.owner_id !== prof?.id)
              return json(route, 403, { code: '42501', message: 'Cannot assign exercise to another coach' });
          }
          if (!canWrite(prof, table, r)) return json(route, 403, { code: '42501', message: `new row violates row-level security policy for table "${table}"` });
          if (table === 'clients' && r.email && rows.some(existing => existing.id !== r.id &&
              existing.email?.toLowerCase() === r.email.toLowerCase())) {
            return json(route, 409, { code: '23505', message: 'Client email unique constraint' });
          }
          if (table === 'clients' && prof.role !== 'coach') {
            // Real database: INSERT ... ON CONFLICT also checks the INSERT policy (coach only), so a client can never POST here.
            return json(route, 403, { code: '42501', message: 'new row violates row-level security policy for table "clients"' });
          }
          if (table === 'workouts') {
            if (!db.clients.some((c) => c.id === r.client_id)) return json(route, 409, { code: '23503', message: 'foreign key' });
            if (rows.some((x) => x.id !== r.id && x.client_id === r.client_id && x.date === r.date)) {
              return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint "workouts_client_id_date_key"' });
            }
          }
        }
        for (const r of arr) {
          const i = rows.findIndex((x) => x.id === r.id);
          const row = { ...(i >= 0 ? rows[i] : {}), ...r, updated_at: new Date().toISOString() };
          if (table === 'clients' && i < 0) row.coach_id = prof.id;
          if (table === 'program_templates' && i < 0) row.owner_id = prof.id;
          if (table === 'exercises' && i < 0) row.owner_id = prof.id;
          if (i >= 0) rows[i] = row;
          else rows.push(row);
          if (table === 'clients' && row.email) {
            db.users.filter((u) => u.email === row.email.toLowerCase()).forEach(linkUser);
          }
          broadcast(table, i >= 0 ? 'UPDATE' : 'INSERT', row);
        }
        if ((req.headers()['prefer'] || '').includes('return=representation')) return json(route, 201, (req.headers()['accept'] || '').includes('vnd.pgrst.object') ? rows.find(x => x.id === arr[0].id) : arr.map(r => rows.find(x => x.id === r.id)));
        return route.fulfill({ status: 201, headers: cors, body: '' });
      }
      if (method === 'PATCH') {
        const patch = JSON.parse(req.postData() || '{}');
        const hit = rows.filter((r) => matches(r, url.searchParams) && canRead(prof, table, r) && (table === 'coach_messages' ? r.from_coach !== (prof.role === 'coach') : canWrite(prof, table, r)));
        if (table === 'exercises' && patch.owner_id && patch.owner_id !== prof?.id)
          return json(route, 403, { code: '42501', message: 'Exercise ownership cannot be changed' });
        const crossClientMove = table === 'workouts' && hit.length === 1 &&
          patch.client_id && patch.client_id !== hit[0].client_id && String(hit[0].id).startsWith('atom-');
        if (crossClientMove && db.workoutMoveHook === 'fill-destination') {
          const competitorId = 'concurrent-' + crypto.randomUUID();
          const competitor = {
            id: competitorId, client_id: patch.client_id, date: patch.date,
            data: { id: competitorId, date: patch.date, title: 'Concurrent session', focus: '', blocks: [], status: 'planned' },
            updated_at: new Date().toISOString()
          };
          rows.push(competitor);
          broadcast('workouts', 'INSERT', competitor);
          return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint "workouts_client_id_date_key"' });
        }
        if (crossClientMove && db.workoutMoveHook === 'deny') {
          return json(route, 403, { code: '42501', message: 'new row violates row-level security policy for table "workouts"' });
        }
        for (const r of hit) {
          if (table === 'clients' && prof.role === 'client' && patch.data) {
            const allowed = ['photoUrl','nutrition','manualRecords'];
            if ([...new Set([...Object.keys(r.data), ...Object.keys(patch.data)])].some(k => !allowed.includes(k) && JSON.stringify(r.data[k]) !== JSON.stringify(patch.data[k]))) return json(route, 403, { code: '42501', message: 'Coach-owned data' });
          }
          if (table === 'clients' && prof.role !== 'coach' && 'email' in patch && (patch.email || '') !== (r.email || '')) {
            return json(route, 400, { message: "Only the coach can change a client's email" });
          }
          if (table === 'workouts' && patch.client_id && patch.client_id !== r.client_id) {
            const next = { ...r, ...patch };
            if (!db.clients.some((c) => c.id === next.client_id)) return json(route, 409, { code: '23503', message: 'foreign key' });
            if (!canWrite(prof, table, next)) return json(route, 403, { code: '42501', message: 'new row violates row-level security policy for table "workouts"' });
            if (rows.some((x) => x.id !== r.id && x.client_id === next.client_id && x.date === next.date)) {
              return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint "workouts_client_id_date_key"' });
            }
          }
          Object.assign(r, patch, { updated_at: new Date().toISOString() });
          broadcast(table, 'UPDATE', r);
        }
        if (crossClientMove && db.workoutMoveHook === 'drop-after-commit') {
          return route.abort('failed');
        }
        if ((req.headers()['prefer'] || '').includes('return=representation')) return json(route, 200, hit);
        return route.fulfill({ status: 204, headers: cors });
      }
      if (method === 'DELETE') {
        if (!prof || prof.role !== 'coach') return route.fulfill({ status: 204, headers: cors }); // RLS: silently nothing
        const deleted = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], url.searchParams) && canRead(prof, table, rows[i]) && canWrite(prof, table, rows[i])) {
            const [gone] = rows.splice(i, 1); deleted.push(gone);
            if (table === 'clients') db.workouts = db.workouts.filter((w) => w.client_id !== gone.id);
            broadcast(table, 'DELETE', { id: gone.id }, gone);
          }
        }
        if ((req.headers()['prefer'] || '').includes('return=representation')) return json(route, 200, deleted);
        return route.fulfill({ status: 204, headers: cors });
      }
    }
    return json(route, 404, { message: 'unmocked ' + path });
  }

  /* ---------------- Realtime (Phoenix vsn 2.0.0: [join_ref, ref, topic, event, payload]) ---------------- */
  const sockets = new Set();
  function broadcast(table, type, record, fullOld) {
    for (const s of sockets) {
      const prof = profileOf(s.uid);
      for (const sub of s.subs) {
        const b = sub.bindings.find((x) => x.table === table);
        if (!b) continue;
        if (type !== 'DELETE' && !canRead(prof, table, record)) continue;
        if (type === 'DELETE' && fullOld && !canRead(prof, table, fullOld)) continue;
        const columns = Object.keys(record).map((name) => ({ name, type: name === 'data' ? 'jsonb' : 'text' }));
        const data =
          type === 'DELETE'
            ? { type, schema: 'public', table, commit_timestamp: new Date().toISOString(), errors: null, columns, old_record: record }
            : { type, schema: 'public', table, commit_timestamp: new Date().toISOString(), errors: null, columns, record };
        s.ws.send(JSON.stringify([sub.joinRef, null, sub.topic, 'postgres_changes', { ids: [b.id], data }]));
        realtimeLog.push(`${type} ${table} -> ${prof ? prof.role : '?'}`);
      }
    }
  }
  function wsHandler(ws) {
    const s = { ws, uid: null, subs: [] };
    sockets.add(s);
    ws.onClose(() => sockets.delete(s));
    ws.onMessage((raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      const [joinRef, ref, topic, event, payload] = msg;
      const reply = (response) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]));
      if (topic === 'phoenix' && event === 'heartbeat') return reply({});
      if (event === 'access_token') {
        const mm = String(payload.access_token || '').match(/tok-(.+)$/);
        if (mm) s.uid = mm[1];
        return;
      }
      if (event === 'phx_join') {
        const mm = String(payload.access_token || '').match(/tok-(.+)$/);
        if (mm) s.uid = mm[1];
        const pc = (payload.config && payload.config.postgres_changes) || [];
        const bindings = pc.map((f, i) => ({ id: 1000 + i + s.subs.length * 10, event: f.event, schema: f.schema, table: f.table, filter: f.filter }));
        s.subs.push({ joinRef, topic, bindings });
        reply({ postgres_changes: bindings });
        ws.send(JSON.stringify([joinRef, null, topic, 'system', { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: topic.replace('realtime:', '') }]));
        return;
      }
      if (event === 'phx_leave') {
        s.subs = s.subs.filter((x) => x.topic !== topic);
        return reply({});
      }
    });
  }

  return { db, log, handler, wsHandler, broadcast, realtimeLog };
};
