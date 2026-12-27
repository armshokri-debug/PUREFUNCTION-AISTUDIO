// Shared-client access journey on synthetic accounts against the in-memory API.
// Chromium and WebKit both run this suite; it never touches production.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const createMock = require('./mock-supabase.cjs');
const { trackRequests, reloadSettled, settle } = require('./cloud-boundaries.cjs');
const { createClientProfile } = require('../src/lib/clients.ts');

const engine = process.env.PF_BROWSER === 'webkit' ? webkit : chromium;

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function shiftISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  date.setDate(date.getDate() + days);
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

function clientRow({ workouts, ...data }) {
  return { id: data.id, email: data.email, data };
}

function workoutRow(clientId, data) {
  return { id: data.id, client_id: clientId, date: data.date, data, updated_at: new Date().toISOString() };
}

(async () => {
  const root = path.resolve(process.argv[2]);
  const server = http.createServer((request, response) => {
    const file = path.join(root, new URL(request.url, 'http://localhost').pathname);
    const resource = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(root, 'index.html');
    response.writeHead(200, {
      'content-type': ({ '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' })[path.extname(resource)] ?? 'text/html',
      'cache-control': 'no-store'
    });
    response.end(fs.readFileSync(resource));
  });
  const browser = await engine.launch(engine === chromium && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  const failures = [];
  const ok = (condition, message) => {
    if (!condition) failures.push(message);
    console.log((condition ? 'PASS: ' : 'FAIL: ') + message);
  };
  const poll = async (check, label, timeout = 10_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Timed out waiting for ' + label);
  };
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mock = createMock({ coachEmail: 'coach@example.com' });
    mock.db.teamHeadEnabled = true;
    mock.db.privateNoteBoundary = true;
    mock.db.trainerLibraryEnabled = true;
    const today = localToday();
    const head = { id: 'w03-head', email: 'coach@example.com', role: 'coach', display: 'Head Coach' };
    const sharedCoach = { id: 'w03-shared', email: 'shared.coach@example.test', role: 'coach', display: 'Shared Coach' };
    const deliveryCoach = { id: 'w03-delivery', email: 'delivery.coach@example.test', role: 'coach', display: 'Delivery Coach' };
    const outsiderCoach = { id: 'w03-outsider', email: 'outsider.coach@example.test', role: 'coach', display: 'Outsider Coach' };
    const athleteUser = { id: 'w03-athlete', email: 'shared.athlete@example.test', role: 'client', clientId: 'client-shared' };
    for (const account of [head, sharedCoach, deliveryCoach, outsiderCoach, athleteUser]) {
      mock.db.users.push({ id: account.id, email: account.email, password: account.id + '-pass', confirmed: true, meta: { display_name: account.display } });
      mock.db.profiles.push({ id: account.id, role: account.role, display_name: account.display, client_id: account.clientId ?? null });
    }
    const sharedProfile = {
      ...createClientProfile({ name: 'Shared Athlete', email: 'shared.athlete@example.test', phaseNumber: 1, phaseName: 'Reposition' }),
      id: 'client-shared'
    };
    sharedProfile.assessments = [{
      id: 'as-shared', date: today, week: 0,
      inBody: sharedProfile.inBody, rom: sharedProfile.rom,
      priTests: [], gaitPosture: [], strengthTests: [], videos: [], clips: [],
      notes: { weight: 'Shared assessment marker' }
    }];
    const outsiderProfile = {
      ...createClientProfile({ name: 'Outsider Athlete', email: 'outsider.athlete@example.test', phaseNumber: 1, phaseName: 'Reposition' }),
      id: 'client-outsider'
    };
    outsiderProfile.assessments = [{
      id: 'as-outsider', date: today, week: 0,
      inBody: outsiderProfile.inBody, rom: outsiderProfile.rom,
      priTests: [], gaitPosture: [], strengthTests: [], videos: [], clips: [],
      notes: { weight: 'Outsider assessment marker' }
    }];
    mock.db.clients.push(
      { ...clientRow(sharedProfile), coach_id: head.id, updated_at: new Date().toISOString() },
      { ...clientRow(outsiderProfile), coach_id: outsiderCoach.id, updated_at: new Date().toISOString() }
    );
    const workout = {
      id: 'shared-workout', date: today, title: 'Shared Session', focus: '', status: 'planned',
      blocks: [{
        id: 'shared-block', exerciseId: 'goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
        loadKg: 20, restSec: 90, notes: '', loggedSets: [], pain: false
      }]
    };
    mock.db.workouts.push(workoutRow('client-shared', workout));
    mock.db.coach_notes_secure.push(
      { id: 'shared-note', client_id: 'client-shared', date: today, text: 'Shared team note', shared: true, pinned: false, author_id: head.id, authored_at: new Date().toISOString() },
      { id: 'private-note', client_id: 'client-shared', date: today, text: 'Primary private note', shared: false, pinned: false, author_id: head.id, authored_at: new Date().toISOString() }
    );
    mock.db.coach_messages.push(
      { id: 'shared-message', client_id: 'client-shared', from_coach: true, body: 'Shared thread message', created_at: new Date().toISOString() },
      { id: 'outsider-message', client_id: 'client-outsider', from_coach: true, body: 'Outsider thread message', created_at: new Date().toISOString() }
    );
    mock.db.trainingContexts = { 'client-shared': { data: { goals: [], limitations: [] }, version: 0 } };
    mock.db.program_templates.push({
      id: 'w03-program', owner_id: sharedCoach.id, version: 1, program_number: 1, updated_at: new Date().toISOString(),
      data: {
        id: 'w03-program', name: 'Shared Starter', scope: 'program', createdAt: new Date().toISOString(),
        days: [{
          offset: 0,
          workout: {
            id: 'program-workout', date: today, title: 'Assigned Program Session', focus: 'Strength', status: 'planned',
            blocks: [{
              id: 'program-block', exerciseId: 'goblet-squat', name: 'Goblet Squat', sets: 2, reps: '8-10',
              loadKg: 16, restSec: 60, notes: 'Program note', loggedSets: [], pain: false
            }]
          }
        }],
        library: { category: 'Strength', goal: 'Shared test program', status: 'ready', duration: { value: 1, unit: 'weeks' }, sessionsPerWeek: 1 }
      }
    });

    const open = async (viewport) => {
      const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
      trackRequests(context);
      await context.route('https://mock.supabase.co/**', mock.handler);
      await context.routeWebSocket(/wss:\/\/mock\.supabase\.co\/.*/, mock.wsHandler);
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', error => page.errors.push(error.message));
      page.on('dialog', dialog => dialog.accept());
      await page.goto(origin);
      return page;
    };
    const signIn = async (page, account) => {
      await page.getByRole('tab', { name: 'I’m the coach' }).click();
      await page.getByLabel('Email', { exact: true }).fill(account.email);
      await page.getByLabel('Password', { exact: true }).fill(account.id + '-pass');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
    };
    const openBuilder = async (page, name, mobile) => {
      const row = page.locator('section[aria-label="Client list"]').getByText(name, { exact: true }).first();
      await row.waitFor();
      if (mobile) {
        await row.click();
        await page.locator('section[aria-label="Selected client details"]').getByRole('button', { name: 'Exercises', exact: true }).click();
      } else {
        await row.dblclick();
      }
      await page.getByRole('heading', { name: 'Workout Builder' }).waitFor();
    };

    const headPage = await open({ width: 1440, height: 900 });
    await signIn(headPage, head);
    await headPage.getByRole('button', { name: 'Coaches', exact: true }).click();
    const team = headPage.getByRole('region', { name: 'Coach team' });
    const headRow = team.locator('li').filter({ hasText: head.email });
    await headRow.getByRole('button', { name: /clients · .* templates/ }).click();
    const sharedLine = headRow.locator('div.space-y-1.border-b').filter({ hasText: 'Shared Athlete' }).first();
    await sharedLine.getByRole('button', { name: 'Shared access', exact: true }).click();
    await headPage.getByLabel('Access for Shared Coach').selectOption('contributing');
    await poll(() => mock.db.assignments.some(a => a.coach_id === sharedCoach.id && a.client_id === 'client-shared' && a.assignment_role === 'contributing' && !a.revoked_at), 'contributing grant');
    await headPage.waitForFunction(() => document.querySelector('select[aria-label="Access for Shared Coach"]')?.value === 'contributing');
    await headPage.getByLabel('Access for Delivery Coach').selectOption('delivering');
    await poll(() => mock.db.assignments.some(a => a.coach_id === deliveryCoach.id && a.client_id === 'client-shared' && a.assignment_role === 'delivering' && !a.revoked_at), 'delivering grant');
    await headPage.waitForFunction(() => document.querySelector('select[aria-label="Access for Delivery Coach"]')?.value === 'delivering');
    ok(mock.db.assignments.filter(a => a.client_id === 'client-shared' && !a.revoked_at).length === 2, 'head coach grants explicit contributing and delivering assignments');

    const contributor = await open({ width: 390, height: 844 });
    await signIn(contributor, sharedCoach);
    const contributorRoster = contributor.locator('section[aria-label="Client list"]');
    await contributorRoster.getByText('Shared Athlete', { exact: true }).first().waitFor();
    ok(await contributorRoster.getByText('Outsider Athlete', { exact: true }).count() === 0, 'contributing coach sees only the explicitly shared roster');
    ok(await contributorRoster.getByText('Active', { exact: true }).count() >= 1, 'joined shared client renders Active instead of Pending');
    await openBuilder(contributor, 'Shared Athlete', true);
    const reps = contributor.getByLabel('Reps', { exact: true }).first();
    await reps.waitFor();
    await reps.fill('12');
    await reps.blur();
    await poll(() => mock.db.workouts.find(row => row.id === 'shared-workout')?.data.blocks[0].reps === '12', 'shared workout plan edit');
    ok(mock.db.workouts.find(row => row.id === 'shared-workout').data.blocks[0].reps === '12', 'contributing coach can update the shared workout prescription');
    ok(await contributor.getByRole('heading', { name: 'Some changes need review', exact: true }).count() === 0, 'shared workout update saves cleanly without a held error');

    // The shared trainer can also create a new workout and assign a ready program.
    await contributor.getByRole('button', { name: 'Next week', exact: true }).click();
    const board = contributor.getByRole('region', { name: 'Weekly workout overview' });
    const emptyDay = board.getByRole('article').filter({ hasText: 'No workout planned' }).first();
    await emptyDay.getByText('No workout planned', { exact: true }).click();
    await contributor.getByRole('button', { name: 'Create workout', exact: true }).click();
    const search = contributor.getByRole('textbox', { name: 'Search exercises or enter a custom exercise name' });
    await search.fill('Shared plan movement');
    await contributor.getByLabel('Quick pattern').selectOption('Core');
    await contributor.getByRole('button', { name: 'Add custom exercise Shared plan movement' }).click();
    await poll(() => mock.db.workouts.some(row => row.client_id === 'client-shared'
      && (row.data.blocks ?? []).some(block => block.name === 'Shared plan movement')), 'shared workout creation');
    const createdWorkout = mock.db.workouts.find(row => row.client_id === 'client-shared'
      && (row.data.blocks ?? []).some(block => block.name === 'Shared plan movement'));
    ok(createdWorkout && createdWorkout.date !== today && createdWorkout.data.status === 'planned'
      && createdWorkout.data.blocks.length === 1,
      'contributing coach creates a new planned workout for the shared client');

    const assignStart = shiftISO(today, 14);
    await contributor.getByRole('button', { name: 'Assign to Client', exact: true }).click();
    const programLibrary = contributor.getByRole('region', { name: 'Trainer Program Library' });
    const programRow = programLibrary.getByRole('button', { name: /PF-001 · Shared Starter/ });
    await programRow.waitFor();
    await programRow.click();
    const assignment = contributor.getByRole('region', { name: 'Assign to client' });
    await assignment.waitFor();
    await assignment.getByLabel('Start date').fill(assignStart);
    await assignment.getByRole('button', { name: 'Preview assignment' }).click();
    await assignment.getByRole('list', { name: 'Scheduled workouts' }).getByRole('listitem').first().waitFor();
    await assignment.getByRole('button', { name: 'Confirm assignment' }).click();
    await assignment.getByText(/1 workouts scheduled/).waitFor();
    await poll(() => mock.db.workouts.some(row => row.client_id === 'client-shared'
      && row.data.programSource?.programId === 'w03-program'), 'shared program assignment');
    const assignedWorkout = mock.db.workouts.find(row => row.client_id === 'client-shared'
      && row.data.programSource?.programId === 'w03-program');
    ok(assignedWorkout?.data.title === 'Assigned Program Session' && assignedWorkout?.data.status === 'planned'
      && assignedWorkout?.data.blocks?.[0]?.id !== 'program-block'
      && assignedWorkout?.data.blocks?.[0]?.loggedSets?.every(set => !set.completed && set.reps === null),
      'contributing coach assigns a ready program as fresh planned workouts');
    ok(mock.db.workouts.find(row => row.id === 'shared-workout')?.data.blocks[0].reps === '12',
      'creating and assigning sessions keeps the existing shared workout intact');

    await contributor.getByRole('button', { name: 'Assessment', exact: true }).first().click();
    await contributor.getByRole('heading', { name: 'Assessments', exact: true }).waitFor();
    ok(await contributor.getByText('No completed assessment yet.').count() === 0,
      'contributing coach can open the shared client assessment history');

    await contributor.getByRole('button', { name: 'Notes', exact: true }).first().click();
    await contributor.getByText('Shared team note', { exact: true }).waitFor();
    ok(await contributor.getByText('Primary private note', { exact: true }).count() === 0, 'contributing coach cannot read the primary coach private note');
    ok(await contributor.getByText('Shared team note', { exact: true }).isVisible(), 'contributing coach can read a shared team note');

    await contributor.locator('nav[aria-label="Coach mobile navigation"]')
      .getByRole('button', { name: 'Messages', exact: true }).click();
    await contributor.getByRole('heading', { name: 'Messages', exact: true }).waitFor();
    const sharedThreadMessage = contributor.getByText('Shared thread message', { exact: true });
    if (!(await sharedThreadMessage.isVisible().catch(() => false))) {
      const openThread = contributor.getByRole('button', { name: /Shared Athlete/ }).first();
      if (await openThread.isVisible().catch(() => false)) await openThread.click();
    }
    await sharedThreadMessage.waitFor();
    ok(await contributor.getByText('Outsider thread message', { exact: true }).count() === 0,
      'contributing coach message thread stays scoped to the shared client');
    const contributorChecks = await contributor.evaluate(async (token) => {
      const headers = { apikey: 'anon', Authorization: 'Bearer tok-' + token, 'Content-Type': 'application/json' };
      const get = async path => (await (await fetch('https://mock.supabase.co/rest/v1/' + path, { headers })).json());
      const clients = await get('clients?id=eq.client-shared');
      const messages = await get('coach_messages?client_id=eq.client-shared');
      const notes = await get('coach_notes_secure?client_id=eq.client-shared');
      return {
        assessment: clients[0]?.data?.assessments?.[0]?.notes?.weight ?? null,
        messages: messages.map(message => message.body).sort(),
        notes: notes.map(note => note.text).sort()
      };
    }, sharedCoach.id);
    ok(contributorChecks.assessment === 'Shared assessment marker'
      && JSON.stringify(contributorChecks.messages) === JSON.stringify(['Shared thread message'])
      && JSON.stringify(contributorChecks.notes) === JSON.stringify(['Shared team note']),
      'contributing coach sees only the shared assessment, message and shared note for that client');
    ok(await contributor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'shared client workspace fits the phone viewport');
    await contributor.locator('nav[aria-label="Coach mobile navigation"]')
      .getByRole('button', { name: 'Clients', exact: true }).click();

    const delivery = await open({ width: 768, height: 1024 });
    await signIn(delivery, deliveryCoach);
    const deliveryRoster = delivery.locator('section[aria-label="Client list"]');
    await deliveryRoster.getByText('Shared Athlete', { exact: true }).first().waitFor();
    ok(await deliveryRoster.getByText('Outsider Athlete', { exact: true }).count() === 0, 'delivering coach sees only the explicitly shared roster');
    const version = mock.db.workouts.find(row => row.id === 'shared-workout').updated_at;
    const result = await delivery.evaluate(async ({ token, clientId, version }) => {
      const response = await fetch('https://mock.supabase.co/rest/v1/rpc/save_workout_results_secure', {
        method: 'POST',
        headers: { apikey: 'anon', Authorization: 'Bearer tok-' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          p_workout_id: 'shared-workout', p_client_id: clientId, p_expected_version: version,
          p_results: {
            status: 'completed',
            blocks: [{ id: 'shared-block', rpe: 8, pain: false, clientNote: null,
              loggedSets: [{ setNumber: 1, kg: 20, reps: 8, completed: true }] }]
          }
        })
      });
      return { status: response.status, body: await response.json() };
    }, { token: deliveryCoach.id, clientId: 'client-shared', version });
    ok(result.status === 200 && Array.isArray(result.body) && Boolean(result.body[0]?.updated_version), 'delivering coach records results through the restricted RPC');
    const afterResult = mock.db.workouts.find(row => row.id === 'shared-workout');
    ok(afterResult.data.status === 'completed' && afterResult.data.blocks[0].reps === '12', 'delivering coach result keeps the contributing coach prescription intact');
    const deliveryChecks = await delivery.evaluate(async (token) => {
      const headers = { apikey: 'anon', Authorization: 'Bearer tok-' + token, 'Content-Type': 'application/json' };
      const get = async path => (await (await fetch('https://mock.supabase.co/rest/v1/' + path, { headers })).json());
      const clients = await get('clients?id=eq.client-shared');
      const notes = await get('coach_notes_secure?client_id=eq.client-shared');
      const messages = await get('coach_messages?client_id=eq.client-shared');
      return {
        assessment: clients[0]?.data?.assessments?.[0]?.notes?.weight ?? null,
        notes: notes.map(note => note.text).sort(),
        messages: messages.length
      };
    }, deliveryCoach.id);
    ok(deliveryChecks.assessment === 'Shared assessment marker'
      && deliveryChecks.notes.includes('Primary private note') && deliveryChecks.messages === 0,
      'delivering role keeps the documented assessment/private-note visibility and no coach message thread');

    const outsider = await open({ width: 390, height: 844 });
    await signIn(outsider, outsiderCoach);
    const outsiderRoster = outsider.locator('section[aria-label="Client list"]');
    await outsiderRoster.getByText('Outsider Athlete', { exact: true }).first().waitFor();
    ok(await outsiderRoster.getByText('Shared Athlete', { exact: true }).count() === 0, 'unrelated coach does not see the shared client');
    const outsiderChecks = await outsider.evaluate(async (token) => {
      const headers = { apikey: 'anon', Authorization: 'Bearer tok-' + token, 'Content-Type': 'application/json' };
      const get = async path => (await (await fetch('https://mock.supabase.co/rest/v1/' + path, { headers })).json()).length;
      return {
        clients: await get('clients?id=eq.client-shared'),
        workouts: await get('workouts?client_id=eq.client-shared'),
        notes: await get('coach_notes_secure?client_id=eq.client-shared'),
        messages: await get('coach_messages?client_id=eq.client-shared'),
        ownMessages: await get('coach_messages?client_id=eq.client-outsider')
      };
    }, outsiderCoach.id);
    ok(outsiderChecks.clients === 0 && outsiderChecks.workouts === 0 && outsiderChecks.notes === 0
      && outsiderChecks.messages === 0 && outsiderChecks.ownMessages === 1,
      'unrelated coach reads no shared client row, workout, note or message, while own thread remains visible');

    if (!(await headPage.getByLabel('Access for Shared Coach').isVisible().catch(() => false))) {
      await sharedLine.getByRole('button', { name: 'Shared access', exact: true }).click();
    }
    await headPage.getByLabel('Access for Shared Coach').selectOption('');
    await poll(() => mock.db.assignments.some(a => a.coach_id === sharedCoach.id && a.client_id === 'client-shared' && a.revoked_at), 'contributing revocation');
    await reloadSettled(contributor);
    await contributor.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
    ok(await contributor.getByText('Shared Athlete', { exact: true }).count() === 0, 'revoking shared access removes the client after reload');
    await contributor.getByRole('button', { name: 'Add client', exact: true }).first().click();
    await contributor.getByPlaceholder('e.g., Jordan Taylor').fill('Duplicate Attempt');
    await contributor.getByPlaceholder('jordan.taylor@example.com').fill('shared.athlete@example.test');
    await contributor.locator('form').getByRole('button', { name: 'Add client', exact: true }).click();
    await contributor.getByRole('dialog').waitFor({ timeout: 3000 }).catch(() => {});
    const closeInvite = contributor.getByRole('button', { name: 'Close', exact: true }).last();
    if (await closeInvite.isVisible().catch(() => false)) await closeInvite.click();
    await contributor.getByRole('heading', { name: 'Some changes need review', exact: true }).waitFor();
    ok(await contributor.getByText(/Head Coach for Shared access/).count() >= 1, 'duplicate client email explains the Head Coach Shared access path without exposing the other record');
    ok(await contributor.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'duplicate review banner fits the phone viewport');

    const allErrors = [...headPage.errors, ...contributor.errors, ...delivery.errors, ...outsider.errors];
    ok(allErrors.length === 0, 'no page errors across shared-client journeys (' + allErrors.join(' | ') + ')');
    await settle(headPage.context());
    await settle(contributor.context());
    await settle(delivery.context());
    await settle(outsider.context());
    assert.equal(failures.length, 0, 'shared-client journey assertions: ' + failures.join(' | '));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
