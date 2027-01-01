// Cross-client GROUP move journey on synthetic accounts against the in-memory API.
// Built with VITE_CROSS_CLIENT_MOVE_RPC=true so the UI exercises the additive
// RPC path only (never independent per-row PATCH writes). Chromium and WebKit
// both run this suite; it never touches production, real data or real mail.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const createMock = require('./mock-supabase.cjs');
const { trackRequests, settle } = require('./cloud-boundaries.cjs');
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
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}
function mondayOf(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const dow = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - dow);
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

const GROUP_MESSAGES = {
  stale: 'A selected workout or client changed on another device. Nothing moved. Reload and try again.',
  occupied: 'One destination day already has a workout. Nothing moved.',
  forbidden: 'You do not have permission to move these workouts or add them to that client. Nothing moved.',
  network: 'The move was not saved. Nothing moved.',
  ambiguous: 'Connection lost before the move was confirmed. Reload to check whether it moved.'
};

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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw Error('Timed out waiting for ' + label);
  };
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mock = createMock({ coachEmail: 'coach@example.com' });
    const today = localToday();
    const thisMonday = mondayOf(today);
    const sourceDates = [0, 1, 2].map((offset) => shiftISO(thisMonday, offset));
    const targetMonday = (weeks) => shiftISO(thisMonday, 7 * weeks);
    const coach = { id: 'gm-coach', email: 'coach@example.com', password: 'gm-coach-pass' };
    mock.db.users.push({
      id: coach.id, email: coach.email, password: coach.password, confirmed: true,
      meta: { display_name: 'Coach' }
    });
    mock.db.profiles.push({ id: coach.id, role: 'coach', display_name: 'Coach', client_id: null });

    const clientProfile = (id, name) => {
      const profile = {
        ...createClientProfile({ name, email: `${id}@example.invalid`, phaseNumber: 1, phaseName: 'Reposition' }),
        id
      };
      profile.assessments = id.endsWith('-src')
        ? [{ id: `assessment-${id}`, date: today, week: 0, inBody: profile.inBody, rom: profile.rom,
            priTests: [], gaitPosture: [], strengthTests: [], videos: [], clips: [],
            notes: { weight: `Assessment marker ${id}` } }]
        : [];
      return profile;
    };
    const addClient = (id, name, assessments = []) => {
      const profile = clientProfile(id, name);
      profile.assessments = assessments;
      const { workouts, ...data } = profile;
      mock.db.clients.push({
        id, email: data.email, data, coach_id: coach.id, organization_id: 'gm-org',
        updated_at: new Date().toISOString()
      });
    };
    const block = (id) => ({
      id, exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
      loadKg: 24, restSec: 90, notes: 'Keep tempo',
      loggedSets: [{ setNumber: 1, kg: null, reps: null, completed: false }]
    });
    const workoutData = (id, date, title) => ({
      id, date, title, focus: 'Strength', coachNotes: 'Prescription note', durationMin: 40,
      status: 'planned', blocks: [block(`${id}-b`)]
    });
    const addWorkout = (id, clientId, date, title = `Plan ${id}`) => {
      mock.db.workouts.push({
        id, client_id: clientId, date, updated_at: '2020-01-01T00:00:00.000Z',
        data: workoutData(id, date, title)
      });
    };

    const pairs = {};
    for (const [key, label] of [
      ['success', 'Success'],
      ['fail', 'Failure'],
      ['stale', 'Stale'],
      ['ambiguous', 'Ambiguous'],
      ['drop', 'Lost Response'],
      ['sudden', 'Sudden Exit']
    ]) {
      const sourceId = `gm-${key}-src`;
      const targetId = `gm-${key}-dst`;
      pairs[key] = {
        sourceId, targetId,
        sourceName: `${label} Source`, targetName: `${label} Target`
      };
      addClient(sourceId, `${label} Source`, clientProfile(sourceId, `${label} Source`).assessments);
      addClient(targetId, `${label} Target`, []);
      addWorkout(`${key}-mon`, sourceId, sourceDates[0], `${label} Mon Plan`);
      addWorkout(`${key}-tue`, sourceId, sourceDates[1], `${label} Tue Plan`);
    }
    addWorkout('success-stay', pairs.success.sourceId, sourceDates[2], 'Success Stay Plan');
    mock.db.coach_notes_secure.push(
      { id: 'gm-private-note', client_id: pairs.success.sourceId, date: sourceDates[0],
        text: 'Private coach note marker', shared: false, pinned: false, author_id: coach.id, authored_at: new Date().toISOString() },
      { id: 'gm-shared-note', client_id: pairs.success.sourceId, date: sourceDates[0],
        text: 'Shared coach note marker', shared: true, pinned: false, author_id: coach.id, authored_at: new Date().toISOString() }
    );
    mock.db.coach_messages.push(
      { id: 'gm-message', client_id: pairs.success.sourceId, from_coach: true,
        body: 'Private message marker', created_at: new Date().toISOString() }
    );
    const notesBefore = JSON.stringify(mock.db.coach_notes_secure);
    const messagesBefore = JSON.stringify(mock.db.coach_messages);
    const clientDataBefore = JSON.stringify(mock.db.clients.map((client) => [client.id, client.data]));

    const open = async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
      trackRequests(context);
      await context.route('https://mock.supabase.co/**', mock.handler);
      await context.routeWebSocket(/wss:\/\/mock\.supabase\.co\/.*/, mock.wsHandler);
      const page = await context.newPage();
      page.errors = [];
      page.on('pageerror', (error) => page.errors.push(error.message));
      await page.goto(origin);
      return page;
    };
    const signIn = async (page) => {
      await page.getByRole('tab', { name: 'I’m the coach' }).click();
      await page.getByLabel('Email', { exact: true }).fill(coach.email);
      await page.getByLabel('Password', { exact: true }).fill(coach.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
    };
    const openBuilder = async (page, name) => {
      const row = page.locator('section[aria-label="Client list"]').getByText(name, { exact: true }).first();
      await row.waitFor();
      await row.dblclick();
      await page.getByRole('heading', { name: 'Workout Builder' }).waitFor();
    };
    const showWeek = async (page, monday) => {
      for (let step = 0; step < 8; step += 1) {
        if (await page.locator(`[data-day-date="${monday}"]`).count()) return;
        await page.getByRole('button', { name: 'Next week', exact: true }).click();
      }
      throw Error(`Week ${monday} never appeared`);
    };
    const selectTwo = async (page) => {
      await page.getByRole('button', { name: /^Select Mon / }).click();
      await page.getByRole('button', { name: /^Select Tue / }).click();
      await page.getByRole('toolbar', { name: 'Workout selection actions' })
        .getByText('2 selected', { exact: true }).waitFor();
    };
    const openMoveDialog = async (page, pair, targetWeek) => {
      await selectTwo(page);
      const toolbar = page.getByRole('toolbar', { name: 'Workout selection actions' });
      await toolbar.getByRole('button', { name: 'Move selected' }).click();
      const dialog = page.getByRole('dialog', { name: 'Move selected workouts' });
      await dialog.waitFor();
      await dialog.getByLabel('Target client').selectOption({ label: pair.targetName });
      await dialog.getByLabel('Target week').fill(targetWeek);
      await dialog.getByRole('list', { name: 'Move preview' })
        .getByText('Will move', { exact: true }).first().waitFor();
      return { dialog, toolbar };
    };
    const resetAttempt = async (dialog, toolbar) => {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await toolbar.getByRole('button', { name: 'Clear' }).click();
      await poll(() => pageToolbarGone(toolbar), 'selection cleared').catch(() => {});
    };
    const pageToolbarGone = async (toolbar) => await toolbar.count() === 0;
    const attemptLog = (start) => mock.log.slice(start);
    const workoutWrites = (entries) => entries.filter((entry) =>
      /^(?:PATCH|POST|DELETE) \/rest\/v1\/workouts/.test(entry) ||
      entry.startsWith('POST /rest/v1/rpc/save_coach_workout_batch'));
    const rpcCalls = (entries) => entries.filter((entry) =>
      entry.startsWith('POST /rest/v1/rpc/pf_move_workouts_between_clients'));

    const page = await open();
    await signIn(page);

    /* ---------------- success, readback and repeated request ---------------- */
    await openBuilder(page, pairs.success.sourceName);
    await showWeek(page, thisMonday);
    const successDialogInfo = await openMoveDialog(page, pairs.success, targetMonday(1));
    ok(await successDialogInfo.dialog.getByText(`Will move 2 workouts to ${pairs.success.targetName}.`, { exact: true }).isVisible() &&
      await successDialogInfo.dialog.getByRole('list', { name: 'Move preview' })
        .getByText('Will move', { exact: true }).count() === 2 &&
      await successDialogInfo.dialog.getByText('Cross-client moves keep the workout ID and never overwrite an occupied day.', { exact: false }).isVisible(),
      'group move: the gated dialog previews two cross-client moves with the ID-preserving rule');
    const successClientVersions = {
      source: mock.db.clients.find((client) => client.id === pairs.success.sourceId).updated_at,
      destination: mock.db.clients.find((client) => client.id === pairs.success.targetId).updated_at
    };
    const successMoves = ['mon', 'tue'].map((day, index) => {
      const id = `success-${day}`;
      const source = mock.db.workouts.find((row) => row.id === id);
      return {
        id, source_date: source.date, target_date: shiftISO(targetMonday(1), index),
        expected_version: source.updated_at
      };
    });
    const successLogStart = mock.log.length;
    await successDialogInfo.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await page.getByText(`Moved 2 to ${pairs.success.targetName}.`, { exact: true }).waitFor({ timeout: 10000 });
    await page.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
    ok(rpcCalls(attemptLog(successLogStart)).length === 1 &&
      workoutWrites(attemptLog(successLogStart)).length === 0 &&
      !attemptLog(successLogStart).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')),
      'group move: exactly one atomic RPC call, never independent workout PATCHes');
    const successMovedMon = mock.db.workouts.find((row) => row.id === 'success-mon');
    const successMovedTue = mock.db.workouts.find((row) => row.id === 'success-tue');
    ok(successMovedMon?.client_id === pairs.success.targetId &&
      successMovedMon?.date === shiftISO(targetMonday(1), 0) &&
      successMovedMon?.data?.id === 'success-mon' &&
      successMovedMon?.data?.date === shiftISO(targetMonday(1), 0) &&
      successMovedMon?.data?.title === 'Success Mon Plan' &&
      successMovedMon?.data?.blocks?.[0]?.id === 'success-mon-b' &&
      successMovedTue?.client_id === pairs.success.targetId &&
      successMovedTue?.date === shiftISO(targetMonday(1), 1) &&
      successMovedTue?.data?.title === 'Success Tue Plan' &&
      !mock.db.workouts.some((row) => row.client_id === pairs.success.sourceId && row.id.startsWith('success-mon')) &&
      !mock.db.workouts.some((row) => row.client_id === pairs.success.sourceId && row.id === 'success-tue') &&
      mock.db.workouts.filter((row) => row.id === 'success-mon').length === 1 &&
      mock.db.workouts.filter((row) => row.id === 'success-tue').length === 1 &&
      mock.db.workouts.some((row) => row.id === 'success-stay' && row.client_id === pairs.success.sourceId),
      'group move: all rows move in one batch with IDs, data, dates and versions updated, and no duplicate or orphan');
    const repeat = await page.evaluate(async ({ payload, token }) => {
      const response = await fetch('https://mock.supabase.co/rest/v1/rpc/pf_move_workouts_between_clients', {
        method: 'POST',
        headers: {
          apikey: 'anon', authorization: 'Bearer tok-' + token, 'content-type': 'application/json'
        },
        body: JSON.stringify(payload)
      });
      return { status: response.status, body: await response.json() };
    }, {
      token: coach.id,
      payload: {
        p_source_client: pairs.success.sourceId,
        p_destination_client: pairs.success.targetId,
        p_source_version: successClientVersions.source,
        p_destination_version: successClientVersions.destination,
        p_moves: successMoves
      }
    });
    ok(repeat.status === 200 && Array.isArray(repeat.body) && repeat.body.length === 2 &&
      repeat.body.every((entry) => mock.db.workouts.find((row) => row.id === entry.workout_id)?.updated_at === entry.updated_version) &&
      mock.db.workouts.filter((row) => row.id === 'success-mon').length === 1 &&
      mock.db.workouts.filter((row) => row.id === 'success-tue').length === 1,
      'group move: an exact repeated request is idempotent and returns the same server versions');

    /* ---------------- failure scenarios (no partial writes) ---------------- */
    await openBuilder(page, pairs.fail.sourceName);
    await showWeek(page, thisMonday);
    const failDialog1 = await openMoveDialog(page, pairs.fail, targetMonday(10));
    const failLog1 = mock.log.length;
    mock.db.groupMoveHook = 'fill-destination';
    await failDialog1.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await failDialog1.dialog.getByText(GROUP_MESSAGES.occupied, { exact: true }).waitFor({ timeout: 5000 });
    ok(rpcCalls(attemptLog(failLog1)).length === 1 &&
      !attemptLog(failLog1).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')) &&
      mock.db.workouts.find((row) => row.id === 'fail-mon')?.client_id === pairs.fail.sourceId &&
      mock.db.workouts.find((row) => row.id === 'fail-tue')?.client_id === pairs.fail.sourceId &&
      mock.db.workouts.filter((row) => row.client_id === pairs.fail.targetId && row.date === shiftISO(targetMonday(10), 1)).length === 1 &&
      mock.db.workouts.filter((row) => row.client_id === pairs.fail.targetId && row.date === shiftISO(targetMonday(10), 0)).length === 0 &&
      await page.locator(`[data-day-date="${sourceDates[0]}"]`).getByText('Failure Mon Plan', { exact: true }).isVisible(),
      'group move: concurrent destination fill rejects the whole batch with no partial local or server move');
    mock.db.groupMoveHook = null;
    await resetAttempt(failDialog1.dialog, failDialog1.toolbar);

    const failDialog2 = await openMoveDialog(page, pairs.fail, targetMonday(11));
    mock.db.groupMoveHook = 'deny';
    await failDialog2.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await failDialog2.dialog.getByText(GROUP_MESSAGES.forbidden, { exact: true }).waitFor({ timeout: 5000 });
    ok(mock.db.workouts.find((row) => row.id === 'fail-mon')?.client_id === pairs.fail.sourceId &&
      mock.db.workouts.find((row) => row.id === 'fail-tue')?.client_id === pairs.fail.sourceId &&
      !mock.db.workouts.some((row) => row.client_id === pairs.fail.targetId && row.date === shiftISO(targetMonday(11), 0)),
      'group move: revoked permission between preview and confirm moves nothing');
    mock.db.groupMoveHook = null;
    await resetAttempt(failDialog2.dialog, failDialog2.toolbar);

    const failDialog3 = await openMoveDialog(page, pairs.fail, targetMonday(12));
    const failLog3 = mock.log.length;
    mock.db.groupMoveHook = 'drop-before-commit';
    await failDialog3.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await failDialog3.dialog.getByText(GROUP_MESSAGES.network, { exact: true }).waitFor({ timeout: 5000 });
    ok(mock.db.workouts.find((row) => row.id === 'fail-mon')?.client_id === pairs.fail.sourceId &&
      mock.db.workouts.find((row) => row.id === 'fail-tue')?.client_id === pairs.fail.sourceId &&
      !mock.db.workouts.some((row) => row.client_id === pairs.fail.targetId && row.date.startsWith(shiftISO(targetMonday(12), 0))) &&
      !attemptLog(failLog3).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')),
      'group move: a network drop before commit reports nothing moved and writes no partial rows');
    mock.db.groupMoveHook = null;
    await resetAttempt(failDialog3.dialog, failDialog3.toolbar);

    const failDialog4 = await openMoveDialog(page, pairs.fail, targetMonday(13));
    mock.db.groupMoveHook = 'second-row-fail';
    await failDialog4.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await failDialog4.dialog.getByText(GROUP_MESSAGES.stale, { exact: true }).waitFor({ timeout: 5000 });
    ok(mock.db.workouts.find((row) => row.id === 'fail-mon')?.client_id === pairs.fail.sourceId &&
      mock.db.workouts.find((row) => row.id === 'fail-tue')?.client_id === pairs.fail.sourceId &&
      !mock.db.workouts.some((row) => row.client_id === pairs.fail.targetId && row.date === shiftISO(targetMonday(13), 0)) &&
      !mock.db.workouts.some((row) => row.client_id === pairs.fail.targetId && row.date === shiftISO(targetMonday(13), 1)),
      'group move: failure on the second row rolls back the first row completely');
    mock.db.groupMoveHook = null;
    await resetAttempt(failDialog4.dialog, failDialog4.toolbar);

    // Stale client version on its own pair.
    const stalePage = await open();
    await signIn(stalePage);
    await openBuilder(stalePage, pairs.stale.sourceName);
    await showWeek(stalePage, thisMonday);
    const staleDialog = await openMoveDialog(stalePage, pairs.stale, targetMonday(1));
    mock.db.groupMoveHook = 'stale-client';
    await staleDialog.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await staleDialog.dialog.getByText(GROUP_MESSAGES.stale, { exact: true }).waitFor({ timeout: 5000 });
    ok(mock.db.workouts.find((row) => row.id === 'stale-mon')?.client_id === pairs.stale.sourceId &&
      mock.db.workouts.find((row) => row.id === 'stale-tue')?.client_id === pairs.stale.sourceId &&
      !mock.db.workouts.some((row) => row.client_id === pairs.stale.targetId),
      'group move: a changed source client version refuses the batch and moves nothing');
    mock.db.groupMoveHook = null;
    await resetAttempt(staleDialog.dialog, staleDialog.toolbar);
    stalePage.errors.forEach((error) => page.errors.push(error));
    await settle(stalePage.context());
    await stalePage.close();

    /* ---------------- lost response with readback, ambiguous, sudden exit ---------------- */
    const dropPage = await open();
    await signIn(dropPage);
    await openBuilder(dropPage, pairs.drop.sourceName);
    await showWeek(dropPage, thisMonday);
    const dropDialog = await openMoveDialog(dropPage, pairs.drop, targetMonday(1));
    const dropLog = mock.log.length;
    mock.db.groupMoveHook = 'drop-after-commit';
    await dropDialog.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await dropPage.getByText(`Moved 2 to ${pairs.drop.targetName}.`, { exact: true }).waitFor({ timeout: 10000 });
    await dropPage.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
    mock.db.groupMoveHook = null;
    const dropMon = mock.db.workouts.find((row) => row.id === 'drop-mon');
    const dropTue = mock.db.workouts.find((row) => row.id === 'drop-tue');
    ok(dropMon?.client_id === pairs.drop.targetId && dropMon?.date === shiftISO(targetMonday(1), 0) &&
      dropMon?.data?.title === 'Lost Response Mon Plan' && dropMon?.data?.id === 'drop-mon' &&
      dropTue?.client_id === pairs.drop.targetId && dropTue?.date === shiftISO(targetMonday(1), 1) &&
      dropTue?.data?.title === 'Lost Response Tue Plan' &&
      mock.db.workouts.filter((row) => row.id === 'drop-mon').length === 1 &&
      mock.db.workouts.filter((row) => row.id === 'drop-tue').length === 1 &&
      rpcCalls(attemptLog(dropLog)).length === 1 &&
      attemptLog(dropLog).some((entry) => entry.startsWith('GET /rest/v1/workouts')) &&
      !attemptLog(dropLog).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')),
      'group move: a response lost after commit is confirmed by exact readback with no duplicate or PATCH');
    dropPage.errors.forEach((error) => page.errors.push(error));
    await settle(dropPage.context());
    await dropPage.close();

    const ambiguousPage = await open();
    await signIn(ambiguousPage);
    await openBuilder(ambiguousPage, pairs.ambiguous.sourceName);
    await showWeek(ambiguousPage, thisMonday);
    const ambiguousDialog = await openMoveDialog(ambiguousPage, pairs.ambiguous, targetMonday(1));
    mock.db.groupMoveHook = 'drop-after-commit-read-fail';
    await ambiguousDialog.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await ambiguousDialog.dialog.getByText(GROUP_MESSAGES.ambiguous, { exact: true }).waitFor({ timeout: 10000 });
    ok(mock.db.workouts.find((row) => row.id === 'ambiguous-mon')?.client_id === pairs.ambiguous.targetId &&
      mock.db.workouts.find((row) => row.id === 'ambiguous-tue')?.client_id === pairs.ambiguous.targetId &&
      mock.db.workouts.filter((row) => row.id === 'ambiguous-mon').length === 1 &&
      mock.db.workouts.filter((row) => row.id === 'ambiguous-tue').length === 1,
      'group move: lost response with failed readback stays unconfirmed and never claims success');
    mock.db.groupMoveHook = null;
    mock.db.failWorkoutReads = false;
    ambiguousPage.errors.forEach((error) => page.errors.push(error));
    await settle(ambiguousPage.context());
    await ambiguousPage.close();

    const suddenPage = await open();
    await signIn(suddenPage);
    await openBuilder(suddenPage, pairs.sudden.sourceName);
    await showWeek(suddenPage, thisMonday);
    const suddenDialog = await openMoveDialog(suddenPage, pairs.sudden, targetMonday(1));
    mock.db.groupMoveHook = 'delay-after-commit';
    await suddenDialog.dialog.getByRole('button', { name: 'Confirm move' }).click();
    await poll(() => mock.db.workouts.find((row) => row.id === 'sudden-mon')?.client_id === pairs.sudden.targetId &&
      mock.db.workouts.find((row) => row.id === 'sudden-tue')?.client_id === pairs.sudden.targetId,
    'server commit before sudden page close');
    page.errors.push(...suddenPage.errors);
    await suddenPage.close();
    await suddenPage.context().close();
    mock.db.groupMoveHook = null;
    ok(mock.db.workouts.filter((row) => row.id === 'sudden-mon').length === 1 &&
      mock.db.workouts.filter((row) => row.id === 'sudden-tue').length === 1 &&
      mock.db.workouts.filter((row) => row.client_id === pairs.sudden.targetId).length === 2 &&
      !mock.db.workouts.some((row) => row.client_id === pairs.sudden.sourceId),
      'group move: closing the page after server commit leaves one complete set of moved rows, no duplicate or orphan');

    /* ---------------- fresh two-session readback and private-record isolation ---------------- */
    const freshTarget = await open();
    await signIn(freshTarget);
    await openBuilder(freshTarget, pairs.success.targetName);
    await showWeek(freshTarget, targetMonday(1));
    const freshSource = await open();
    await signIn(freshSource);
    await openBuilder(freshSource, pairs.success.sourceName);
    await showWeek(freshSource, thisMonday);
    ok(await freshTarget.locator(`[data-day-date="${shiftISO(targetMonday(1), 0)}"]`).getByText('Success Mon Plan', { exact: true }).isVisible() &&
      await freshTarget.locator(`[data-day-date="${shiftISO(targetMonday(1), 1)}"]`).getByText('Success Tue Plan', { exact: true }).isVisible() &&
      await freshSource.locator(`[data-day-date="${sourceDates[0]}"]`).getByText('No workout planned', { exact: true }).isVisible() &&
      await freshSource.locator(`[data-day-date="${sourceDates[1]}"]`).getByText('No workout planned', { exact: true }).isVisible() &&
      await freshSource.locator(`[data-day-date="${sourceDates[2]}"]`).getByText('Success Stay Plan', { exact: true }).isVisible(),
      'group move: two fresh sessions read both moved workouts from the target and none from the source');

    const freshAmbiguousTarget = await open();
    await signIn(freshAmbiguousTarget);
    await openBuilder(freshAmbiguousTarget, pairs.ambiguous.targetName);
    await showWeek(freshAmbiguousTarget, targetMonday(1));
    ok(await freshAmbiguousTarget.locator(`[data-day-date="${shiftISO(targetMonday(1), 0)}"]`).getByText('Ambiguous Mon Plan', { exact: true }).isVisible() &&
      await freshAmbiguousTarget.locator(`[data-day-date="${shiftISO(targetMonday(1), 1)}"]`).getByText('Ambiguous Tue Plan', { exact: true }).isVisible(),
      'group move: a fresh session confirms the server truth after an ambiguous response');

    ok(JSON.stringify(mock.db.coach_notes_secure) === notesBefore &&
      JSON.stringify(mock.db.coach_messages) === messagesBefore &&
      JSON.stringify(mock.db.clients.map((client) => [client.id, client.data])) === clientDataBefore,
      'group move: private coach notes, assessment data and coach_messages stay unchanged');
    const movedRowsText = JSON.stringify(mock.db.workouts.filter((row) =>
      row.client_id === pairs.success.targetId || row.client_id === pairs.drop.targetId));
    ok(!movedRowsText.includes('Private coach note marker') &&
      !movedRowsText.includes('Assessment marker') &&
      !movedRowsText.includes('Private message marker'),
      'group move: no private note, assessment or message is copied into moved workout data');

    page.errors.forEach((error) => failures.push('page error: ' + error));
    freshTarget.errors.forEach((error) => failures.push('fresh target page error: ' + error));
    freshSource.errors.forEach((error) => failures.push('fresh source page error: ' + error));
    freshAmbiguousTarget.errors.forEach((error) => failures.push('fresh ambiguous page error: ' + error));
    await Promise.all([
      settle(freshTarget.context()), settle(freshSource.context()), settle(freshAmbiguousTarget.context())
    ]);
    await freshTarget.close();
    await freshSource.close();
    await freshAmbiguousTarget.close();
    await settle(page.context());
    await page.close();
    ok(failures.length === 0, 'no page errors or failed assertions');
    console.log(failures.length ? `\n${failures.length} FAILED` : '\nALL PASSED');
    await browser.close();
    server.close();
    process.exit(failures.length ? 1 : 0);
  } catch (error) {
    console.error(error);
    await browser.close().catch(() => {});
    server.close();
    process.exit(1);
  }
})();
