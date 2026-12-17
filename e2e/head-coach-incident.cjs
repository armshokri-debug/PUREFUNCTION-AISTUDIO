// Browser acceptance on synthetic accounts; real role and atomicity checks are in the SQL fixture.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const createMock = require('./mock-supabase.cjs');
const { createClientProfile } = require('../src/lib/clients.ts');
const { blankWorkout, todayISO } = require('../src/lib/workouts.ts');
const clientRow = ({ workouts, ...data }) => ({ id: data.id, email: data.email, data });
const workoutRow = (client_id, data) => ({ client_id, id: data.id, date: data.date, data });

(async () => {
  const root = path.resolve(process.argv[2]);
  const server = http.createServer((request, response) => {
    const file = path.join(root, new URL(request.url, 'http://localhost').pathname);
    const resource = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(root, 'index.html');
    response.writeHead(200, { 'content-type': ({ '.js': 'text/javascript', '.css': 'text/css' })[path.extname(resource)] ?? 'text/html' });
    response.end(fs.readFileSync(resource));
  });
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mock = createMock();
    const head = { id: 'head', email: 'coach@example.com', role: 'coach' };
    const trainer = { id: 'trainer', email: 'trainer@example.test', role: 'coach' };
    const client = { id: 'member', email: 'canonical@example.test', role: 'client', clientId: 'canonical' };
    for (const account of [head, trainer, client]) {
      mock.db.users.push({ ...account, confirmed: true, password: 'synthetic-password' });
      mock.db.profiles.push({ id: account.id, role: account.role, client_id: account.clientId ?? null });
    }
    mock.db.teamHeadEnabled = true;
    mock.db.orgOwners = { team: head.id };
    const canonical = { ...createClientProfile({ name: 'Canonical Athlete', email: client.email, phaseNumber: 1, phaseName: 'Reposition' }), id: 'canonical' };
    mock.db.clients.push({ ...clientRow(canonical), coach_id: head.id, organization_id: 'team', updated_at: new Date().toISOString() });
    const workout = { ...blankWorkout(todayISO()), id: 'unsaved-workout', title: 'Recovered synthetic plan' };
    const duplicate = { ...canonical, id: 'shadow', name: 'Duplicate Athlete' };
    const draft = { userId: trainer.id, version: 1, savedAt: Date.now(),
      clients: [{ id: duplicate.id, row: JSON.stringify(clientRow(duplicate)) }],
      workouts: [{ id: workout.id, clientId: duplicate.id, row: JSON.stringify(workoutRow(duplicate.id, workout)) }] };

    let denyRecoveryReadback = false;
    const open = async (account, pending) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      await context.route('https://mock.supabase.co/**', async route => {
        const req = route.request();
        const url = new URL(req.url());
        if (denyRecoveryReadback && account.id === trainer.id && req.method() === 'GET' &&
            url.pathname === '/rest/v1/workouts' && url.searchParams.get('id')?.startsWith('in.')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: '[]',
            headers: { 'access-control-allow-origin': origin } });
        }
        if (req.method() === 'POST' && url.pathname === '/rest/v1/rpc/pf_workout_coach_labels') {
          const args = JSON.parse(req.postData() || '{}');
          const visible = args.p_client === canonical.id &&
            mock.db.workouts.some(row => row.id === workout.id && row.client_id === canonical.id) &&
            args.p_workouts?.includes(workout.id) &&
            (account.id !== trainer.id || mock.db.clients[0].coach_id === trainer.id);
          const name = account.role === 'client' ? 'Alex' : 'Alex Coach';
          return route.fulfill({status:200,contentType:'application/json',
            headers:{'access-control-allow-origin':origin},body:JSON.stringify(visible
              ? [{id:workout.id,createdBy:name,updatedBy:name,completedBy:null}] : [])});
        }
        return mock.handler(route);
      });
      await context.routeWebSocket(/wss:\/\/mock\.supabase\.co\/.*/, mock.wsHandler);
      await context.addInitScript(({ user, pending }) => {
        localStorage.setItem('sb-mock-auth-token', JSON.stringify({
          access_token: 'tok-' + user.id, refresh_token: 'ref-' + user.id,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          user: { id: user.id, email: user.email, app_metadata: {}, user_metadata: {}, aud: 'authenticated' }
        }));
        if (pending) localStorage.setItem('pf.cloud.pending.v1.' + user.id, JSON.stringify(pending));
      }, { user: account, pending });
      const page = await context.newPage();
      page.on('dialog', dialog => dialog.accept());
      await page.goto(origin);
      return page;
    };
    const mentor = await open(head);
    const coach = await open(trainer, draft);
    const athlete = await open(client);
    const roster = page => page.getByRole('region', { name: 'Client list' });
    await roster(mentor).getByText('Canonical Athlete', { exact: true }).first().waitFor();
    await coach.getByRole('button', { name: 'Restore unsaved changes' }).click();
    await coach.getByText(/record already uses the same identity or email/).waitFor();
    assert.equal(mock.db.clients.length, 1);
    assert.equal(mock.db.workouts.length, 0);
    const button = coach.getByRole('button', { name: 'Recover planned workouts to existing client' });
    if (process.env.PF_INCIDENT_BASELINE === '1') {
      assert.equal(await button.count(), 0, 'baseline lacks a safe recovery action for the held create');
    } else {
      await button.click();
      await coach.getByText(/must give this trainer access/).waitFor();
    }
    assert.equal(mock.db.workouts.length, 0);

    await mentor.getByRole('button', { name: 'Coaches', exact: true }).click();
    const team = mentor.getByRole('region', { name: 'Coach team' });
    const headRow = team.locator('li').filter({ hasText: head.email });
    await headRow.getByRole('button', { name: /clients · .* templates/ }).click();
    await headRow.getByRole('button', { name: 'Transfer', exact: true }).click();
    await team.getByLabel('Destination coach').selectOption(trainer.id);
    await team.getByRole('button', { name: 'Confirm transfer', exact: true }).click();
    await team.getByText(/Client transferred/).waitFor();
    await mentor.getByRole('button', { name: 'Clients', exact: true }).click();
    if (process.env.PF_INCIDENT_BASELINE === '1') {
      assert.equal(await roster(mentor).getByText('Canonical Athlete', { exact: true }).count(), 0,
        'baseline drops a still-authorized client after transferring them');
      assert.equal(mock.db.workouts.length, 0);
      console.log('REPRODUCED: duplicate shadow, unsaved workout, and incorrect Head Coach roster eviction');
      return;
    }
    await roster(mentor).getByText('Canonical Athlete', { exact: true }).first().waitFor();

    const occupied = { ...workoutRow(canonical.id, { ...workout, id: 'occupied' }), updated_at: new Date().toISOString() };
    mock.db.workouts.push(occupied);
    await button.click();
    await coach.getByText(/Recovery was not confirmed/).waitFor();
    assert.deepEqual(mock.db.workouts, [occupied]);
    // Only remove the synthetic conflict to exercise the free-date recovery path.
    mock.db.workouts.pop();
    // A successful RPC without visible readback must keep the recovery draft.
    denyRecoveryReadback = true;
    await button.click();
    await coach.getByText(/Recovery was not confirmed by a scoped read/).waitFor();
    assert.equal(mock.db.workouts.length, 1);
    assert.equal(await button.count(), 1);
    denyRecoveryReadback = false;
    // The retry is insert-only and idempotent: no duplicate row is created.
    await button.click();
    await coach.getByText('Planned workouts recovered to the existing client.').waitFor();
    assert.equal(mock.db.clients.length, 1);
    assert.equal(mock.db.workouts.length, 1);
    assert.equal(mock.db.workouts[0].id, workout.id);
    assert.equal(mock.db.workouts[0].client_id, canonical.id);
    assert.equal(mock.db.clients[0].coach_id, trainer.id);
    await athlete.getByText(workout.title, { exact: true }).first().waitFor();
    await athlete.getByText('Workout created by Alex', { exact: true }).first().waitFor();
    await roster(mentor).getByText('Canonical Athlete', { exact: true }).first().dblclick();
    await mentor.getByText(workout.title, { exact: true }).first().waitFor();
    await mentor.getByText('Workout created by Alex Coach', { exact: true }).first().waitFor();
    console.log('PASS: draft survives duplicate and occupied date, authorized trainer recovers, Head Coach and Client see canonical workout');
  } finally { await browser.close(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
