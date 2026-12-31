// Cloud end-to-end: coach and client on separate devices against the in-memory Supabase.
// Usage: node e2e/cloud-flow.cjs <dist dir built with VITE_SUPABASE_URL=https://mock.supabase.co> [shots dir]
const { chromium, webkit } = require('playwright');
const engine = process.env.PF_BROWSER === 'webkit' ? webkit : chromium;
const http = require('http');
const fs = require('fs');
const path = require('path');
const { trackRequests, reloadSettled, goOffline, settle } = require('./cloud-boundaries.cjs');
const createMock = require('./mock-supabase.cjs');

const root = process.argv[2];
const shots = process.argv[3];
const PORT = Number(process.env.PF_CLOUD_TEST_PORT ?? 4193);
const srv = http
  .createServer((q, r) => {
    let f = path.join(root, decodeURIComponent(q.url.split('?')[0]));
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[path.extname(f)] || 'application/octet-stream';
    r.writeHead(200, { 'content-type': type });
    r.end(fs.readFileSync(f));
  })
  .listen(PORT);

let failures = 0;
const ok = (c, m) => {
  console.log((c ? 'PASS ' : 'FAIL ') + m);
  if (!c) failures++;
};
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = iso(new Date());

(async () => {
  const mock = createMock({ coachEmail: 'coach@example.com' });
  const b = await engine.launch(engine === chromium && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  const open = async (viewport) => {
    const ctx = await b.newContext({ viewport, serviceWorkers: 'block' });
    trackRequests(ctx);
    await ctx.route('https://mock.supabase.co/**', mock.handler);
    await ctx.routeWebSocket(/wss:\/\/mock\.supabase\.co\/.*/, mock.wsHandler);
    const p = await ctx.newPage();
    p.errors = [];
    p.on('pageerror', (e) => { console.error('page error at request', mock.log.length, e.message); p.errors.push(e.message); });
    await p.goto(`http://localhost:${PORT}/`);
    return p;
  };
  const verify = async (p, email) => {
    const mail = [...mock.db.emails].reverse().find(e => e.kind === 'verify' && e.to === email.toLowerCase());
    if (mail) await p.goto(`http://localhost:${PORT}/?verify=${mail.token}`);
  };
  const signUp = async (p, name, email, pw, who = 'client') => {
    await p.getByRole('tab', { name: who === 'coach' ? 'I’m the coach' : 'I’m a client' }).click();
    await p.getByRole('button', { name: who === 'coach' ? 'Create coach account' : 'Set up your account' }).click();
    if (name) await p.getByLabel('Your name').fill(name);
    await p.getByLabel('Email').fill(email);
    await p.getByLabel('Password').fill(pw);
    const response = p.waitForResponse(r => r.url().endsWith('/functions/v1/sign-up') && r.request().method() === 'POST');
    await p.locator('form button[type=submit]').click();
    await response;
    await verify(p, email);
  };
  const shot = (p, n) => shots && p.screenshot({ path: `${shots}/${n}.png` });
  // Wait for the persisted row, not a fixed delay after a keypress.
  // Keep every subsequent data, ordering and isolation assertion.
  const persistedClient = async (matches) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (mock.db.clients.some(matches)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw Error('Expected client change was not persisted within 10 seconds');
  };
  const waitForSavedWorkout = async (id, field, value) => {
    const stop = Date.now() + 10_000;
    while (Date.now() < stop) {
      if (mock.db.workouts.find(row => row.id === id)?.data.blocks[0][field] === value) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };

  /* ---------------- stranger can't sign up ---------------- */
  const S = await open({ width: 390, height: 844 });
  await S.getByRole('heading', { name: 'Client sign in' }).waitFor();
  ok(true, 'signed-out visitor sees client sign-in by default');
  const entryJs = await S.evaluate(() => performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname.endsWith('.js')).map(e => ({name:new URL(e.name).pathname, bytes:e.decodedBodySize})));
  const entryBytes = entryJs.reduce((sum,e)=>sum+e.bytes,0);
  console.log('PERF cold signed-out JavaScript decoded bytes:',entryBytes,JSON.stringify(entryJs));
  ok(entryBytes > 0 && entryBytes < 650000,'cold sign-in JavaScript stays below 650 kB uncompressed');
  ok(!entryJs.some(e=>/WorkspaceApp|exerciseCatalog/i.test(e.name)),'signed-out route does not fetch workspace or exercise catalog');
  await S.getByRole('tab', { name: 'I’m the coach' }).click();
  ok(await S.getByRole('heading', { name: 'Coach sign in' }).isVisible(), 'separate coach sign-in');
  await signUp(S, 'Eve', 'eve@example.com', 'password123');
  ok(!mock.db.users.some(u => u.email === 'eve@example.com'), 'unknown email cannot create an account');
  await shot(S, 'cloud-signup-blocked');

  /* ---------------- coach ---------------- */
  const C = await open({ width: 1440, height: 900 });
  await signUp(C, 'Armin', 'Coach@Example.com', 'coachpass1', 'coach');
  await C.getByRole('heading', { name: 'Clients' }).waitFor();
  ok(await C.getByText(/No clients yet/).isVisible(), 'new coach starts with an empty roster (no sample data)');
  ok(mock.db.profiles.some((p) => p.role === 'coach'), 'coach profile created for the coach email');
  await shot(C, 'cloud-coach-empty');

  // Invite entry must handle a browser with an existing session, without granting any access.
  await C.goto(`http://localhost:${PORT}/?coach=signup`);
  await C.getByRole('heading',{name:'Coach invitation',exact:true}).waitFor();
  await C.getByRole('button',{name:'Continue current account'}).click();
  await C.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  ok(!new URL(C.url()).searchParams.has('coach'),'existing session can continue without stale invitation parameter');
  const I=await open({width:390,height:844});
  await I.goto(`http://localhost:${PORT}/?coach=signup`);
  await I.getByRole('heading',{name:'Create coach account',exact:true}).waitFor();
  ok(await I.getByLabel('Your name').isVisible(),'direct coach invitation opens coach registration');
  // A legacy generic signup URL must not bypass the emailed password activation.
  const oldId='c0000000-0000-4000-8000-000000000076';
  mock.db.users.push({id:oldId,email:'oldcoach@example.invalid',password:'oldpass123',confirmed:true,coachInvite:true,meta:{display_name:'Existing coach'}});
  mock.db.profiles.push({id:oldId,role:'client',display_name:'Existing coach',client_id:'missing-client'});
  await I.getByRole('button',{name:'Sign in',exact:true}).click();
  await I.getByLabel('Email',{exact:true}).fill('oldcoach@example.invalid');
  await I.getByLabel('Password',{exact:true}).fill('oldpass123');
  await I.getByRole('button',{name:'Sign in',exact:true}).click();
  await I.getByText(/This is a client account/).waitFor();
  ok(mock.db.profiles.find(p=>p.id===oldId).role==='client','legacy generic URL cannot accept a pending coach grant');
  I.errors.forEach(e=>C.errors.push(e));
  await I.context().close();
  // The actual new email route uses the same invite OTP and activation screen as clients.
  const singleNew='c0000000-0000-4000-8000-000000000077';
  mock.db.users.push({id:singleNew,email:'single-new@example.invalid',password:null,confirmed:false,coachInvite:true,meta:{}});
  mock.db.inviteTokens['coach-new-otp']=singleNew;
  const N=await open({width:375,height:812});
  await N.goto(`http://localhost:${PORT}/?invite=coach-new-otp&inviteRole=coach`);
  await N.getByRole('heading',{name:'Accept your invitation'}).waitFor();
  ok(!mock.db.profiles.some(p=>p.id===singleNew),'new coach has no role before activation');
  ok(!new URL(N.url()).searchParams.has('invite'),'coach OTP removed from address');
  await reloadSettled(N);
  await N.getByRole('heading',{name:'Accept your invitation'}).waitFor();
  ok(await N.getByLabel('Invited email',{exact:true}).inputValue()==='single-new@example.invalid'&&await N.getByLabel('Invited email',{exact:true}).evaluate(el=>el.readOnly),'new coach invited email is fixed after refresh');
  ok(await N.getByRole('button',{name:'Create password & continue',exact:true}).isDisabled(),'new coach cannot skip password');
  await N.getByLabel('Create password',{exact:true}).fill('newcoachpass123');
  await N.getByLabel('Confirm password',{exact:true}).fill('newcoachpass123');
  await N.getByRole('button',{name:'Create password & continue',exact:true}).click();
  await N.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  ok(mock.db.profiles.some(p=>p.id===singleNew&&p.role==='coach'),'new coach enters dashboard without a second email');
  ok(await N.getByRole('button',{name:'Coaches',exact:true}).count()===0,'ordinary coach cannot access team management navigation');
  await N.getByRole('button',{name:'Programs',exact:true}).click();
  await N.getByRole('button',{name:'Blank template',exact:true}).waitFor();
  ok(await N.getByRole('button',{name:'Blank template',exact:true}).isEnabled(),'coach without assigned clients can create a standalone template');
  N.errors.forEach(e=>C.errors.push(e));
  await N.context().close();

  const singleOld='c0000000-0000-4000-8000-000000000078';
  mock.db.users.push({id:singleOld,email:'single-old@example.invalid',password:'keep-original-password',confirmed:true,coachInvite:true,meta:{}});
  mock.db.profiles.push({id:singleOld,role:'client',display_name:'Existing coach',client_id:'missing-single-old'});
  mock.db.verificationTokens['coach-existing-otp']=singleOld;
  const X=await open({width:390,height:844});
  await X.goto(`http://localhost:${PORT}/?invite=coach-existing-otp&inviteRole=coach&inviteType=magiclink`);
  await X.getByRole('heading',{name:'Accept your invitation',exact:true}).waitFor();
  ok(await X.getByLabel('Invited email',{exact:true}).inputValue()==='single-old@example.invalid'&&await X.getByLabel('Invited email',{exact:true}).evaluate(el=>el.readOnly),'existing coach invited email cannot be edited');
  ok(await X.getByRole('button',{name:'Create password & continue',exact:true}).isDisabled(),'existing coach cannot skip password');
  await X.getByLabel('Create password',{exact:true}).fill('chosen-coach-password');
  await X.getByLabel('Confirm password',{exact:true}).fill('different-password');
  await X.getByRole('button',{name:'Create password & continue',exact:true}).click();
  await X.getByText('Passwords do not match.',{exact:true}).waitFor();
  ok(mock.db.users.find(u=>u.id===singleOld).password==='keep-original-password'&&mock.db.profiles.find(p=>p.id===singleOld).role==='client','mismatched passwords cannot change account or role');
  await X.getByLabel('Confirm password',{exact:true}).fill('chosen-coach-password');
  await X.getByRole('button',{name:'Create password & continue',exact:true}).click();
  await X.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  ok(mock.db.users.find(u=>u.id===singleOld).password==='chosen-coach-password'&&mock.db.profiles.find(p=>p.id===singleOld).role==='coach','existing coach sets password and retains account identity');
  const L=await open({width:390,height:844});
  await L.getByRole('tab',{name:'I’m the coach'}).click();
  await L.getByLabel('Email',{exact:true}).fill('single-old@example.invalid');
  await L.getByLabel('Password',{exact:true}).fill('keep-original-password');
  await L.getByRole('button',{name:'Sign in',exact:true}).click();
  await L.getByText('Email or password is not correct.',{exact:true}).waitFor();
  await L.getByLabel('Password',{exact:true}).fill('chosen-coach-password');
  await L.getByRole('button',{name:'Sign in',exact:true}).click();
  await L.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  ok(true,'newly selected password works on a fresh device as coach; old password rejected');
  L.errors.forEach(e=>C.errors.push(e));
  await L.context().close();
  X.errors.forEach(e=>C.errors.push(e));
  await X.context().close();

  // add a client
  await C.getByRole('button', { name: 'Add client' }).click();
  // Regression: starting phase guidance follows the coach's chosen phase.
  const startingPhase = C.locator('select').filter({ has: C.locator('option[value="1-Reposition"]') });
  await startingPhase.selectOption('2-Integrate');
  ok(await C.getByText(/Coordinated functional movement/).isVisible(), 'phase 2 shows Integrate guidance during onboarding');
  await startingPhase.selectOption('1-Reposition');
  ok(await C.getByText(/Breathing, positioning and movement control/).isVisible(), 'phase 1 shows Reposition guidance during onboarding');
  await C.getByPlaceholder('e.g., Jordan Taylor').fill('Ryan Lee');
  await C.getByPlaceholder('jordan.taylor@example.com').fill('ryan.typo@example.com');
  await C.locator('form button[type=submit]').click();
  await C.waitForTimeout(800);
  ok(await C.getByText('Not joined yet — send them a secure invitation below.').isVisible(), 'after adding a client the invite sheet opens (no jump to Assessment)');
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  await C.waitForTimeout(800);
  // Dashboard uses the same authorized roster; pending account links open the invite sheet.
  const attention = C.getByRole('region', { name: 'Needs attention', exact: true });
  ok(await attention.getByRole('button',{name:'Toggle needs attention'}).getAttribute('aria-expanded')==='false','attention starts collapsed and does not displace client workspace');
  await attention.getByRole('button',{name:'Toggle needs attention'}).click();
  await attention.getByRole('button', { name: 'Ryan Lee: Account not activated', exact: true }).waitFor();
  ok(await attention.getByRole('button', { name: 'Ryan Lee: Initial assessment needed', exact: true }).isVisible(), 'coach dashboard shows initial assessment and activation needs');
  await attention.getByRole('button', { name: 'Ryan Lee: Account not activated', exact: true }).click();
  ok(await C.getByText('Not joined yet — send them a secure invitation below.').isVisible(), 'dashboard activation action opens the existing invitation sheet');
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  if(!await attention.getByRole('button', { name: 'Ryan Lee: Initial assessment needed', exact: true }).isVisible()) await attention.getByRole('button',{name:'Toggle needs attention'}).click();
  await attention.getByRole('button', { name: 'Ryan Lee: Initial assessment needed', exact: true }).click();
  ok(await C.locator('[data-client-section-tab="assessment"][aria-current="page"]').isVisible(), 'dashboard assessment action opens the selected client assessment');
  await C.getByRole('button', { name: 'All clients' }).click();
  await C.getByRole('region', { name: 'Needs attention', exact: true }).waitFor();
  // Edit Client and Send Invite are clearly separated actions
  ok(await C.getByRole('button', { name: 'Send Invite', exact: true }).isVisible(), 'unjoined never-invited client shows Send Invite');
  await C.getByRole('button', { name: 'Edit Client', exact: true }).click();
  const emailBox = C.locator('input[type=email]');
  await emailBox.fill('Ryan@Example.com');
  await C.getByRole('button', { name: 'Save changes' }).click();
  await persistedClient(c => c.email === 'ryan@example.com');
  const ryanRow = mock.db.clients.find((c) => c.email === 'ryan@example.com');
  ok(!!ryanRow, 'coach corrected the email; saved lower-cased');
  ok(ryanRow && ryanRow.data && ryanRow.data.inBody.weight === 0, 'new client has empty assessment data (no sample numbers)');

  // Send Invite, confirm Resend Invite appears afterwards, and edit reminders in Edit Client
  await C.getByRole('button', { name: 'Send Invite', exact: true }).click();
  await C.getByRole('dialog').getByRole('button', { name: 'Send Invite', exact: true }).click();
  await C.getByText(/Invitation accepted\. Ask your client to check their inbox/).waitFor({ timeout: 5000 });
  ok(mock.db.emails.some((e) => e.kind === 'invite' && e.to === 'ryan@example.com'), 'coach emails the invite in one tap');
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  await C.waitForTimeout(500);
  ok(await C.getByRole('button', { name: 'Resend Invite', exact: true }).isVisible(), 'invited-not-joined client shows Resend Invite');
  await C.getByRole('button', { name: 'Edit Client', exact: true }).click();
  await C.getByLabel('Morning email on workout days').uncheck();
  await C.getByRole('button', { name: 'Save changes' }).click();
  await persistedClient(c => c.id === ryanRow.id && c.data.emailReminders === false);
  ok(mock.db.clients.find((c) => c.id === ryanRow.id).data.emailReminders === false, 'coach can turn off morning emails for a client');

  // build a workout for today
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 }).catch(() => {});
  ok(await C.getByRole('heading', { name: 'Workout Builder' }).isVisible(), 'clicking a client opens their workouts');
  await C.getByRole('button', { name: 'Create workout' }).click();
  await C.getByPlaceholder(/Search name or muscle/).fill('goblet squat');
  await C.waitForTimeout(300);
  await C.getByRole('button', { name: 'Add Goblet Squat' }).first().click();
  await C.locator('input[placeholder="8-10"]').first().fill('8-10');
  await C.locator('label:has-text("lb") input[type=number]').first().fill('40');
  await C.waitForTimeout(1500);
  const w = mock.db.workouts.find((x) => x.client_id === ryanRow.id && x.date === today);
  ok(!!w && w.data.blocks.length === 1 && Math.abs(w.data.blocks[0].loadKg - 18.1437) < 0.05, '40 lb displayed and kg persisted to the cloud (one row per workout)');
  ok(await C.getByText('Saved', { exact: true }).first().isVisible(), 'sync badge shows Saved');
  // The explicit save control must use the existing cloud store and remain usable.
  const saveNow = C.getByRole('button', { name: 'Save now', exact: true });
  ok(await saveNow.isVisible(), 'workout editor exposes an explicit Save now action');
  await saveNow.click();
  await C.getByText('All changes saved', { exact: true }).waitFor({ timeout: 5000 });
  ok(mock.db.workouts.some(x => x.id === w.id), 'manual save retains the existing cloud workout');
  // Repeated clean saves must release the single-flight lock. The next Sets
  // edits below must still reach the server after these no-op flushes.
  for (let attempt = 0; attempt < 2; attempt++) {
    await saveNow.click();
    await C.getByText('All changes saved', { exact: true }).waitFor({ timeout: 5000 });
  }
  ok(await saveNow.isEnabled(), 'repeated no-op saves release the save lock');
  // Regression: clearing Sets must not immediately force zero, and commit must persist.
  const setsField = C.getByLabel('Sets', { exact: true }).first();
  await setsField.fill('');
  ok(await setsField.inputValue() === '', 'Sets field can be cleared while typing (no forced zero)');
  await setsField.fill('12');
  await setsField.blur();
  ok(await waitForSavedWorkout(w.id, 'sets', 12), 'replacing Sets persists 12 in cloud mock');
  await setsField.fill('4');
  await setsField.blur();
  ok(await waitForSavedWorkout(w.id, 'sets', 4), 'replacing Sets persists 4 in cloud mock');

  const repsField = C.getByLabel('Reps', { exact: true }).first();
  await repsField.fill('');
  ok(await repsField.inputValue() === '', 'Reps field can be cleared while typing');
  await repsField.fill('AMRAP');
  await repsField.blur();
  ok(await waitForSavedWorkout(w.id, 'reps', 'AMRAP'), 'repetition text AMRAP persists');
  await repsField.fill('8-10');
  await repsField.blur();
  ok(await waitForSavedWorkout(w.id, 'reps', '8-10'), 'repetition range persists');

  // Time-based prescriptions teach the format and mark the block: the client
  // logs duration per set through the existing duration inputs.
  await repsField.fill('30s');
  await repsField.blur();
  ok(await waitForSavedWorkout(w.id, 'reps', '30s'), 'time prescription persists');
  ok(await C.getByText(/Time-based — the client logs duration/i).first().isVisible(), 'time-based badge shows on the block');
  ok((await C.locator('input[placeholder="Time per set, e.g. 30s"]').count()) === 1, 'reps field teaches the time format');
  await repsField.fill('8-10');
  await repsField.blur();
  ok(await waitForSavedWorkout(w.id, 'reps', '8-10'), 'rep prescription restored after the time affordance check');

  // Offline edits must remain local until reconnection, then persist without reload.
  await goOffline(C);
  await setsField.fill('5');
  await setsField.blur();
  await C.waitForTimeout(1200);
  ok(mock.db.workouts.find(x => x.id === w.id)?.data.blocks[0].sets === 4, 'offline edit does not attempt a cloud save');
  ok(await C.getByText('Offline — will save', { exact: true }).first().isVisible(), 'offline save status is explicit');
  await C.context().setOffline(false);
  await C.waitForFunction(() => !!Array.from(document.querySelectorAll('[role=status]')).find(e=>e.textContent.trim()==='Saved'), null, {timeout:10000});
  ok(mock.db.workouts.find(x => x.id === w.id)?.data.blocks[0].sets === 5, 'reconnected edit persists without refresh');
  await setsField.fill('4');
  await setsField.blur();
  await C.waitForTimeout(1200);

  // Regression: returning to the client's program preserves the selected week.
  await C.getByRole('button', { name: 'Next week', exact: true }).click();
  await C.getByRole('button', { name: 'All clients' }).click();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  ok(await C.getByRole('button', { name: 'This week' }).isVisible(), 'workout calendar retains selected future week when reopening client');
  await C.getByRole('button', { name: 'This week' }).click();

  await shot(C, 'cloud-coach-builder');

  // Private notes use the secure table and never enter clients.data.
  await C.getByRole('button', { name: 'Notes', exact: true }).click();
  const noteDraft = C.getByRole('textbox', { name: 'Coach note', exact: true });
  const saveNote = C.getByRole('button', { name: 'Save note', exact: true });
  await noteDraft.fill('Private recovery note');
  mock.db.failNextCoachNoteWrite = true;
  await saveNote.click();
  await C.getByText('Could not confirm the note change. Try again.', {exact:false}).waitFor();
  ok(await noteDraft.inputValue() === 'Private recovery note', 'failed note save retains draft and can retry');
  await saveNote.click();
  await C.getByText('Private recovery note', { exact: true }).waitFor();
  ok(mock.db.coach_notes_secure.length === 1, 'coach note persists in secure table');
  ok(!mock.db.clients.find(c => c.id === ryanRow.id).data.coachNotes, 'private note is absent from client JSON');
  const legacyGoals = [{ label: 'Balance', term: 'short', patterns: ['single-leg'] },
    { label: 'Return to training\nwith confidence', term: 'long', patterns: [] }];
  const legacyText = 'Balance\n\nReturn to training\nwith confidence';
  mock.db.trainingContexts = { [ryanRow.id]: { version: 1, data: { goals: legacyGoals, limitations: [] } } };
  const goalsTab = C.getByRole('button', { name: 'Goals & Limitations', exact: true });
  const goalText = C.getByRole('textbox', { name: 'Goals', exact: true });
  const limitText = C.getByRole('textbox', { name: 'Limitations', exact: true });
  await goalsTab.click();
  await goalText.waitFor();
  ok(await goalText.inputValue() === legacyText, 'existing short- and long-term goals appear verbatim in one box');
  const newGoals = legacyText + '\n\n' + 'Keep every detail. '.repeat(24) + '\nGet back to court.';
  // Change the server after reading v1, before the 900ms autosave can fire.
  mock.db.trainingContexts[ryanRow.id] = {
    version: 2, data: { goals: legacyGoals, limitations: [{ kind: 'equipment', value: 'No jump rope' }] },
  };
  const saveContext = C.getByRole('button', { name: 'Save goals & limitations', exact: true });
  await goalText.fill(newGoals);
  // Wait for the actual autosave conflict. A racing manual click can only
  // target a disabled button once the server rejects the stale revision.
  await C.getByText('Another coach saved this profile.', { exact: false }).waitFor();
  ok(await goalText.inputValue() === newGoals, 'concurrent goal save retains the full multiline draft');
  await C.getByRole('button', { name: 'Combine independent changes' }).click();
  await saveContext.click();
  await C.getByText('Goals and limitations saved.', { exact: true }).waitFor();
  let context = mock.db.trainingContexts[ryanRow.id].data;
  ok(JSON.stringify(context.goals) === JSON.stringify(legacyGoals) && context.goalsText === newGoals &&
    context.limitations[0].kind === 'equipment', 'merge preserves originals, training metadata, and the long new text');

  const newLimits = 'No jump rope\n\nStart with pain-free ranges.\nWatch overhead loading.';
  await limitText.fill(newLimits);
  await C.getByText('Goals and limitations saved.', { exact: true }).waitFor();
  context = mock.db.trainingContexts[ryanRow.id].data;
  ok(context.limitationsText === newLimits && context.limitations[0].kind === 'equipment',
    'limitations autosave preserves existing equipment rules');

  await goOffline(C);
  await C.evaluate(() => window.dispatchEvent(new Event('offline')));
  const offlineGoals = newGoals + '\n\nOffline follow-up';
  await goalText.fill(offlineGoals);
  await C.getByText('Offline. Changes will save after reconnecting.', { exact: true }).waitFor();
  await C.getByRole('button', { name: 'Notes', exact: true }).click();
  ok(mock.db.trainingContexts[ryanRow.id].data.goalsText === newGoals, 'offline draft did not reach the server');
  const secondJournal = await C.evaluate(() => {
    const first = Object.keys(localStorage).find(key => key.startsWith('pf.training-context-draft.v1.'));
    const payload = JSON.parse(localStorage.getItem(first));
    const key = first.slice(0, -36) + crypto.randomUUID();
    payload.savedAt -= 1000;
    payload.draft.data.goalsText = 'Independent unsaved draft';
    localStorage.setItem(key, JSON.stringify(payload));
    return key;
  });
  await C.context().setOffline(false);
  await goalsTab.click();
  await C.getByRole('button', { name: 'Restore unsaved draft 1', exact: true }).waitFor();
  await C.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    buttons.find(button => button.textContent === 'Restore unsaved draft 1').click();
    buttons.find(button => button.textContent === 'Restore unsaved draft 2').click();
  });
  await C.getByText('Review the recovered draft, then save.', { exact: true }).waitFor();
  ok(await goalText.inputValue() === offlineGoals, 'offline draft is recoverable after closing and reopening the editor');
  ok(await C.evaluate(key => localStorage.getItem(key) !== null, secondJournal),
    'rapid draft selection preserves the other recovery journal');
  await C.evaluate(key => {
    localStorage.removeItem(key);
    window.dispatchEvent(new Event('online'));
  }, secondJournal);
  await C.waitForTimeout(1100);
  ok(mock.db.trainingContexts[ryanRow.id].data.goalsText === newGoals,
    'a recovered draft waits for explicit confirmation after reconnect');
  await saveContext.click();
  await C.getByText('Goals and limitations saved.', { exact: true }).waitFor();
  ok(mock.db.trainingContexts[ryanRow.id].data.goalsText === offlineGoals,
    'explicit recovery confirms the full offline draft');
  await C.setViewportSize({ width: 375, height: 812 });
  const goalBox = await goalText.boundingBox();
  const limitBox = await limitText.boundingBox();
  ok(goalBox && limitBox && goalBox.y < limitBox.y && goalBox.height > 100 && limitBox.height > 100 &&
    await C.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    'coach phone shows large stacked fields without horizontal overflow');
  await C.setViewportSize({ width: 1440, height: 900 });

  await C.getByRole('button', { name: 'Exercises', exact: true }).click();

  /* ---------------- client ---------------- */
  const R = await open({ width: 375, height: 812 });
  const invitation = [...mock.db.emails].reverse().find(e => e.kind === 'invite' && e.to === 'ryan@example.com');
  ok(!!invitation?.token, 'one-time invite email contains a signed verification token');
  ok(!mock.db.users.find(u => u.email === 'ryan@example.com').password, 'pending invite cannot be used for password login');
  ok(!mock.db.emails.some(e => e.to === 'ryan@example.com' && e.kind === 'verify'), 'no extra verification email');
  await R.goto(`http://localhost:${PORT}/?invite=${encodeURIComponent(invitation.token)}`);
  await R.getByRole('heading', { name: 'Accept your invitation' }).waitFor();
  ok(await R.getByText(/No second email needed/).isVisible(), 'one-email onboarding shown to client');
  await reloadSettled(R);
  await R.getByRole('heading', { name: 'Accept your invitation' }).waitFor();
  ok(true, 'unfinished invitation remains safely password-gated after refresh');
  // A second tab shares Supabase localStorage but must not bypass password selection.
  const OtherTab = await R.context().newPage();
  await OtherTab.goto(`http://localhost:${PORT}/`);
  await OtherTab.getByRole('heading', { name: 'Accept your invitation' }).waitFor({ timeout: 10000 });
  ok(await OtherTab.getByText('Goblet Squat').count() === 0, 'new tab cannot open client workspace before invite password is set');
  await OtherTab.close();
  await R.getByLabel('Create password').fill('ryanpass1');
  await R.getByLabel('Confirm password').fill('ryanpass1');
  await R.getByRole('button', { name: 'Create password & continue' }).click();
  await R.getByRole('heading', { name: /Goblet Squat/ }).first().waitFor({ timeout: 10000 });
  ok(true, 'client accepts invite, creates password and enters workouts without another email');
  const Replay = await open({ width: 375, height: 812 });
  await Replay.goto(`http://localhost:${PORT}/?invite=${encodeURIComponent(invitation.token)}`);
  await Replay.getByText('This invitation has expired or was already used. Ask your coach to resend it.').waitFor({ timeout: 10000 });
  ok(await Replay.getByRole('heading', { name: 'Client sign in' }).isVisible(), 'spent invitation cannot re-enter workspace');
  await Replay.close();
  ok((await R.getByRole('button', { name: 'Coach' }).count()) === 0, 'client has no coach switch');
  ok((await R.getByText(/Workouts this week/).count()) === 0, 'client cannot see the coach screens');
  await shot(R, 'cloud-client-today');
  ok(!(await R.getByText('Private recovery note', { exact: true }).count()), 'private coach note is not rendered for client');
  await R.getByLabel('Food and portion', { exact: true }).fill('Yogurt, one serving');
  await R.getByRole('button', { name: 'Enter manually', exact: true }).click();
  await R.getByLabel('Calories (kcal)', { exact: true }).fill('120');
  await R.getByLabel('Protein (g)', { exact: true }).fill('15');
  await R.getByRole('button', { name: 'Save meal', exact: true }).click();
  await R.getByText(/120 kcal/).waitFor();
  ok(mock.db.food_entries.length === 1 && mock.db.food_items[0].protein === 15, 'client food diary uses normalized secure RPC');
  const foodNetworkBefore = mock.log.filter(l => l.includes('/functions/v1/food-parse')).length;
  await R.getByLabel('Food and portion', { exact: true }).fill('150g cooked chicken breast and 100g cooked rice');
  await R.getByRole('button', { name: 'Analyze food', exact: true }).click();
  await R.getByText('Review food estimates', { exact: true }).waitFor();
  ok(mock.db.food_entries.length === 1 && await R.getByRole('button', { name: 'Save meal', exact: true }).isDisabled(), 'local analysis does not save before review');
  ok(await R.getByLabel('Estimated calories for Chicken Breast (Roasted)').inputValue() === '248' && await R.getByLabel('Estimated calories for White Rice (Cooked)').inputValue() === '130', 'local USDA portions calculate expected calories');
  await R.getByLabel('Estimated calories for Chicken Breast (Roasted)').fill('250');
  await R.getByLabel('I reviewed these estimates').check();
  await R.getByRole('button', { name: 'Save meal', exact: true }).click();
  await R.getByText(/Chicken Breast \(Roasted\) · 250 kcal/).waitFor();
  ok(mock.db.food_entries.length === 2 && mock.db.food_items.some(i => i.name === 'White Rice (Cooked)' && i.source === 'USDA') && mock.db.food_items.some(i => i.name === 'Chicken Breast (Roasted)' && i.source === 'manual' && i.kcal === 250), 'reviewed local foods persist separately, edits are marked manual');
  await R.getByLabel('Food and portion', { exact: true }).fill('150g unavailable food');
  await R.getByRole('button', { name: 'Analyze food', exact: true }).click();
  await R.getByText(/No exact local match/).waitFor();
  ok(await R.getByLabel('Estimated calories for unavailable food').inputValue() === '', 'unknown food never gets invented nutrients');
  await R.getByRole('button', { name: 'Enter manually instead' }).click();
  ok(await R.getByLabel('Calories (kcal)', { exact: true }).isEditable() && mock.db.food_entries.length === 2, 'manual entry remains available without saving');
  ok(mock.log.filter(l => l.includes('/functions/v1/food-parse')).length === foodNetworkBefore, 'local food analysis never invokes external AI endpoint');
  await R.getByLabel('Food and portion', { exact: true }).fill('');
  await R.getByRole('button', { name: 'Search food library', exact: true }).click();
  await R.getByLabel('Search food library', { exact: true }).fill('salmon');
  ok(await R.getByRole('radio').count()<=4 && await R.getByText(/Salmonberries/i).count()===0, 'compact food picker excludes unrelated salmonberries');
  await R.getByLabel('Search food library', { exact: true }).fill('white rice');
  const rawRiceReference = R.getByRole('radio', { name: /White Rice \(Raw\)/ });
  await rawRiceReference.check();
  await R.getByLabel('Library weight in grams').fill('100');
  await R.getByRole('button', { name: 'Add food', exact: true }).click();
  ok(await R.getByLabel('Food and portion', { exact: true }).inputValue()==='', 'selected food does not expose internal FDC token in editable description');
  ok(await R.getByLabel('Estimated calories for White Rice (Raw)').inputValue() === '365', 'library selection preserves exact raw rice reference and amount');
  await R.getByText('Nutrition details', { exact: true }).click();
  ok(await R.getByRole('link', { name: 'USDA FDC 168877', exact: true }).isVisible(), 'review retains original USDA reference link in optional details');
  ok(await R.getByRole('button', { name: 'Save meal', exact: true }).isDisabled(), 'explicit food library selection still requires review');
  await R.getByRole('button', {name:'Remove White Rice (Raw)',exact:true}).click();
  await R.getByLabel('Food and portion', { exact: true }).fill('');

  ok(!(await R.evaluate(() => location.search.includes('invite='))), 'invite parameter removed after sign-in');
  // live: coach adds an exercise -> appears on client without reload
  await C.getByPlaceholder(/Search name or muscle/).fill('romanian deadlift');
  await C.waitForTimeout(300);
  await C.getByRole('button', { name: /^Add Romanian Deadlift$/ }).first().click();
  await R.getByRole('heading', { name: 'Romanian Deadlift' }).waitFor({ timeout: 8000 }).catch(() => {});
  ok(await R.getByRole('heading', { name: 'Romanian Deadlift' }).isVisible(), 'coach change appears live on the client’s phone');

  // Workout-only custom prescription: explicit form, exact fields, client
  // visibility, reload persistence, and a safe in-place replacement that never
  // touches the shared exercise library.
  const libraryBeforeCustom = JSON.stringify(mock.db.exercises);
  // Wait for the saved block instead of a fixed delay: the label can already be
  // lit from an earlier save.
  const waitForBlock = async (matches) => {
    const stop = Date.now() + 10_000;
    while (Date.now() < stop) {
      const block = mock.db.workouts.find((x) => x.id === w.id)?.data.blocks.find(matches);
      if (block) return block;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return undefined;
  };
  await C.getByRole('button', { name: 'Custom Exercise', exact: true }).click();
  await C.getByLabel('Custom exercise name', { exact: true }).fill('QA no-video balance drill');
  await C.getByLabel('Custom exercise instructions', { exact: true }).fill('Hold steady and breathe slowly.');
  await C.getByLabel('Custom exercise sets', { exact: true }).fill('2');
  await C.getByLabel('Custom exercise reps or duration', { exact: true }).fill('30s');
  await C.getByLabel('Daily pattern').selectOption('Core');
  await C.getByRole('button', { name: 'Add custom exercise', exact: true }).click();
  const customRow = await waitForBlock((b) => b.name === 'QA no-video balance drill');
  ok(customRow?.exerciseId.startsWith('ex-custom-') && customRow?.sets === 2 &&
    customRow?.reps === '30s' && customRow?.notes === 'Hold steady and breathe slowly.',
    'custom exercise saves its exact name, instructions, sets and duration prescription');
  const verifyLibrary = (block, count) => {
    const row = mock.db.exercises.find(e => e.id === block.exerciseId);
    ok(row?.owner_id === ryanRow.coach_id && row.data.pattern === 'Core' && row.data.name === block.name &&
      !JSON.stringify(row.data).includes(block.notes) && mock.db.exercises.length === JSON.parse(libraryBeforeCustom).length + count &&
      JSON.stringify(mock.db.exercises.slice(0, JSON.parse(libraryBeforeCustom).length)) === libraryBeforeCustom,
      'canonical owner exercise without private instructions; previous library preserved');
  };
  verifyLibrary(customRow, 1);
  await R.getByRole('heading', { name: 'QA no-video balance drill', exact: true }).waitFor({ timeout: 8000 }).catch(() => {});
  ok(await R.getByRole('heading', { name: 'QA no-video balance drill', exact: true }).isVisible(), 'client sees the custom movement live');
  ok(await R.getByText('Hold steady and breathe slowly.', { exact: true }).isVisible() &&
    await R.getByText('2 × 30s', { exact: false }).isVisible(), 'client sees the exact prescription and instructions');

  // Duplicate names are refused instead of creating two identical movements.
  await C.getByRole('button', { name: 'Edit or replace QA no-video balance drill in this workout', exact: true }).click();
  await C.getByLabel('Custom exercise name', { exact: true }).fill('romanian deadlift');
  await C.getByRole('button', { name: 'Save replacement', exact: true }).click();
  ok(await C.getByRole('alert').filter({ hasText: 'already in this workout' }).isVisible(),
    'a duplicate movement name is refused with a clear message');
  ok(mock.db.workouts.find((x) => x.id === w.id).data.blocks.some((b) => b.name === 'QA no-video balance drill'),
    'a refused replacement writes nothing');

  // An unlogged movement may be replaced in place: same block ID and position.
  await C.getByLabel('Daily pattern').selectOption('Core');
  await C.getByLabel('Custom exercise name', { exact: true }).fill('QA replacement balance drill');
  await C.getByRole('button', { name: 'Save replacement', exact: true }).click();
  const replacedRow = await waitForBlock((b) => b.id === customRow.id && b.name === 'QA replacement balance drill');
  ok(replacedRow?.reps === '30s' && replacedRow?.sets === 2 && replacedRow?.notes === 'Hold steady and breathe slowly.',
    'an eligible unlogged movement is replaced in place with its identity and prescription kept');
  ok(mock.db.workouts.find((x) => x.id === w.id).data.blocks.filter((b) => b.id === customRow.id).length === 1,
    'replacement keeps one movement in the same position instead of adding another');
  verifyLibrary(replacedRow, 2);
  verifyLibrary(customRow, 2);
  await R.getByRole('heading', { name: 'QA replacement balance drill', exact: true }).waitFor({ timeout: 8000 }).catch(() => {});
  ok(await R.getByRole('heading', { name: 'QA replacement balance drill', exact: true }).isVisible() &&
    await R.getByText('Hold steady and breathe slowly.', { exact: true }).isVisible(), 'replacement reaches the client without a reload');
  await reloadSettled(R);
  await R.getByRole('heading', { name: 'QA replacement balance drill', exact: true }).waitFor({ timeout: 10000 }).catch(() => {});
  ok(await R.getByRole('heading', { name: 'QA replacement balance drill', exact: true }).isVisible(),
    'canonical custom exercise persists after a client reload');

  // A save that cannot reach the server must never claim persistence: while
  // offline the form stays open with a visible error and nothing is written.
  await goOffline(C);
  await C.getByRole('button', { name: 'Custom Exercise', exact: true }).click();
  await C.getByLabel('Custom exercise name', { exact: true }).fill('QA offline glute bridge');
  await C.getByLabel('Custom exercise instructions', { exact: true }).fill('Squeeze at the top.');
  await C.getByLabel('Custom exercise sets', { exact: true }).fill('3');
  await C.getByLabel('Custom exercise reps or duration', { exact: true }).fill('10');
  await C.getByLabel('Daily pattern').selectOption('Core');
  await C.getByRole('button', { name: 'Add custom exercise', exact: true }).click();
  await C.getByRole('alert').filter({ hasText: 'Reconnect and try again' }).waitFor();
  await C.waitForTimeout(1200);
  ok(!mock.db.workouts.some((row) => (row.data?.blocks ?? []).some((b) => b.name === 'QA offline glute bridge')) &&
    !mock.db.exercises.some(e => e.data.name === 'QA offline glute bridge'),
    'an unreachable save is never reported as persisted to the server');
  await C.context().setOffline(false);
  await C.getByRole('button', { name: 'Add custom exercise', exact: true }).click();
  const offlineRow = await waitForBlock((b) => b.name === 'QA offline glute bridge');
  ok(offlineRow?.sets === 3 && offlineRow?.reps === '10' && offlineRow?.notes === 'Squeeze at the top.',
    'the custom exercise persists after an explicit retry when reconnected');
  verifyLibrary(offlineRow, 3);
  ok(JSON.stringify(mock.db.exercises).includes('QA offline glute bridge'),
    'the retried custom creation is saved to the owner library');

  // A time prescription exposes a dedicated Time per set field; actual load
  // remains independently editable on each set.
  const timedReps = C.getByLabel('Reps', { exact: true }).first();
  await timedReps.fill('30s');
  await timedReps.blur();
  ok(await waitForSavedWorkout(w.id, 'reps', '30s'), 'coach time-per-set prescription persists before client logging');
  await R.getByLabel('Set 1 time', { exact: true }).first().waitFor({ timeout: 8000 });

  // client logs duration and an alternate actual load, then finishes
  const postsBefore = mock.log.filter((l) => l.startsWith('POST /rest/v1/workouts')).length;
  await R.getByLabel('Set 1 time', { exact: true }).first().fill('1 min');
  await R.getByLabel('Set 1 time', { exact: true }).first().blur();
  await R.getByLabel('Set 1 weight', { exact: true }).first().fill('45');
  await R.getByLabel('Set 1 weight', { exact: true }).first().blur();
  await R.getByRole('spinbutton', { name: 'Set 1 reps', exact: true }).first().fill('10');
  await R.locator('[aria-label="Complete set 1"]').first().click();
  await R.getByRole('button', { name: 'Skip' }).click().catch(() => {});
  await R.getByRole('button', { name: '8', exact: true }).first().click();
  await R.getByRole('button', { name: 'Finish workout' }).click();
  await R.getByRole('button', { name: '7', exact: true }).last().click();
  await R.getByRole('textbox', { name: 'Session feedback', exact: true }).fill('Felt strong');
  await R.getByRole('button', { name: /^Finish workout \(/ }).click();
  await R.waitForTimeout(1500);
  const wAfter = mock.db.workouts.find((x) => x.client_id === ryanRow.id && x.date === today);
  ok(wAfter.data.blocks[0].loggedSets[0].durationSec === 60, 'time-per-set converts minutes and persists through results RPC');
  ok(wAfter.data.blocks[0].loggedSets[0].reps === 10, 'actual repetitions persist alongside the timed result');
  ok(Math.abs(wAfter.data.blocks[0].loggedSets[0].kg - 20.4117) < 0.05, 'client alternate actual load is stored per set independently of the prescription');
  ok(wAfter.data.status === 'completed' && wAfter.data.sessionRpe === 7, 'client results saved to the cloud');
  ok(mock.log.filter((l) => l.startsWith('POST /rest/v1/workouts')).length - postsBefore <= 6, 'client sends only small, changed-row writes');

  // coach sees it live
  await C.getByText('Felt strong').waitFor({ timeout: 8000 }).catch(() => {});
  ok(await C.getByText('Felt strong').isVisible(), 'coach sees the client’s feedback live');
  ok(await C.getByText(/45 lb.*60s/).isVisible(), 'coach sees the actual per-set load and timed result');
  ok(await C.getByText(/Session RPE 7\/10/).isVisible(), 'coach sees session RPE');

  // no echo loop: wait and make sure the coach did not re-upload what it received
  const coachPosts = mock.log.filter((l) => l.startsWith('POST /rest/v1/workouts')).length;
  await C.waitForTimeout(2500);
  ok(mock.log.filter((l) => l.startsWith('POST /rest/v1/workouts')).length === coachPosts, 'no echo uploads after live updates');

  // Coach uses the same result fields, without altering the prescribed workout.
  const beforeCoach = JSON.parse(JSON.stringify(mock.db.workouts.find(x => x.id === w.id).data));
  await C.getByRole('combobox', {name:'Workout status'}).selectOption('planned');
  await C.getByText('All changes saved', {exact:true}).waitFor();
  // Status alone is not the guard: this session is planned again but still holds
  // a logged set, session RPE and client feedback, so nothing may be relabelled.
  ok((await C.getByRole('button', { name: /^Edit or replace .* in this workout$/ }).count()) === 0,
    'a planned session that already holds results offers no replacement');
  await C.getByRole('button', {name:'Log workout results',exact:true}).click();
  await C.getByRole('button', {name:'Complete set 2',exact:true}).first().click();
  const coachSet = C.getByRole('spinbutton', {name:'Set 2 reps',exact:true}).first();
  await coachSet.fill('9');
  await C.getByLabel('Set 2 weight', { exact: true }).first().fill('40');
  await C.getByLabel('Set 2 duration', { exact: true }).first().fill('45s');
  await C.getByLabel('Set 2 duration', { exact: true }).first().blur();
  await C.getByRole('button', {name:'Mark workout complete',exact:true}).click();
  await C.getByRole('button', {name:/^Finish workout \(/}).click();
  await C.getByText('All changes saved', {exact:true}).waitFor();
  const coachSaved = mock.db.workouts.find(x => x.id === w.id).data;
  ok(coachSaved.blocks[0].loggedSets[1].durationSec === 45, 'coach duration persists alongside actual repetitions');
  ok(coachSaved.status === 'completed' && !!coachSaved.completedAt && coachSaved.blocks[0].loggedSets[1].reps === 9 && coachSaved.blocks[0].loggedSets[1].completed, 'coach can log actual set results and mark workout complete');
  ok(coachSaved.blocks[0].sets === beforeCoach.blocks[0].sets && coachSaved.blocks[0].reps === beforeCoach.blocks[0].reps && coachSaved.sessionRpe === 7 && coachSaved.clientFeedback === 'Felt strong', 'coach logging preserves prescription and existing session feedback');
  await R.getByRole('button', {name:'Undo set 2',exact:true}).first().waitFor();
  ok(await R.getByRole('spinbutton', {name:'Set 2 reps',exact:true}).first().inputValue() === '9', 'coach results appear live on client device');
  await C.getByRole('button', {name:'Back to program',exact:true}).click();
  ok((await C.getByRole('button', { name: /^Edit or replace .* in this workout$/ }).count()) === 0,
    'a completed session offers no replacement at all');
  ok(mock.db.workouts.find((x) => x.id === w.id).data.blocks.find((b) => b.id === customRow.id)?.name === 'QA replacement balance drill',
    'recorded history keeps the movement names it was completed with');

  // client photo syncs to the coach
  await R.locator('input[type=file][accept^="image"]').setInputFiles(path.join(__dirname, 'fixtures', 'face.png'));
  await R.waitForTimeout(1500);
  ok(!!mock.db.clients.find((c) => c.id === ryanRow.id).data.photoUrl, 'client photo saved to the cloud');
  await C.getByRole('button', { name: 'Clients' }).first().click();
  await C.waitForTimeout(800);
  ok((await C.locator('main img').count()) >= 1, 'coach sees the client’s photo');
  ok(
    (await C.getByRole('button', { name: /^(Send Invite|Resend Invite)$/ }).count()) === 0,
    'joined client no longer shows Send Invite or Resend Invite'
  );
  // Active client shows Account Access guidance (sign-in + Forgot password) without invite-send button
  await C.getByRole('button', { name: /More actions for Ryan Lee/i }).click();
  await C.getByRole('menuitem', { name: 'Account Access', exact: true }).click();
  ok(
    await C.getByText(/Forgot password/i).isVisible() &&
      (await C.getByRole('dialog').getByRole('button', { name: /^(Send Invite|Resend Invite)$/ }).count()) === 0,
    'active client shows sign-in and Forgot password recovery guidance without a new invite button'
  );
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();

  // reload: data comes back from the cloud, session kept
  await reloadSettled(R);
  await R.getByText('Workout completed').waitFor({ timeout: 10000 }).catch(() => {});
  ok(await R.getByText('Workout completed').isVisible(), 'after reload the client is still signed in and sees saved results');

  /* ---------------- coach uploads a video, client can play it ---------------- */
  await C.getByRole('button', { name: 'Library' }).first().click();
  await C.getByRole('button', { name: 'New exercise' }).click();
  await C.locator('input[type=file][accept^="video"]').setInputFiles(path.join(__dirname, 'fixtures', 'demo.webm'));
  await C.getByText(/checked, plays fine/).waitFor({ timeout: 15000 });
  const coverTime = await C.locator('video[controls]').evaluate(async el=>{
    if(el.readyState<2) await new Promise(resolve=>el.addEventListener('loadeddata',resolve,{once:true}));
    const target=Math.min(0.3,el.duration/2);
    if(Math.abs(el.currentTime-target)>0.01) await new Promise(resolve=>{el.addEventListener('seeked',resolve,{once:true});el.currentTime=target;});
    return el.currentTime;
  });
  await C.getByRole('button',{name:'Use current frame as cover',exact:true}).click();
  await C.getByText(/^Cover: /).waitFor();
  await C.getByLabel('Library movement pattern').selectOption('Core');
  await C.getByRole('textbox', { name: 'Exercise name', exact: true }).fill('Ryan Wall Drill');
  await C.getByRole('button', { name: 'Save' }).click();
  await C.waitForTimeout(2000);
  const files = Object.keys(mock.db.files);
  ok(files.length === 1, 'video uploaded to cloud storage (' + files.join(',') + ')');
  const exRow = mock.db.exercises.find((e) => e.data.name === 'Ryan Wall Drill');
  ok(exRow && exRow.data.video.kind === 'storage', 'exercise with cloud video saved to the database');
  ok(typeof exRow?.data.video.coverTimeSec==='number' && Math.abs(exRow.data.video.coverTimeSec-coverTime)<0.15,'chosen cover frame persists in exercise JSON without a separate storage object');

  // Exercise/media ownership: one coach can view shared training content, but
  // must not edit/delete another coach's exercise or upload/delete their media.
  const ownerUid = mock.db.profiles.find(p => p.role === 'coach').id;
  ok(exRow?.owner_id === ownerUid, 'new exercise owner comes from the authenticated server identity');
  ok(files[0]?.startsWith(ownerUid + '/'), 'exercise video uses an owner-scoped storage path');
  const otherUid = '22222222-2222-4222-8222-222222222222';
  mock.db.users.push({ id: otherUid, email: 'coach-two@example.com', confirmed: true });
  mock.db.profiles.push({ id: otherUid, role: 'coach', display_name: 'Second Coach', client_id: null });
  const protectedName = exRow.data.name;
  const isolation = await C.evaluate(async ({ otherUid, exerciseId, videoPath }) => {
    const headers = { authorization: `Bearer tok-${otherUid}`, apikey: 'anon',
      'content-type': 'application/json', prefer: 'return=representation' };
    const url = 'https://mock.supabase.co/rest/v1/exercises?id=eq.' + encodeURIComponent(exerciseId);
    const shared = await fetch(url, { headers });
    const patch = await fetch(url, { method: 'PATCH', headers, body: JSON.stringify({ data: { name: 'Taken over' } }) });
    const erase = await fetch(url, { method: 'DELETE', headers });
    const upsert = await fetch('https://mock.supabase.co/rest/v1/exercises?on_conflict=id', {
      method: 'POST', headers: { ...headers, prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({ id: exerciseId, data: { name: 'Stolen' } })
    });
    const upload = await fetch('https://mock.supabase.co/storage/v1/object/exercise-videos/' + videoPath, {
      method: 'POST', headers, body: new Blob(['bad'], { type: 'video/mp4' })
    });
    const videoDelete = await fetch('https://mock.supabase.co/storage/v1/object/exercise-videos', {
      method: 'DELETE', headers, body: JSON.stringify({ prefixes: [videoPath] })
    });
    return { shared: shared.status, patch: await patch.json(), erase: await erase.json(),
      upsert: upsert.status, upload: upload.status, videoDelete: videoDelete.status };
  }, { otherUid, exerciseId: exRow.id, videoPath: files[0] });
  ok(isolation.shared === 200, 'second coach can read shared exercises');
  ok(isolation.patch.length === 0 && isolation.erase.length === 0 && isolation.upsert === 403,
    'second coach cannot change or delete first coach exercise');
  ok(isolation.upload === 403 && isolation.videoDelete === 403,
    'second coach cannot upload to or delete first coach video folder');
  ok(mock.db.exercises.find(e => e.id === exRow.id)?.data.name === protectedName &&
     Object.keys(mock.db.files).length === 1, 'cross-coach attempts leave exercise and media untouched');

  // Playwright can't read the bytes of an uploaded File body, so check the chain instead:
  // upload -> signed link requested -> the player loads that private link.
  const src = await C.locator('video[controls]').getAttribute('src');
  ok(/\/storage\/v1\/object\/sign\/exercise-videos\/.+\?token=/.test(src || ''), 'player uses a short-lived signed link to the private video');
  ok(mock.log.some((l) => l.startsWith('GET /storage/v1/object/sign/exercise-videos/')), 'browser fetched the video through that link');

  // Failed library writes keep the editor open and preserve existing media.
  await C.getByRole('button', { name: 'New exercise' }).click();
  await C.getByLabel('Library movement pattern').selectOption('Core');
  await C.getByRole('textbox', { name: 'Exercise name', exact: true }).fill('Unconfirmed exercise');
  mock.db.failNextExerciseWrite = true;
  await C.getByRole('button', { name: 'Save', exact: true }).click();
  await C.getByText(/Exercise was not saved/).waitFor();
  ok(!mock.db.exercises.some(e => e.data.name === 'Unconfirmed exercise'), 'failed exercise write is not presented as saved');
  ok(Object.keys(mock.db.files).length === 1, 'failed edit preserves existing video');
  await C.getByRole('button', { name: 'Close', exact: true }).click();

  /* ---------------- private assessment video for Ryan ---------------- */
  await C.getByRole('button', { name: 'Clients' }).first().click();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  const visceral = C.getByLabel('Visceral Fat Level', { exact: true });
  await visceral.fill('8');
  ok(await visceral.inputValue() === '8', 'visceral fat shows the entered value');
  await visceral.fill('');
  ok(await visceral.inputValue() === '', 'visceral fat can be cleared');
  await C.getByRole('button', { name: 'Confirm & next' }).click();
  for (let i = 0; i < 4; i++) await C.getByRole('button', { name: 'Save & next' }).click();
  await C.locator('input[type=file][accept^="video"]').setInputFiles(path.join(__dirname, 'fixtures', 'demo.webm'));
  await C.getByText('Overhead squat · Front').waitFor({ timeout: 15000 });
  ok(mock.db.clients.find(row => row.id === ryanRow.id).data.inBody.visceralFatLevel === null, 'blank visceral fat persists as null');
  const clipKeys = Object.keys(mock.db.clientFiles);
  ok(clipKeys.length === 1 && clipKeys[0].startsWith(ryanRow.id + '/'), 'assessment video stored in the client’s private folder (' + clipKeys.join(',') + ')');
  await C.getByRole('button', { name: 'Complete Assessment' }).click();
  await persistedClient(c => c.id === ryanRow.id && c.data.assessments?.some(a => a.date === today));
  await R.getByRole('button', { name: 'Progress', exact: true }).click();
  const athleteAnalytics = R.getByRole('region', { name: 'Training analytics' });
  await athleteAnalytics.getByLabel('Exercise', { exact: true }).selectOption({ label: 'Goblet Squat' });
  await athleteAnalytics.getByRole('img', { name: 'Heaviest recorded set chart' }).waitFor();
  await athleteAnalytics.getByLabel('Performance metric', { exact: true }).selectOption('seconds');
  await athleteAnalytics.getByRole('img', { name: 'Longest recorded duration chart' }).waitFor();
  ok(await athleteAnalytics.getByText('Coach review', { exact: true }).count() === 0 &&
    await R.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'athlete analytics filters actual records and fits mobile without coach review');
  await athleteAnalytics.getByLabel('Date range').selectOption('custom');
  await athleteAnalytics.getByLabel('From date').fill('2000-01-01');
  await athleteAnalytics.getByLabel('To date').fill('2000-01-02');
  await athleteAnalytics.getByText('No scheduled workouts match these filters.').waitFor();
  ok(await athleteAnalytics.getByRole('img', { name: /chart/ }).count() === 0, 'empty date range does not fabricate a performance chart');
  await C.getByRole('button', { name: 'Progression', exact: true }).click();
  const coachAnalytics = C.getByRole('region', { name: 'Training analytics' });
  await coachAnalytics.getByText('Coach review', { exact: true }).waitFor();
  await coachAnalytics.getByText('Weekly comparison', { exact: true }).waitFor();
  await coachAnalytics.getByText('Monthly comparison', { exact: true }).waitFor();
  ok(await coachAnalytics.getByText('Weighted volume', { exact: true }).isVisible(), 'coach analytics shows recorded volume and calendar comparisons');
  await C.getByRole('button', { name: 'Exercises', exact: true }).click();
  await C.getByRole('button', { name: 'History', exact: true }).click();
  const historyAnalytics = C.getByRole('region', { name: 'Training analytics' });
  await historyAnalytics.getByLabel('Exercise', { exact: true }).selectOption({ label: 'Goblet Squat' });
  await historyAnalytics.getByText('Workout history', { exact: true }).waitFor();
  ok(await historyAnalytics.locator('details').count() > 0, 'workout history uses the same exercise filter and keeps matching sessions');
  await R.locator('section', { hasText: 'Before / after' }).waitFor({ timeout: 8000 }).catch(() => {});
  ok(await R.locator('section', { hasText: 'Before / after' }).isVisible(), 'client sees their assessment video');
  ok(mock.log.some((l) => l.startsWith('POST /storage/v1/object/sign/client-videos/' + ryanRow.id)), 'client got a signed link to their own video');
  await R.getByRole('button', { name: /Today/ }).click();

  /* ---------------- client cannot write exercises / others' data ---------------- */
  const tokenR = mock.db.profiles.find((p) => p.role === 'client').id;
  const res = await R.evaluate(async (tok) => {
    const h = { apikey: 'x', Authorization: 'Bearer tok-' + tok, 'Content-Type': 'application/json' };
    const a = await fetch('https://mock.supabase.co/rest/v1/exercises', { method: 'POST', headers: h, body: JSON.stringify({ id: 'x', data: {} }) });
    return a.status;
  }, tokenR);
  ok(res === 403, 'client cannot add exercises (403)');

  /* ---------------- sign out ---------------- */
  await R.getByRole('button', { name: 'Sign out' }).first().click();
  await R.getByRole('heading', { name: 'Client sign in' }).waitFor({ timeout: 5000 }).catch(() => {});
  ok(await R.getByRole('heading', { name: 'Client sign in' }).isVisible(), 'client can sign out (back to client sign-in)');

  // Correct credentials on the wrong portal must never mount any workspace.
  await R.getByRole('tab', { name: 'I’m the coach' }).click();
  await R.getByLabel('Email').fill('ryan@example.com');
  await R.getByLabel('Password').fill('ryanpass1');
  await R.getByRole('button', { name: 'Sign in', exact: true }).click();
  await R.getByText('This is a client account. Choose “I’m a client” to sign in.', { exact: true }).waitFor();
  ok(await R.getByRole('heading', { name: 'Coach sign in', exact: true }).isVisible(), 'client credentials are refused on Coach portal');
  ok((await R.getByText('Workout completed', { exact: true }).count()) === 0, 'wrong-portal login mounts no client workspace');
  await reloadSettled(R);
  await R.getByRole('heading', { name: 'Coach sign in', exact: true }).waitFor();
  ok(true, 'refused login leaves no persistent authenticated session');
  await R.getByRole('tab', { name: 'I’m a client' }).click();
  await R.getByLabel('Email').fill('coach@example.com');
  await R.getByLabel('Password').fill('coachpass1');
  await R.getByRole('button', { name: 'Sign in', exact: true }).click();
  await R.getByText('This is a coach account. Choose “I’m the coach” to sign in.', { exact: true }).waitFor();
  ok(await R.getByRole('heading', { name: 'Client sign in', exact: true }).isVisible(), 'coach credentials are refused on Client portal');
  ok((await R.getByRole('heading', { name: 'Clients', exact: true }).count()) === 0, 'wrong-portal login mounts no coach workspace');
  ok(await C.getByRole('button', { name: 'Sign out' }).first().isVisible(), 'refusal signs out only this device, retaining coach session elsewhere');

  // wrong password
  await R.getByLabel('Email').fill('ryan@example.com');
  await R.getByLabel('Password').fill('wrongpass');
  await R.getByRole('button', { name: 'Sign in' }).click();
  await R.getByText('Email or password is not correct.').waitFor({ timeout: 8000 }).catch(() => {});
  ok(await R.getByText('Email or password is not correct.').isVisible(), 'wrong password shows a clear message');
  await R.getByLabel('Password').fill('ryanpass1');
  await R.getByRole('button', { name: 'Sign in' }).click();
  await R.getByText('Workout completed').waitFor({ timeout: 10000 }).catch(() => {});
  ok(await R.getByText('Workout completed').isVisible(), 'client can sign back in');

  // Messaging is exercised through the real UI and active table, never legacy messages.
  await C.getByRole('button', { name: 'Messages', exact: true }).first().click();
  await C.getByRole('button', { name: /Ryan Lee/ }).first().click();
  await R.getByRole('button', { name: 'Goals & Limitations', exact: true }).click();
  const athleteGoals = R.getByRole('textbox', { name: 'Goals', exact: true });
  const athleteLimits = R.getByRole('textbox', { name: 'Limitations', exact: true });
  await athleteGoals.waitFor();
  ok(await athleteGoals.inputValue() === offlineGoals && await athleteLimits.inputValue() === newLimits &&
    !(await athleteGoals.isEditable()) && !(await athleteLimits.isEditable()),
    'client phone reads both saved multiline fields with existing read-only access');
  const trainer = mock.db.profiles.find(p => p.id === ryanRow.coach_id);
  trainer.display_name = 'Daniel Rivera';
  await R.getByRole('button', { name: 'Chat', exact: true }).click();
  await R.getByText('Daniel', { exact: true }).waitFor();
  ok(await R.getByText('Daniel Rivera', { exact: true }).count() === 0 &&
    await R.getByText('coach@example.com', { exact: true }).count() === 0,
    'client chat renders only the verified trainer first name');
  await R.getByPlaceholder('Message Daniel…').fill('Ready for the next session');
  await R.getByRole('button', { name: 'Send', exact: true }).click();
  await C.getByText('Ready for the next session', { exact: true }).last().waitFor();
  ok(mock.db.coach_messages.some(m => m.body === 'Ready for the next session' && !m.from_coach), 'client message persists in active coach_messages table');
  await C.getByPlaceholder('Message Ryan…').fill('See you at training');
  await C.getByRole('button', { name: 'Send', exact: true }).click();
  await R.getByText('See you at training', { exact: true }).waitFor();
  ok(true, 'coach reply arrives on client device');
  await R.getByRole('button', { name: 'Today', exact: true }).click();

  // forgot password -> email link -> new password
  const F = await open({ width: 390, height: 844 });
  await F.getByRole('button', { name: 'Forgot password?' }).click();
  await F.getByLabel('Email').fill('ryan@example.com');
  await F.getByRole('button', { name: 'Send reset link' }).click();
  await F.getByText('a reset link is on its way').waitFor({ timeout: 5000 }).catch(() => {});
  ok(await F.getByText('a reset link is on its way').isVisible(), 'forgot password confirms the email');
  const mail = mock.db.emails.find((e) => e.kind === 'reset' && e.to === 'ryan@example.com');
  ok(!!mail, 'reset email sent');
  // Simulate an independent mail scanner that loads and executes the app.
  const scanner = await open({ width: 390, height: 844 });
  await scanner.goto(`http://localhost:${PORT}/?reset=${mail.token}`);
  await scanner.getByRole('heading', { name: 'Continue password recovery', exact: true }).waitFor();
  ok(Boolean(mock.db.resetTokens[mail.token]), 'passive email preview does not consume recovery token');
  ok(!(await scanner.getByLabel('New password', { exact: true }).count()), 'unverified preview cannot reach password form');
  ok(!(await scanner.evaluate(() => location.search.includes('reset='))), 'preview removes token from address bar');
  await scanner.context().close();
  await F.goto(`http://localhost:${PORT}/?reset=${mail.token}`);
  await F.getByRole('button', { name: 'Continue recovery', exact: true }).click();
  await F.getByRole('heading', { name: 'Choose a new password' }).waitFor({ timeout: 8000 }).catch(() => {});
  ok(await F.getByRole('heading', { name: 'Choose a new password' }).isVisible(), 'reset link opens the new password screen');
  ok(!(await F.evaluate(() => location.search.includes('reset='))), 'reset token removed from the address bar');
  // Receiving a reset session must NOT count as a password change or normal sign-in.
  const previousPassword = mock.db.users.find((u) => u.email === 'ryan@example.com').password;
  await F.getByLabel('New password', { exact: true }).fill('newpass99');
  await F.getByLabel('Confirm new password').fill('not-matching');
  await F.getByRole('button', { name: 'Save new password' }).click();
  await F.getByText('Passwords do not match.').waitFor();
  ok(mock.db.users.find((u) => u.email === 'ryan@example.com').password === previousPassword, 'mismatched confirmation cannot change password');

  await F.getByLabel('Confirm new password').fill('newpass99');
  await F.getByLabel('Confirm new password').press('Enter');
  ok(mock.db.users.find((u) => u.email === 'ryan@example.com').password === previousPassword, 'mobile keyboard Enter does not implicitly submit password change');
  await reloadSettled(F);
  await F.getByRole('heading', { name: 'Choose a new password' }).waitFor({ timeout: 8000 });
  ok(!(await F.getByText('Workout completed').isVisible()), 'reloading an unfinished recovery stays out of the workspace');
  ok(mock.db.users.find((u) => u.email === 'ryan@example.com').password === previousPassword, 'reload cannot save password');

  await F.getByLabel('New password', { exact: true }).fill('newpass99');
  await F.getByLabel('Confirm new password').fill('newpass99');
  await F.getByRole('button', { name: 'Save new password' }).click();
  await F.getByText('Password updated successfully').waitFor({ timeout: 10000 });
  ok(!(await F.getByText('Workout completed').isVisible()), 'successful reset displays confirmation, not auto-login');
  ok(mock.db.users.find((u) => u.email === 'ryan@example.com').password === 'newpass99', 'new password saved by Auth API');
  await reloadSettled(F);
  await F.getByRole('heading', { name: 'Client sign in', exact: true }).waitFor({ timeout: 8000 });
  ok(true, 'after successful reset, refresh requires a fresh login');

  await F.getByLabel('Email', { exact: true }).fill('ryan@example.com');
  await F.getByLabel('Password', { exact: true }).fill('wrong-pass');
  await F.getByRole('button', { name: 'Sign in', exact: true }).click();
  await F.getByText('Email or password is not correct.').waitFor({ timeout: 8000 });
  ok(true, 'password reset does not accept an incorrect password');
  await F.getByLabel('Password', { exact: true }).fill('newpass99');
  await F.getByRole('button', { name: 'Sign in', exact: true }).click();
  await F.getByText('Workout completed').waitFor({ timeout: 10000 });
  ok(true, 'password reset requires new credentials for successful login');

  const secondDevice = await open({ width: 1280, height: 800 });
  await secondDevice.getByLabel('Email', { exact: true }).fill('ryan@example.com');
  await secondDevice.getByLabel('Password', { exact: true }).fill('newpass99');
  await secondDevice.getByRole('button', { name: 'Sign in', exact: true }).click();
  await secondDevice.getByText('Workout completed').waitFor({ timeout: 10000 });
  ok(true, 'new password works in a second independent browser context');
  secondDevice.errors.forEach(e => C.errors.push(e));

  await F.goto(`http://localhost:${PORT}/?reset=${mail.token}`);
  await F.getByRole('button', { name: 'Continue recovery', exact: true }).click();
  await F.getByText('reset link has expired').waitFor({ timeout: 8000 }).catch(() => {});
  ok(await F.getByText('reset link has expired').isVisible(), 'used reset token cannot be consumed twice');

  // Cancelling password recovery must not leave future sign-ins stuck.
  const cancelToken = 'rst-cancel-fixture';
  mock.db.resetTokens[cancelToken] = mock.db.users.find(u => u.email === 'ryan@example.com').id;
  const K = await open({ width: 375, height: 812 });
  await K.goto(`http://localhost:${PORT}/?reset=${cancelToken}`);
  await K.getByRole('button', { name: 'Continue recovery', exact: true }).click();
  await K.getByRole('heading', { name: 'Choose a new password', exact: true }).waitFor();
  await K.getByRole('button', { name: 'Cancel recovery', exact: true }).click();
  await K.getByLabel('Email', { exact: true }).fill('ryan@example.com');
  await K.getByLabel('Password', { exact: true }).fill('newpass99');
  await K.getByRole('button', { name: 'Sign in', exact: true }).click();
  await K.getByText('Workout completed', { exact: true }).waitFor();
  ok(true, 'cancelled recovery does not block a later login');
  K.errors.forEach(e => C.errors.push(e));

  // Second independent coach: real UI against the scoped mock, no production fixture.
  const O = await open({ width: 768, height: 1024 });
  await signUp(O, 'Other Coach', 'othercoach@example.com', 'otherpass1', 'coach');
  await O.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  ok(!(await O.getByText('Ryan Lee', { exact: true }).count()), 'second coach cannot see first coach roster');
  ok((await O.getByRole('button', { name: 'Client', exact: true }).count()) === 0, 'cloud coach cannot switch into client role');
  const otherToken = mock.db.users.find(u => u.email === 'othercoach@example.com').id;
  const ownToken = mock.db.users.find(u => u.email === 'ryan@example.com').id;
  const scopeChecks = await O.evaluate(async ({ otherToken, ownToken, clientId, workoutId }) => {
    const h = tok => ({ apikey: 'anon', Authorization: 'Bearer tok-' + tok, 'Content-Type': 'application/json' });
    const foreign = await fetch('https://mock.supabase.co/rest/v1/clients?id=eq.'+clientId, { headers: h(otherToken) });
    const notes = await fetch('https://mock.supabase.co/rest/v1/coach_notes_secure', { headers: h(ownToken) });
    const prescription = await fetch('https://mock.supabase.co/rest/v1/workouts?id=eq.'+workoutId, { method: 'PATCH', headers: h(ownToken), body: JSON.stringify({data:{title:'forged'}}) });
    return { foreign: await foreign.json(), notes: await notes.json(), prescription: prescription.status };
  }, { otherToken, ownToken, clientId: ryanRow.id, workoutId: w.id });
  ok(scopeChecks.foreign.length === 0 && scopeChecks.notes.length === 0, 'scoped REST hides foreign client and private notes');
  ok(mock.db.workouts.find(x => x.id === w.id).data.title !== 'forged', 'direct client PATCH cannot overwrite a prescription');
  ok(mock.log.some(l => l.startsWith('POST /rest/v1/rpc/save_workout_results_secure')), 'client logging uses secure result RPC');

  // Two coaches can use the same custom name without sharing or overwriting ids.
  await O.getByRole('button', { name: 'Library' }).first().click();
  await O.getByRole('button', { name: 'New exercise' }).click();
  await O.getByLabel('Library movement pattern').selectOption('Core');
  await O.getByRole('textbox', { name: 'Exercise name', exact: true }).fill('Ryan Wall Drill');
  await O.getByRole('button', { name: 'Save', exact: true }).click();
  const waitSameName = Date.now() + 10000;
  while (Date.now() < waitSameName && mock.db.exercises.filter(e => e.data.name === 'Ryan Wall Drill').length < 2)
    await new Promise(resolve => setTimeout(resolve, 50));
  const sameName = mock.db.exercises.filter(e => e.data.name === 'Ryan Wall Drill');
  ok(sameName.length === 2 && new Set(sameName.map(e => e.id)).size === 2 &&
    sameName.some(e => e.owner_id === ownerUid) && sameName.some(e => e.owner_id !== ownerUid),
    'the same custom name belongs to two coaches under distinct canonical ids');
  O.errors.forEach(e => C.errors.push(e));

  for (const width of [375, 768, 1024, 1440]) {
    await R.setViewportSize({ width, height: 900 });
    ok((await R.evaluate(() => document.documentElement.scrollWidth === innerWidth)), `cloud client layout at ${width}px`);
  }

  /* ---------------- PRI Assessment Notes restoration ---------------- */
  const priSecureNotesBefore = JSON.stringify(mock.db.coach_notes_secure);
  const priPostureReviewsBefore = JSON.stringify(mock.db.posture_reviews_secure || []);
  const priPostureReportsBefore = JSON.stringify(mock.db.posture_public_reports || []);
  const priLogStart = mock.log.length;
  const goToClientsList = async () => {
    await C.getByRole('button', { name: 'Clients', exact: true }).first().click();
    const backBtn = C.getByRole('button', { name: 'All clients' });
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click();
    }
  };

  // Create a second synthetic client to verify client switching never mixes PRI notes
  await goToClientsList();
  await C.getByRole('button', { name: 'Add client' }).click();
  await C.getByPlaceholder('e.g., Jordan Taylor').fill('Casey Pri');
  await C.getByPlaceholder('jordan.taylor@example.com').fill('casey.pri@example.invalid');
  await C.locator('form button[type=submit]').click();
  await C.waitForTimeout(800);
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  await persistedClient(c => c.email === 'casey.pri@example.invalid');
  const caseyRow = mock.db.clients.find((c) => c.email === 'casey.pri@example.invalid');
  ok(!!caseyRow, 'pri: created second synthetic client for isolation check');

  await C.locator('section[aria-label="Client list"]').getByText('Casey Pri', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();

  const caseyAdtLeft = C.getByLabel('Adduction Drop Test (ADT) Left Side');
  const caseyAdtRight = C.getByLabel('Adduction Drop Test (ADT) Right Side');
  const caseyAdtStatus = C.getByLabel('Adduction Drop Test (ADT) Status');
  const caseyAdtNotes = C.getByLabel('Adduction Drop Test (ADT) Assessment notes');
  await caseyAdtNotes.waitFor();
  ok((await caseyAdtNotes.inputValue()) === '', 'pri: brand-new client starts with empty assessment notes');
  ok((await caseyAdtStatus.inputValue()) === 'Not tested', 'pri: brand-new client starts as Not tested');

  // Keyboard Tab traversal from Left Side -> Right Side -> Status -> Assessment notes
  await caseyAdtLeft.focus();
  await C.keyboard.press('Tab');
  ok(await caseyAdtRight.evaluate((el) => el === document.activeElement), 'pri: Tab moves to Right Side');
  await C.keyboard.press('Tab');
  ok(await caseyAdtStatus.evaluate((el) => el === document.activeElement), 'pri: Tab moves to Status');
  await C.keyboard.press('Tab');
  ok(await caseyAdtNotes.evaluate((el) => el === document.activeElement), 'pri: Tab moves into Assessment notes textarea');
  await C.keyboard.type('Casey baseline note');
  await C.keyboard.press('Enter');
  await C.keyboard.type('Line two');
  await persistedClient(c => c.id === caseyRow.id && c.data.priTests?.[0]?.notes === 'Casey baseline note\nLine two');
  const savedCasey = mock.db.clients.find((c) => c.id === caseyRow.id);
  ok(
    savedCasey &&
      savedCasey.data.priTests.length === 4 &&
      savedCasey.data.priTests[0].notes === 'Casey baseline note\nLine two' &&
      savedCasey.data.priTests.slice(1).every((t) => t.leftResult === '' && t.rightResult === '' && t.status === 'Not tested' && t.notes === ''),
    'pri: editing one untested row saves multiline note and invents no other results or statuses'
  );

  // Seed previously saved PRI tests and an earlier dated snapshot on Ryan Lee
  const ryanLive = mock.db.clients.find((c) => c.id === ryanRow.id);
  ryanLive.data.priTests = [
    { id: 'pri-def-1', name: 'Adduction Drop Test (ADT)', category: 'Pelvis', leftResult: 'Positive', rightResult: 'Negative', status: 'Asymmetric', notes: 'Previously saved ADT note\nSecond line' },
    { id: 'pri-def-2', name: 'Extension Drop Test', category: 'Pelvis', leftResult: '', rightResult: '', status: 'Not tested', notes: 'Existing EDT note' },
    { id: 'pri-def-3', name: 'Hruska Adduction Lift Test (HALT)', category: 'Pelvis', leftResult: '', rightResult: '', status: 'Not tested', notes: '' },
    { id: 'pri-def-4', name: 'Passive Glenohumeral IR (HGIR)', category: 'Shoulder', leftResult: '', rightResult: '', status: 'Not tested', notes: '' }
  ];
  ryanLive.data.assessments = [
    {
      id: 'as-2026-10-01',
      date: '2026-10-01',
      week: 0,
      inBody: JSON.parse(JSON.stringify(ryanLive.data.inBody)),
      rom: [],
      priTests: [{ id: 'pri-def-1', name: 'Adduction Drop Test (ADT)', category: 'Pelvis', leftResult: 'Positive', rightResult: 'Negative', status: 'Asymmetric', notes: 'Snapshot 2026-10-01 baseline note' }],
      gaitPosture: [],
      strengthTests: [],
      videos: []
    },
    ...(ryanLive.data.assessments || []).filter((a) => a.date !== '2026-10-01')
  ];
  ryanLive.updated_at = new Date(Date.now() + 2000).toISOString();

  await reloadSettled(C);
  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();

  const ryanAdtNotes = C.getByLabel('Adduction Drop Test (ADT) Assessment notes');
  const ryanEdtNotes = C.getByLabel('Extension Drop Test Assessment notes');
  await ryanAdtNotes.waitFor();
  ok((await ryanAdtNotes.inputValue()) === 'Previously saved ADT note\nSecond line', 'pri: previously saved multiline ADT note displays when opening form');
  ok((await ryanEdtNotes.inputValue()) === 'Existing EDT note', 'pri: second test previously saved note displays');

  // Client switching isolation
  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Casey Pri', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();
  ok((await C.getByLabel('Adduction Drop Test (ADT) Assessment notes').inputValue()) === 'Casey baseline note\nLine two', 'pri: switching clients shows Casey own notes without Ryan notes');

  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();
  ok((await ryanAdtNotes.inputValue()) === 'Previously saved ADT note\nSecond line', 'pri: switching back shows Ryan own notes without Casey notes');

  // Edit ONLY ADT notes and preserve all other tests/fields
  await ryanAdtNotes.fill('Updated line 1\nUpdated line 2\nUpdated line 3');
  await persistedClient(c => c.id === ryanRow.id && c.data.priTests?.[0]?.notes === 'Updated line 1\nUpdated line 2\nUpdated line 3');
  const ryanAfterEdit = mock.db.clients.find((c) => c.id === ryanRow.id);
  ok(
    ryanAfterEdit.data.priTests[0].notes === 'Updated line 1\nUpdated line 2\nUpdated line 3' &&
      ryanAfterEdit.data.priTests[0].leftResult === 'Positive' &&
      ryanAfterEdit.data.priTests[0].rightResult === 'Negative' &&
      ryanAfterEdit.data.priTests[0].status === 'Asymmetric' &&
      ryanAfterEdit.data.priTests[1].notes === 'Existing EDT note' &&
      ryanAfterEdit.data.priTests[1].status === 'Not tested' &&
      ryanAfterEdit.data.priTests[2].notes === '' &&
      ryanAfterEdit.data.priTests[3].notes === '',
    'pri: editing notes on one test preserves all other tests and fields'
  );

  // Create snapshot via Complete Assessment and confirm snapshot retains PRI notes while earlier snapshot is untouched
  await C.getByRole('button', { name: /6\. Video/ }).click();
  await C.getByRole('button', { name: 'Complete Assessment' }).click();
  // The video flow already persisted today's snapshot. Date and ID are
  // reused on correction, so wait for the new contents before reloading.
  await persistedClient(c => c.id === ryanRow.id && c.data.assessments?.some(a =>
    a.date === today && a.priTests?.[0]?.notes === 'Updated line 1\nUpdated line 2\nUpdated line 3'));
  const ryanAfterSnap = mock.db.clients.find((c) => c.id === ryanRow.id);
  const snapOlder = ryanAfterSnap.data.assessments.find((a) => a.date === '2026-10-01');
  const snapToday = ryanAfterSnap.data.assessments.find((a) => a.date === today);
  ok(
    snapToday && snapToday.priTests?.[0]?.notes === 'Updated line 1\nUpdated line 2\nUpdated line 3',
    'pri: completed assessment snapshot retains PRI notes'
  );
  ok(
    snapOlder && snapOlder.priTests?.[0]?.notes === 'Snapshot 2026-10-01 baseline note',
    'pri: completing assessment preserves earlier dated snapshot unchanged'
  );
  ok((await C.getByText(/Updated line 1/).count()) === 0, 'pri: confirmed assessment history Overview does not render PRI notes');

  // Reload and confirm multiline notes persist
  await reloadSettled(C);
  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();
  ok(
    (await ryanAdtNotes.inputValue()) === 'Updated line 1\nUpdated line 2\nUpdated line 3' &&
      (await ryanEdtNotes.inputValue()) === 'Existing EDT note',
    'pri: multiline notes persist across cloud save and reload'
  );

  // Clearing notes persists empty string and does NOT mutate earlier snapshots
  await ryanAdtNotes.fill('');
  await persistedClient(c => c.id === ryanRow.id && c.data.priTests?.[0]?.notes === '');
  await reloadSettled(C);
  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Assessment', exact: true }).click();
  await C.getByRole('button', { name: /^(Start assessment|New assessment)$/ }).click();
  await C.getByRole('button', { name: /2\. PRI Tests/ }).click();
  const ryanAfterClear = mock.db.clients.find((c) => c.id === ryanRow.id);
  ok(
    (await ryanAdtNotes.inputValue()) === '' &&
      ryanAfterClear.data.priTests[0].notes === '' &&
      ryanAfterClear.data.priTests[1].notes === 'Existing EDT note',
    'pri: clearing notes persists empty string without affecting other rows'
  );
  ok(
    ryanAfterClear.data.assessments.find((a) => a.date === '2026-10-01')?.priTests?.[0]?.notes === 'Snapshot 2026-10-01 baseline note' &&
      ryanAfterClear.data.assessments.find((a) => a.date === today)?.priTests?.[0]?.notes === 'Updated line 1\nUpdated line 2\nUpdated line 3',
    'pri: later edits do not mutate earlier dated assessment snapshots'
  );

  // Long unbroken multiline note overflow, touch targets (>=44px), and phone font (>=16px) at all 4 widths
  await ryanAdtNotes.fill('SuperLongUnbrokenClinicalObservationNoteWithoutSpacesForWrappingVerification_0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\nSecond line observation');
  for (const [w, h] of [
    [375, 812],
    [768, 1024],
    [1024, 768],
    [1440, 900]
  ]) {
    await C.setViewportSize({ width: w, height: h });
    await C.waitForTimeout(100);
    const metrics = await C.evaluate(() => {
      const pageOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const ta = document.querySelector('textarea[aria-label="Adduction Drop Test (ADT) Assessment notes"]');
      const taOverflow = ta ? ta.scrollWidth - ta.clientWidth : 999;
      const fieldControls = [...document.querySelectorAll('textarea, input[aria-label*="Side"], select[aria-label*="Status"]')];
      const navButtons = [...document.querySelectorAll('button')].filter((el) => /^(Back|Save & next)$/.test((el.innerText || '').trim()));
      const minFieldHeight = Math.min(...fieldControls.map((el) => el.getBoundingClientRect().height));
      const minButtonHeight = navButtons.length ? Math.min(...navButtons.map((el) => el.getBoundingClientRect().height)) : 0;
      const minFieldFont = Math.min(...fieldControls.map((el) => parseFloat(getComputedStyle(el).fontSize)));
      return { pageOverflow, taOverflow, minFieldHeight, minButtonHeight, minFieldFont };
    });
    ok(metrics.pageOverflow <= 0 && metrics.taOverflow <= 1, `pri: zero horizontal overflow with long note at ${w}x${h}`);
    ok(metrics.minFieldHeight >= 44 && metrics.minButtonHeight >= 44, `pri: controls height >= 44px at ${w}x${h} (field=${Math.round(metrics.minFieldHeight)}px, btn=${Math.round(metrics.minButtonHeight)}px)`);
    if (w <= 768) {
      ok(metrics.minFieldFont >= 16, `pri: mobile/tablet field font >= 16px at ${w}x${h} (${metrics.minFieldFont}px)`);
    }
  }
  await C.setViewportSize({ width: 1440, height: 900 });

  // No writes went to secure coach notes or posture review/report tables
  const priWriteLogs = mock.log.slice(priLogStart).filter((entry) => /^(POST|PATCH|PUT|DELETE)\b/.test(entry));
  ok(
    JSON.stringify(mock.db.coach_notes_secure) === priSecureNotesBefore &&
      JSON.stringify(mock.db.posture_reviews_secure || []) === priPostureReviewsBefore &&
      JSON.stringify(mock.db.posture_public_reports || []) === priPostureReportsBefore &&
      !priWriteLogs.some((entry) => /coach_notes_secure|posture_reviews_secure|posture_public_reports/.test(entry)),
    'pri: writes go only to client assessment record, zero writes to secure notes or posture review/report tables'
  );

  // Clients safety checks: Test Client hidden in cloud production, Gmail/Googlemail duplicate blocked, server-verified Delete Client
  await goToClientsList();
  ok((await C.getByRole('button', { name: '+ Test Client', exact: true }).count()) === 0, 'clients safety: + Test Client button is hidden in production cloud build');

  // Add a Gmail client, verify Googlemail alias is rejected, then safely delete via server-verified delete-client
  await C.getByRole('button', { name: 'Add client', exact: true }).first().click();
  await C.getByPlaceholder('e.g., Jordan Taylor').fill('Alias Guard');
  await C.getByPlaceholder('jordan.taylor@example.com').fill('alias.guard@gmail.com');
  await C.locator('form').getByRole('button', { name: 'Add client', exact: true }).click();
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  await persistedClient(c => c.email === 'alias.guard@gmail.com');
  const aliasRow = mock.db.clients.find((c) => c.email === 'alias.guard@gmail.com');
  ok(Boolean(aliasRow), 'clients safety: created Gmail client saved to cloud');

  // Duplicate googlemail.com alias must be blocked
  await C.getByRole('button', { name: 'Add client', exact: true }).first().click();
  await C.getByPlaceholder('e.g., Jordan Taylor').fill('Alias Duplicate');
  await C.getByPlaceholder('jordan.taylor@example.com').fill('alias.guard@googlemail.com');
  await C.locator('form').getByRole('button', { name: 'Add client', exact: true }).click();
  await C.getByText(/Gmail\/Googlemail address already belongs/i).waitFor();
  ok(!mock.db.clients.some((c) => c.email === 'alias.guard@googlemail.com'), 'clients safety: googlemail duplicate of gmail client is blocked');
  await C.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Seed a linked Auth account and storage file for Alias Guard; verify Permanent Delete stays disabled by default and Archive keeps all data intact.
  const aliasAuthId = 'alias-auth-uid';
  mock.db.users.push({ id: aliasAuthId, email: 'alias.guard@gmail.com', password: 'Password123!', confirmed: true, meta: { display_name: 'Alias Guard' } });
  mock.db.profiles.push({ id: aliasAuthId, role: 'client', display_name: 'Alias Guard', client_id: aliasRow.id });
  mock.db.clientFiles[`${aliasRow.id}/clip.webm`] = { type: 'video/webm', body: Buffer.alloc(1) };

  // Archived tab is always accessible even when empty
  ok(await C.getByRole('tab', { name: 'Archived (0)', exact: true }).isVisible(), 'clients safety: Archived (0) tab is visible even when empty');

  await C.getByRole('button', { name: /More actions for Alias Guard/i }).click();
  const deleteMenuItem = C.getByRole('menuitem', { name: /Delete Client/i });
  ok(await deleteMenuItem.isDisabled(), 'clients safety: Permanent Delete is disabled by default until safe server cleanup is enabled');

  // Archive works without deleting DB record, Auth account, or storage files, and persists after refresh
  await C.getByRole('menuitem', { name: 'Archive', exact: true }).click();
  await persistedClient(c => c.id === aliasRow.id && c.data.archived === true);
  const archivedAlias = mock.db.clients.find((c) => c.id === aliasRow.id);
  ok(Boolean(archivedAlias && archivedAlias.data.archived === true), 'clients safety: Archive marks client archived without deleting row');
  ok(mock.db.users.some((u) => u.id === aliasAuthId) && mock.db.profiles.some((p) => p.id === aliasAuthId), 'clients safety: Archive preserves linked Auth account and profile');
  ok(Boolean(mock.db.clientFiles[`${aliasRow.id}/clip.webm`]), 'clients safety: Archive preserves client storage files');
  ok(!mock.log.some((entry) => entry.startsWith('POST /functions/v1/delete-client')), 'clients safety: Archive never invokes delete-client');

  // Refresh page to verify Archive persists across reload
  await reloadSettled(C);
  await C.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  ok((await C.locator('section[aria-label="Client list"]').getByText('Alias Guard', { exact: true }).count()) === 0, 'clients safety: archived client stays hidden from Active after refresh');
  await C.getByRole('tab', { name: 'Archived (1)', exact: true }).click();
  await C.locator('section[aria-label="Client list"]').getByText('Alias Guard', { exact: true }).first().waitFor();
  await C.getByRole('button', { name: 'Restore Client', exact: true }).click();
  await persistedClient(c => c.id === aliasRow.id && !c.data.archived);
  const restoredAlias = mock.db.clients.find((c) => c.id === aliasRow.id);
  ok(Boolean(restoredAlias && !restoredAlias.data.archived), 'clients safety: Restore returns archived client to active list intact');

  // Refresh page to verify Restore persists across reload
  await reloadSettled(C);
  await C.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  ok(await C.getByRole('tab', { name: 'Archived (0)', exact: true }).isVisible(), 'clients safety: Archived (0) persists after Restore and refresh');
  ok(await C.locator('section[aria-label="Client list"]').getByText('Alias Guard', { exact: true }).first().isVisible(), 'clients safety: restored client remains in Active after refresh');

  // A stale coach editor must fail closed instead of replacing newer results.
  // The held record no longer blocks the workspace: unrelated records keep
  // saving, and the failure shows as a review banner instead of a full block.
  await goToClientsList();
  await C.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().click();
  await C.getByRole('button', { name: 'Exercises', exact: true }).click();
  const serverWorkout = mock.db.workouts.find(x => x.id === w.id);
  const protectedReps = serverWorkout.data.blocks[0].reps;
  serverWorkout.updated_at = new Date(Date.now() + 10000).toISOString(); // another device, deliberately no event
  await C.locator('input[placeholder="8-10"]').first().fill('12');
  await C.locator('input[placeholder="8-10"]').first().blur();
  await C.getByRole('heading', { name: 'Some changes need review', exact: true }).waitFor();
  ok(serverWorkout.data.blocks[0].reps === protectedReps, 'stale editor cannot overwrite a newer workout version');

  // Conflict isolation: a held record must not block an unrelated client creation.
  await goToClientsList();
  await C.getByRole('button', { name: 'Add client', exact: true }).first().click();
  await C.getByPlaceholder('e.g., Jordan Taylor').fill('Isolation Guard');
  await C.getByPlaceholder('jordan.taylor@example.com').fill('isolation.guard@example.com');
  await C.locator('form').getByRole('button', { name: 'Add client', exact: true }).click();
  await C.getByRole('button', { name: 'Close', exact: true }).last().click();
  await persistedClient(c => c.email === 'isolation.guard@example.com');
  ok(Boolean(mock.db.clients.find(c => c.email === 'isolation.guard@example.com')),
    'conflict isolation: unrelated client creation still saves while another record is held');
  ok(await C.getByRole('heading', { name: 'Some changes need review', exact: true }).isVisible(),
    'conflict isolation: the held record stays visible for review after another record saved');
  await C.getByRole('button', { name: 'Reload latest data', exact: true }).click();
  await C.getByRole('heading', { name: 'Clients', exact: true }).waitFor();

  // Head coach team management: one directory, three-dot actions, preserved history.
  mock.db.teamHeadEnabled=true;
  const teamId='c0000000-0000-4000-8000-000000000081';
  mock.db.users.push({id:teamId,email:'team-ui@example.invalid',password:'teampass123',confirmed:true,meta:{}});
  mock.db.profiles.push({id:teamId,role:'coach',display_name:'Team UI Coach',client_id:null});
  mock.db.program_templates.push({id:'team-ui-template',owner_id:teamId,data:{id:'team-ui-template',name:'Team Strength',scope:'week',days:[]},created_at:new Date().toISOString()});
  const T=await open({width:390,height:844});
  await T.getByRole('tab',{name:'I’m the coach'}).click();
  await T.getByLabel('Email',{exact:true}).fill('coach@example.com');
  await T.getByLabel('Password',{exact:true}).fill('coachpass1');
  await T.getByRole('button',{name:'Sign in',exact:true}).click();
  await T.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  await T.getByRole('button',{name:'Coaches',exact:true}).click();
  await T.getByRole('heading',{name:'Coaches',exact:true}).waitFor();
  ok(await T.getByText('Manage coaches',{exact:true}).count()===0,'coach manager is a dedicated workspace, not a Clients popover');
  const team=T.getByRole('region',{name:'Coach team'});
  await team.getByText('Team UI Coach',{exact:true}).waitFor();
  await team.getByRole('button',{name:'More actions for Team UI Coach',exact:true}).click();
  await T.getByRole('menuitem',{name:'Edit name',exact:true}).click();
  await team.getByLabel('Coach display name').fill('Team UI Renamed');
  await team.getByRole('button',{name:'Save name',exact:true}).click();
  await team.getByText('Team UI Renamed',{exact:true}).waitFor();
  const row=team.locator('li').filter({hasText:'Team UI Renamed'});
  await row.getByRole('button',{name:'0 clients · 1 templates',exact:true}).click();
  await row.getByText('Team Strength',{exact:false}).waitFor();
  await row.getByRole('button',{name:'More actions for Team UI Renamed',exact:true}).click();
  T.once('dialog',dialog=>dialog.accept());
  await T.getByRole('menuitem',{name:'Archive',exact:true}).click();
  await team.getByText('Coach updated.',{exact:true}).waitFor();
  ok(mock.db.profiles.find(p=>p.id===teamId).role==='archived_coach','head can archive an empty coach');
  await team.getByLabel('Show inactive').check();
  await row.getByText('Archived',{exact:true}).waitFor();
  await row.getByRole('button',{name:'More actions for Team UI Renamed',exact:true}).click();
  await T.getByRole('menuitem',{name:'Restore',exact:true}).click();
  await row.getByText('Active',{exact:true}).waitFor();
  // Transfer from head to coach, confirm the recipient and data, and transfer back.
  const headUser=mock.db.users.find(u=>u.email==='coach@example.com');
  const headRow=team.locator('li').filter({has:T.getByText(headUser.email,{exact:true})});
  await headRow.getByRole('button',{name:/clients · .* templates/}).click();
  const clientLine=headRow.locator('div.flex.items-center.justify-between').filter({hasText:'Alias Guard'});
  await clientLine.getByRole('button',{name:'Transfer',exact:true}).click();
  await team.getByLabel('Destination coach').selectOption(teamId);
  T.once('dialog',dialog=>dialog.accept());
  await team.getByRole('button',{name:'Confirm transfer',exact:true}).click();
  await team.getByText(/Client transferred/).waitFor();
  ok(mock.db.clients.find(c=>c.id===aliasRow.id).coach_id===teamId,'head assigns a client to a subordinate coach');
  if (await row.getByRole('button',{name:'1 clients · 1 templates',exact:true}).getAttribute('aria-expanded')!=='true') {
    await row.getByRole('button',{name:'1 clients · 1 templates',exact:true}).click();
  }
  await row.getByText('Alias Guard',{exact:true}).waitFor();
  await row.getByRole('button',{name:'Transfer',exact:true}).click();
  await team.getByLabel('Destination coach').selectOption(headUser.id);
  T.once('dialog',dialog=>dialog.accept());
  const [transferResponse]=await Promise.all([
    T.waitForResponse(r=>r.url().endsWith('/rpc/pf_transfer_team_client')&&r.request().method()==='POST'),
    team.getByRole('button',{name:'Confirm transfer',exact:true}).click()
  ]);
  ok(transferResponse.ok()&&mock.db.clients.find(c=>c.id===aliasRow.id).coach_id===headUser.id&&Boolean(mock.db.clientFiles[`${aliasRow.id}/clip.webm`]),'transfer back preserves client identity and media');
  // Verify the full roster is restored after reloading, without racing the RPC.
  await reloadSettled(T);
  await T.getByRole('heading',{name:'Coaches',exact:true}).waitFor();
  await T.getByRole('button',{name:'Clients',exact:true}).click();
  await T.locator('section[aria-label="Client list"]').getByText('Alias Guard',{exact:true}).first().waitFor();
  const roster=T.getByRole('region',{name:'Client list'});
  ok(await roster.getByText(/Phase [1-4]/).count()===0,'client list omits phase subtitles');
  ok(await T.getByText('Manage coaches',{exact:true}).count()===0,'Clients contains no coach management button');
  await T.getByRole('button',{name:'Coaches',exact:true}).click();
  await team.getByLabel('Show inactive').check();
  await row.getByRole('button',{name:'More actions for Team UI Renamed',exact:true}).click();
  T.once('dialog',dialog=>dialog.accept());
  await T.getByRole('menuitem',{name:'Remove from team',exact:true}).click();
  await team.getByText('Coach removed. You can invite this email again.',{exact:true}).waitFor();
  await row.waitFor({state:'hidden'});
  ok(mock.db.profiles.find(p=>p.id===teamId).role==='removed_coach'&&mock.db.users.some(u=>u.id===teamId)&&mock.db.program_templates.some(t=>t.owner_id===teamId),'removed coach disappears while account and templates remain intact');
  await team.getByLabel('Coach email',{exact:true}).fill('team-ui@example.invalid');
  ok(await team.getByRole('button',{name:'Invite coach',exact:true}).isEnabled(),'same removed coach email can be invited again');
  await team.getByRole('button',{name:'Invite coach',exact:true}).click();
  await team.getByText(/Invitation sent/).waitFor();
  const reInvite=mock.db.emails.filter(e=>e.kind==='coach-invite'&&e.to==='team-ui@example.invalid');
  ok(reInvite.length===1&&mock.db.profiles.find(p=>p.id===teamId).role==='removed_coach','fresh email sent once without restoring access prematurely');
  await team.getByText('Pending invitation',{exact:true}).waitFor();
  if(reInvite.length!==1) throw Error('Expected one reinvitation email');
  const RI=await open({width:390,height:844});
  await RI.goto('http://localhost:'+PORT+'/?invite='+encodeURIComponent(reInvite[0].token)+'&inviteRole=coach&inviteType=magiclink');
  await RI.getByRole('heading',{name:'Accept your invitation'}).waitFor();
  ok(await RI.getByLabel('Invited email',{exact:true}).inputValue()==='team-ui@example.invalid','reinvitation fixes the original email');
  ok(await RI.getByRole('button',{name:'Create password & continue',exact:true}).isDisabled(),'reinvitation requires password');
  await RI.getByLabel('Create password',{exact:true}).fill('fresh-team-password');
  await RI.getByLabel('Confirm password',{exact:true}).fill('fresh-team-password');
  await RI.getByRole('button',{name:'Create password & continue',exact:true}).click();
  await RI.getByRole('heading',{name:'Clients',exact:true}).waitFor();
  ok(mock.db.profiles.find(p=>p.id===teamId).role==='coach'&&mock.db.users.find(u=>u.id===teamId).password==='fresh-team-password'&&mock.db.program_templates.some(t=>t.owner_id===teamId),'reinvite activation restores coach access with new password and preserved identity');
  RI.errors.forEach(e=>C.errors.push(e));
  await RI.context().close();
  ok(await T.evaluate(()=>document.documentElement.scrollWidth-innerWidth)===0,'team manager fits mobile viewport');
  T.errors.forEach(e=>C.errors.push(e));
  await T.context().close();

  /* ---------------- durable recovery of unsaved changes ---------------- */
  // An edit that never reached the server (the page closed before the debounced
  // flush) must survive as an account-scoped local draft, surface exactly once
  // on the next load, and be applied only on an explicit restore — never
  // automatically, never as a stale overwrite.
  const newRecoveryPage = async () => {
    const page = await C.context().newPage();
    page.errors = [];
    page.on('pageerror', (e) => { console.error('recovery page error at request', mock.log.length, e.message); page.errors.push(e.message); });
    // Start every recovery page from the default workspace view: persisted UI
    // state (last tab, last open client, last section) must not decide where
    // the page lands. Only UI keys are cleared — the stored account draft is
    // never touched.
    await page.addInitScript(() => {
      for (const key of ['pf.coachTab', 'pf.clientOpen', 'pf.clientSection', 'pf.clientId']) {
        try { window.localStorage.removeItem(key); } catch { /* storage optional */ }
      }
    });
    return page;
  };
  const openRecoveryBuilder = async (page) => {
    await page.goto(`http://localhost:${PORT}/`);
    await page.getByRole('heading', { name: 'Clients' }).waitFor({ timeout: 15000 });
    // A single desktop click only highlights the roster row; the documented
    // double-click opens the client workspace at Exercises. Use it so the
    // previously selected client can never decide where this page ends up.
    await page.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().dblclick();
    await page.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 });
    return page.getByLabel('Sets', { exact: true }).first();
  };
  const RC = await newRecoveryPage();
  const setsRC = await openRecoveryBuilder(RC);
  // Offline makes the interrupted session deterministic: no request can save it.
  await goOffline(RC);
  await setsRC.fill('13');
  await setsRC.blur();
  const rcJournal = await RC.evaluate(() => Object.keys(localStorage).filter(key => key.includes('pf.cloud.pending.v1.') && key.includes('.tab.') && !key.endsWith('.review')).find(key => {
    try { return JSON.parse(localStorage.getItem(key)).workouts.some(entry => JSON.parse(entry.row).data.blocks[0].sets === 13); } catch { return false; }
  }));
  ok(Boolean(rcJournal), 'offline edit has its own document journal');
  await C.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  ok(await RC.evaluate(key => localStorage.getItem(key) !== null, rcJournal), 'another active tab cannot clear the offline document journal');
  await RC.close(); // unexpected browser closure with the work unsaved
  await C.context().setOffline(false);
  ok(mock.db.workouts.find(x => x.id === w.id)?.data.blocks[0].sets !== 13, 'closed session never wrote the offline edit');
  const RR = await newRecoveryPage();
  await RR.goto(`http://localhost:${PORT}/`);
  await RR.getByText('Unsaved changes kept from your last session').waitFor({ timeout: 15000 });
  ok(true, 'interrupted session surfaces its draft once on the next load');
  await RR.getByRole('button', { name: 'Restore unsaved changes', exact: true }).click();
  await RR.getByText('Unsaved changes kept from your last session').waitFor({ state: 'hidden' });
  await RR.waitForFunction(() => !!Array.from(document.querySelectorAll('[role=status]')).find(e=>e.textContent.trim()==='Saved'), null, {timeout:15000});
  ok(mock.db.workouts.find(x => x.id === w.id)?.data.blocks[0].sets === 13, 'explicit restore persists the recovered edit through the normal save path');
  RC.errors.forEach(e=>C.errors.push(e));
  await settle(RR.context());
  await RR.close();
  // A draft awaiting a decision must never be discarded silently, and discard
  // must not write anything to the server.
  const RD = await newRecoveryPage();
  const setsRD = await openRecoveryBuilder(RD);
  await goOffline(RD);
  await setsRD.fill('9');
  await setsRD.blur();
  await RD.close();
  await C.context().setOffline(false);
  const RE = await newRecoveryPage();
  await RE.goto(`http://localhost:${PORT}/`);
  await RE.getByText('Unsaved changes kept from your last session').waitFor({ timeout: 15000 });
  await RE.getByRole('button', { name: 'Discard', exact: true }).click();
  await RE.getByText('Unsaved changes kept from your last session').waitFor({ state: 'hidden' });
  await RE.waitForTimeout(1500);
  ok(mock.db.workouts.find(x => x.id === w.id)?.data.blocks[0].sets === 13, 'discarding the draft writes nothing to the server');
  RD.errors.forEach(e=>C.errors.push(e));
  RR.errors.forEach(e=>C.errors.push(e));
  RE.errors.forEach(e=>C.errors.push(e));
  await RE.close();

  /* ---------------- scoped hydration and failed-page recovery ---------------- */
  const oldCasey = Array.from({ length: 61 }, (_, i) => {
    const day = new Date();
    day.setDate(day.getDate() - 80 - i);
    const date = iso(day);
    const id = 'scoped-history-' + i;
    return { id, client_id: caseyRow.id, date, updated_at: new Date().toISOString(),
      data: { id, date, title: 'Scoped historical workout', focus: 'Synthetic', status: 'completed', blocks: [] } };
  });
  mock.db.workouts.push(...oldCasey);
  const scopeStart = mock.log.length;
  const scopedPage = await newRecoveryPage();
  await scopedPage.goto(`http://localhost:${PORT}/`);
  const scopeRoster = scopedPage.getByRole('region', { name: 'Client list' });
  await scopeRoster.getByText('Ryan Lee', { exact: true }).first().waitFor();
  const scopeRequests = mock.log.slice(scopeStart);
  ok(scopeRequests.some(entry => entry.startsWith('GET /rest/v1/rpc/pf_roster_summaries')) &&
    !scopeRequests.some(entry => entry.startsWith('GET /rest/v1/workouts?')),
    'scoped roster never transports the whole roster workout table');
  mock.db.failHistoryCursorFor = caseyRow.id;
  await scopeRoster.getByText('Casey Pri', { exact: true }).first().dblclick();
  await scopedPage.getByRole('button', { name: 'Try again', exact: true }).waitFor();
  ok(await scopedPage.getByRole('heading', { name: 'Workout Builder' }).count() === 0,
    'a failed later history page never enables editing from a partial baseline');
  mock.db.failHistoryCursorFor = null;
  await scopedPage.getByRole('button', { name: 'Try again', exact: true }).click();
  await scopedPage.getByRole('heading', { name: 'Workout Builder' }).waitFor();
  const selectedHistoryRequests = mock.log.slice(scopeStart).filter(entry =>
    entry.startsWith('GET /rest/v1/rpc/pf_client_workouts?') && entry.includes(caseyRow.id));
  ok(selectedHistoryRequests.filter(entry => entry.includes('p_before_date=')).length >= 2 &&
    oldCasey.every(row => mock.db.workouts.some(actual => actual.id === row.id)),
    'scoped retry follows the keyset and preserves all 61 history records');
  scopedPage.errors.forEach(error => C.errors.push(error));
  await scopedPage.close();

  mock.db.legacyRoster = true;
  const fallbackStart = mock.log.length;
  const fallbackPage = await newRecoveryPage();
  await fallbackPage.goto(`http://localhost:${PORT}/`);
  await fallbackPage.getByRole('region', { name: 'Client list' }).getByText('Ryan Lee', { exact: true }).first().waitFor();
  const fallbackRequests = mock.log.slice(fallbackStart);
  ok(fallbackRequests.some(entry => entry.startsWith('GET /rest/v1/rpc/pf_roster_summaries')) &&
    fallbackRequests.some(entry => entry.startsWith('GET /rest/v1/workouts?')),
    'older schema still loads through the bounded legacy path when the summary RPC is absent');
  fallbackPage.errors.forEach(error => C.errors.push(error));
  await fallbackPage.close();
  mock.db.legacyRoster = false;

  // W01: a session with recorded results is deleted only through the explicit
  // warning button, and a stale confirmation never follows a date/client change.
  const delPage = await newRecoveryPage();
  await openRecoveryBuilder(delPage);
  const waitForWorkoutGone = async (id) => {
    const stop = Date.now() + 10_000;
    while (Date.now() < stop) {
      if (!mock.db.workouts.some(x => x.id === id)) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return false;
  };
  const currentW = mock.db.workouts.find(x => x.id === w.id);
  const resultBlock = currentW.data.blocks.find(b => Array.isArray(b.loggedSets) &&
    b.loggedSets.some(s => s.completed || s.reps != null || s.durationSec != null ||
      s.durationLeftSec != null || s.durationRightSec != null)) ?? currentW.data.blocks[0];
  ok(Boolean(resultBlock), 'W01 result fixture has a movement with recorded results');
  const blocksBeforeRemove = JSON.stringify(currentW.data.blocks);
  const workoutIdsBeforeRemove = mock.db.workouts.map(x => x.id).sort().join(',');
  const protectedBlock = delPage.locator('[data-editor-exercise]').filter({ hasText: resultBlock.name }).first();
  await protectedBlock.getByRole('button', { name: 'Remove exercise', exact: true }).click();
  ok(await delPage.getByText(/already has recorded results — it was not removed/).isVisible(),
    'removing an exercise with recorded results is refused');
  await delPage.waitForTimeout(700);
  ok(JSON.stringify(mock.db.workouts.find(x => x.id === w.id)?.data.blocks) === blocksBeforeRemove,
    'refused removal keeps the exercise and every recorded result');
  ok(mock.db.workouts.map(x => x.id).sort().join(',') === workoutIdsBeforeRemove,
    'refused removal never deletes another session');
  await delPage.reload();
  const reloadLandedOnBuilder = await delPage.getByRole('heading', { name: 'Workout Builder' })
    .waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
  if (!reloadLandedOnBuilder) await openRecoveryBuilder(delPage);
  const protectedAfter = delPage.locator('[data-editor-exercise]').filter({ hasText: resultBlock.name }).first();
  ok(await protectedAfter.isVisible() &&
    JSON.stringify(mock.db.workouts.find(x => x.id === w.id)?.data.blocks) === blocksBeforeRemove,
    'refused removal remains stable after reload');
  ok(await protectedAfter.getByText(/Logged:/).isVisible(), 'recorded result remains visible after reload');
  await delPage.getByRole('button', { name: 'Workout actions' }).click();
  await delPage.getByRole('menuitem', { name: 'Delete workout', exact: true }).click();
  ok(await delPage.getByText('This session has recorded results. Deleting removes them permanently.', { exact: true }).isVisible(),
    'delete warning appears for a session with recorded results');
  const deleteResults = delPage.getByRole('button', { name: 'Delete workout and its results', exact: true });
  ok(await deleteResults.isVisible(), 'delete with results uses an explicit confirmation button');
  await delPage.getByRole('button', { name: 'Cancel', exact: true }).click();
  ok(mock.db.workouts.some(x => x.id === w.id), 'cancel keeps the session with its results');

  await delPage.getByRole('button', { name: 'Workout actions' }).click();
  await delPage.getByRole('menuitem', { name: 'Delete workout', exact: true }).click();
  const delBoard = delPage.getByRole('region', { name: 'Weekly workout overview' });
  await delBoard.locator('article[data-day-selected="false"] button[aria-pressed]').first().click();
  ok(await delPage.getByRole('button', { name: 'Confirm delete workout', exact: true }).count() === 0 &&
    await deleteResults.count() === 0, 'changing the date clears the stale delete confirmation');
  await delBoard.locator('article[data-day-today="true"] button[aria-current="date"]').click();
  ok(await delPage.getByRole('button', { name: 'Confirm delete workout', exact: true }).count() === 0 &&
    await deleteResults.count() === 0, 'returning to the day does not resurrect a stale confirmation');
  ok(mock.db.workouts.some(x => x.id === w.id), 'changing the date never deletes the session');

  await delPage.getByRole('button', { name: 'Workout actions' }).click();
  await delPage.getByRole('menuitem', { name: 'Delete workout', exact: true }).click();
  ok(await deleteResults.isVisible(), 'stale client setup has the delete confirmation');
  await delPage.getByRole('button', { name: 'All clients' }).click();
  await delPage.locator('section[aria-label="Client list"]').getByText('Casey Pri', { exact: true }).first().dblclick();
  await delPage.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 });
  ok(await delPage.getByRole('button', { name: 'Confirm delete workout', exact: true }).count() === 0 &&
    await deleteResults.count() === 0, 'changing the client clears the stale delete confirmation');
  ok(mock.db.workouts.some(x => x.id === w.id), 'changing the client never deletes the first client session');
  await delPage.getByRole('button', { name: 'All clients' }).click();
  await delPage.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().dblclick();
  await delPage.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 });
  await delPage.getByRole('button', { name: 'Workout actions' }).click();
  await delPage.getByRole('menuitem', { name: 'Delete workout', exact: true }).click();
  await deleteResults.click();
  ok(await waitForWorkoutGone(w.id), 'confirmed delete removes the session with results from the server');
  ok(await delPage.getByText('Rest day', { exact: true }).first().isVisible(), 'deleted session leaves the day empty');
  delPage.errors.forEach(error => C.errors.push(error));
  await delPage.close();

  /* ---------------- safe week copy: occupied destinations survive ---------------- */
  // The exact coach path: Workout actions → Copy week to next week, verified
  // against the real cloud store and the mock server rows, never unit-only.
  const toISO = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const parseISO = (date) => {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const addDaysISO = (date, n) => {
    const d = parseISO(date);
    d.setDate(d.getDate() + n);
    return toISO(d);
  };
  const mondayOf = (date) => {
    const d = parseISO(date);
    return addDaysISO(date, -((d.getDay() + 6) % 7));
  };
  // Two weeks ahead keeps the copied week clear of every earlier fixture date.
  const copySourceMon = addDaysISO(mondayOf(today), 14);
  const copySourceWed = addDaysISO(copySourceMon, 2);
  const copySourceFri = addDaysISO(copySourceMon, 4);
  const copyDestMon = addDaysISO(copySourceMon, 7);
  const copyDestWed = addDaysISO(copyDestMon, 2);
  const copyDestFri = addDaysISO(copyDestMon, 4);
  const copySet = (setNumber, kg, reps, completed, extra = {}) => ({ setNumber, kg, reps, completed, ...extra });
  mock.db.workouts.push(
    {
      id: 'copy-src-mon', client_id: ryanRow.id, date: copySourceMon, updated_at: new Date().toISOString(),
      data: {
        id: 'copy-src-mon', date: copySourceMon, title: 'Week Copy Source Mon', focus: 'Strength',
        coachNotes: 'Keep the tempo', durationMin: 45, status: 'planned',
        blocks: [
          { id: 'copy-src-a1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
            loadKg: 30, restSec: 90, notes: 'Brace before each rep',
            loggedSets: [copySet(1, 30, 10, true), copySet(2, 30, null, false), copySet(3, 30, null, false)], rpe: 8 },
          { id: 'copy-src-a2', exerciseId: 'ex-push-up', name: 'Push-up', sets: 2, reps: '12',
            loadKg: 0, restSec: 60, notes: 'Slow lowering', supersetWithPrevious: true,
            loggedSets: [copySet(1, 0, 12, true), copySet(2, 0, null, false)] }
        ]
      }
    },
    {
      id: 'copy-src-wed', client_id: ryanRow.id, date: copySourceWed, updated_at: new Date().toISOString(),
      data: {
        id: 'copy-src-wed', date: copySourceWed, title: 'Week Copy Source Wed', focus: 'Mobility', status: 'planned',
        blocks: [
          { id: 'copy-src-w1', exerciseId: 'manual:week copy stretch', name: 'Week copy stretch',
            sets: 2, reps: '30s', loadKg: 0, restSec: 45, notes: 'Breathe slowly',
            loggedSets: [copySet(1, null, null, false), copySet(2, null, null, false)] }
        ]
      }
    },
    {
      id: 'copy-src-fri', client_id: ryanRow.id, date: copySourceFri, updated_at: new Date().toISOString(),
      data: {
        id: 'copy-src-fri', date: copySourceFri, title: 'Week Copy Source Fri', status: 'planned',
        blocks: [
          { id: 'copy-src-f1', exerciseId: 'ex-bike', name: 'Bike', sets: 1, reps: '10',
            loadKg: 0, restSec: 0, notes: 'Easy spin', loggedSets: [] }
        ]
      }
    },
    {
      id: 'copy-dest-mon', client_id: ryanRow.id, date: copyDestMon, updated_at: new Date().toISOString(),
      data: {
        id: 'copy-dest-mon', date: copyDestMon, title: 'Coach Destination Plan', focus: 'Keep this',
        coachNotes: 'Do not overwrite this session', durationMin: 55, status: 'completed',
        completedAt: `${copyDestMon}T18:00:00.000Z`, sessionRpe: 8, clientFeedback: 'Felt strong',
        blocks: [
          { id: 'copy-dest-b1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 2, reps: '8',
            loadKg: 24, restSec: 90, notes: 'Existing note',
            loggedSets: [copySet(1, 24, 8, true, { durationSec: 45 }), copySet(2, 24, 8, true)],
            rpe: 8, pain: false, clientNote: 'Good session' },
          { id: 'copy-dest-b2', exerciseId: 'ex-row', name: 'Row', sets: 2, reps: '10', loadKg: 20,
            restSec: 60, notes: 'Existing superset', supersetWithPrevious: true,
            loggedSets: [copySet(1, 20, 10, true), copySet(2, 20, 10, true)] }
        ]
      }
    },
    {
      id: 'copy-dest-fri', client_id: ryanRow.id, date: copyDestFri, updated_at: new Date().toISOString(),
      data: {
        id: 'copy-dest-fri', date: copyDestFri, title: 'Coach Friday Plan', focus: 'Conditioning',
        coachNotes: 'Coach wrote this day', status: 'planned',
        blocks: [
          { id: 'copy-dest-f1', exerciseId: 'ex-bike', name: 'Bike', sets: 1, reps: '20',
            loadKg: 0, restSec: 0, notes: 'Coach planned this', loggedSets: [] }
        ]
      }
    }
  );
  const otherClientsBefore = JSON.stringify(mock.db.workouts.filter((row) => row.client_id !== ryanRow.id));
  const sourceWeekBefore = JSON.stringify(
    mock.db.workouts.filter((row) => ['copy-src-mon', 'copy-src-wed', 'copy-src-fri'].includes(row.id))
  );
  const occupiedCompletedBefore = JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-mon'));
  const occupiedPlannedBefore = JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-fri'));

  const showWeek = async (page, weekMonday) => {
    // The builder keeps the last edited week; navigate explicitly until the
    // requested Monday card is on screen.
    for (let step = 0; step < 6; step++) {
      if (await page.locator(`[data-day-date="${weekMonday}"]`).count()) return;
      await page.getByRole('button', { name: 'Next week', exact: true }).click();
    }
    throw Error(`Week ${weekMonday} never appeared on the weekly board`);
  };
  const openCopyWeekBuilder = async (page) => {
    await page.goto(`http://localhost:${PORT}/`);
    await page.getByRole('region', { name: 'Client list' }).getByText('Ryan Lee', { exact: true }).first().waitFor();
    await page.locator('section[aria-label="Client list"]').getByText('Ryan Lee', { exact: true }).first().dblclick();
    await page.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 });
  };
  const workoutWrites = () =>
    mock.log.filter((entry) => /^(POST|PATCH|DELETE) \/rest\/v1\/(workouts|rpc\/save_coach_workout_batch)/.test(entry)).length;

  const WC = await newRecoveryPage();
  await openCopyWeekBuilder(WC);
  await showWeek(WC, copySourceMon);
  ok((await WC.locator(`[data-day-date="${copySourceMon}"]`).getByText('Week Copy Source Mon').count()) === 1,
    'week copy: the source week is visible before copying');

  const writesBeforeCopy = workoutWrites();
  await WC.getByRole('button', { name: 'Workout actions' }).click();
  await WC.getByRole('menuitem', { name: 'Copy week to next week' }).click();
  await WC.getByText(/Copied 1 workout to/).waitFor();
  await WC.getByText(/2 skipped/).waitFor();
  await WC.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });

  const copiedWed = mock.db.workouts.find((row) => row.client_id === ryanRow.id && row.date === copyDestWed);
  ok(!!copiedWed && copiedWed.id !== 'copy-src-wed' &&
    copiedWed.data.title === 'Week Copy Source Wed' && copiedWed.data.status === 'planned' &&
    copiedWed.data.focus === 'Mobility' &&
    JSON.stringify(copiedWed.data.blocks.map((b) => [b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes])) ===
      JSON.stringify([['manual:week copy stretch', 'Week copy stretch', 2, '30s', 0, 45, 'Breathe slowly']]) &&
    copiedWed.data.blocks.every((b) => b.id !== 'copy-src-w1' &&
      b.loggedSets.every((s) => !s.completed && s.reps === null && s.durationSec === undefined)),
    'week copy: the empty destination day receives the copied workout with its exact prescription, fresh IDs and no source results');
  ok(workoutWrites() - writesBeforeCopy === 1,
    'week copy: only the one new destination row is written to the cloud');

  ok(JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-mon')) === occupiedCompletedBefore,
    'week copy: a destination day with recorded results, feedback and notes stays byte-for-byte');
  ok(JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-fri')) === occupiedPlannedBefore,
    'week copy: a planned destination day is skipped instead of receiving appended blocks');
  ok(JSON.stringify(mock.db.workouts.filter((row) => ['copy-src-mon', 'copy-src-wed', 'copy-src-fri'].includes(row.id))) === sourceWeekBefore,
    'week copy: the source week stays byte-for-byte');
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id !== ryanRow.id)) === otherClientsBefore,
    'week copy: other clients stay untouched');
  ok(mock.db.workouts.filter((row) => row.client_id === ryanRow.id && row.date === copyDestWed).length === 1,
    'week copy: the destination day holds exactly one workout (no duplicates)');

  // Repeating the same copy changes nothing and sends no workout writes.
  const afterFirstCopy = JSON.stringify(mock.db.workouts);
  const writesAfterCopy = workoutWrites();
  await WC.getByRole('button', { name: 'Workout actions' }).click();
  await WC.getByRole('menuitem', { name: 'Copy week to next week' }).click();
  await WC.getByText(/Copied 0 workouts to/).waitFor();
  await WC.getByText(/3 skipped/).waitFor();
  await WC.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
  ok(JSON.stringify(mock.db.workouts) === afterFirstCopy,
    'week copy: repeating the copy changes nothing and creates no duplicates');
  ok(workoutWrites() === writesAfterCopy, 'week copy: a repeated copy sends no workout writes');

  // The explicit replace action stays separate: a confirmed replace only
  // touches unlogged planned days and still keeps a day with results.
  WC.once('dialog', (dialog) => dialog.accept());
  await WC.getByRole('button', { name: 'Workout actions' }).click();
  await WC.getByRole('menuitem', { name: 'Replace next week with a copy' }).click();
  await WC.getByText(/Copied 2 workouts to/).waitFor();
  ok(JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-mon')) === occupiedCompletedBefore,
    'week copy: explicit replace still keeps a destination day with recorded results');
  ok(mock.db.workouts.find((row) => row.client_id === ryanRow.id && row.date === copyDestWed)?.id === copiedWed.id &&
    mock.db.workouts.filter((row) => row.client_id === ryanRow.id && row.date === copyDestWed).length === 1,
    'week copy: explicit replace keeps the destination row identity without duplicates');
  await WC.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });

  // The preserved and replaced days stay on screen, and a fresh session reads
  // everything back from the server: nothing was only in the page that
  // performed the copy.
  await showWeek(WC, copyDestMon);
  ok((await WC.locator(`[data-day-date="${copyDestMon}"]`).getByText('Coach Destination Plan').count()) === 1,
    'week copy: the preserved destination day is shown in the weekly board');
  ok((await WC.locator(`[data-day-date="${copyDestWed}"]`).getByText('Week Copy Source Wed').count()) === 1,
    'week copy: the copied workout appears on its destination day');
  WC.errors.forEach((error) => C.errors.push(error));
  await settle(WC.context());
  await WC.close();
  const WD = await newRecoveryPage();
  await openCopyWeekBuilder(WD);
  await showWeek(WD, copyDestMon);
  ok((await WD.locator(`[data-day-date="${copyDestMon}"]`).getByText('Coach Destination Plan').count()) === 1 &&
    (await WD.locator(`[data-day-date="${copyDestWed}"]`).getByText('Week Copy Source Wed').count()) === 1 &&
    (await WD.locator(`[data-day-date="${copyDestFri}"]`).getByText('Week Copy Source Fri').count()) === 1,
    'week copy: preserved and replaced days persist in a fresh session');
  ok(JSON.stringify(mock.db.workouts.find((row) => row.id === 'copy-dest-mon')) === occupiedCompletedBefore,
    'week copy: the occupied destination row still matches the original bytes');
  WD.errors.forEach((error) => C.errors.push(error));
  await settle(WD.context());
  await WD.close();

  /* ---------------- W01 multi-select clipboard across clients ---------------- */
  // The real coach path: select several days on the board, copy them to another
  // client's arbitrary week (an occupied day stays byte-for-byte), repeat with no
  // duplicate or extra write, and confirm Move stays inside one client.
  const selectionSourceMon = addDaysISO(mondayOf(today), 28);
  const selectionSourceTue = addDaysISO(selectionSourceMon, 1);
  const selectionSourceWed = addDaysISO(selectionSourceMon, 2);
  const selectionTargetMon = addDaysISO(mondayOf(today), 35);
  const selectionTargetTue = addDaysISO(selectionTargetMon, 1);
  const selectionTargetWed = addDaysISO(selectionTargetMon, 2);
  mock.db.workouts.push(
    {
      id: 'sel-src-mon', client_id: ryanRow.id, date: selectionSourceMon, updated_at: new Date().toISOString(),
      data: {
        id: 'sel-src-mon', date: selectionSourceMon, title: 'Selection Copy Mon', focus: 'Strength',
        coachNotes: 'Keep the tempo', durationMin: 40, status: 'planned',
        blocks: [
          { id: 'sel-src-a1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
            loadKg: 30, restSec: 90, notes: 'Brace before each rep',
            loggedSets: [copySet(1, 30, null, false), copySet(2, 30, null, false), copySet(3, 30, null, false)] },
          { id: 'sel-src-a2', exerciseId: 'ex-push-up', name: 'Push-up', sets: 2, reps: '12',
            loadKg: 0, restSec: 60, notes: 'Slow lowering', supersetWithPrevious: true,
            loggedSets: [copySet(1, null, null, false), copySet(2, null, null, false)] }
        ]
      }
    },
    {
      id: 'sel-src-tue', client_id: ryanRow.id, date: selectionSourceTue, updated_at: new Date().toISOString(),
      data: {
        id: 'sel-src-tue', date: selectionSourceTue, title: 'Selection Copy Tue', focus: 'Conditioning',
        coachNotes: 'Own it', durationMin: 30, status: 'completed',
        completedAt: `${selectionSourceTue}T18:00:00.000Z`, sessionRpe: 8, clientFeedback: 'Felt strong',
        blocks: [
          { id: 'sel-src-t1', exerciseId: 'ex-row', name: 'Row', sets: 2, reps: '10',
            loadKg: 20, restSec: 60, notes: 'Squeeze', rpe: 8,
            loggedSets: [copySet(1, 20, 10, true), copySet(2, 20, 9, true)] }
        ]
      }
    },
    {
      id: 'sel-src-wed', client_id: ryanRow.id, date: selectionSourceWed, updated_at: new Date().toISOString(),
      data: {
        id: 'sel-src-wed', date: selectionSourceWed, title: 'Selection Copy Wed', focus: 'Mobility',
        status: 'planned',
        blocks: [
          { id: 'sel-src-w1', exerciseId: 'ex-bike', name: 'Bike', sets: 1, reps: '10',
            loadKg: 0, restSec: 0, notes: 'Easy spin', loggedSets: [] }
        ]
      }
    },
    {
      id: 'sel-dest-wed', client_id: caseyRow.id, date: selectionTargetWed, updated_at: new Date().toISOString(),
      data: {
        id: 'sel-dest-wed', date: selectionTargetWed, title: 'Coach Kept Wed', focus: 'Keep this',
        coachNotes: 'Do not overwrite this session', durationMin: 55, status: 'completed',
        completedAt: `${selectionTargetWed}T18:00:00.000Z`, sessionRpe: 7, clientFeedback: 'Kept it',
        blocks: [
          { id: 'sel-dest-b1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 2, reps: '8',
            loadKg: 24, restSec: 90, notes: 'Existing note',
            loggedSets: [copySet(1, 24, 8, true), copySet(2, 24, 8, true)], rpe: 8 }
        ]
      }
    }
  );
  const selectionRyanBefore = JSON.stringify(mock.db.workouts.filter((row) => row.client_id === ryanRow.id));
  const selectionCaseyBefore = JSON.stringify(mock.db.workouts.filter((row) => row.client_id === caseyRow.id));
  const selectionOthersBefore = JSON.stringify(
    mock.db.workouts.filter((row) => row.client_id !== ryanRow.id && row.client_id !== caseyRow.id));
  const selectionOccupiedBefore = JSON.stringify(mock.db.workouts.find((row) => row.id === 'sel-dest-wed'));
  const selectionEmptyTargetId = 'sel-empty-target';
  const selectionFailTargetId = 'sel-load-fail';
  for (const [id, name, email] of [
    [selectionEmptyTargetId, 'Empty Target', 'empty.target@example.invalid'],
    [selectionFailTargetId, 'Load Fail Target', 'load.fail.target@example.invalid']
  ]) {
    mock.db.clients.push({
      ...caseyRow,
      id,
      email,
      updated_at: new Date().toISOString(),
      data: { ...caseyRow.data, id, name, email }
    });
  }

  const openNamedBuilder = async (page, name) => {
    await page.goto(`http://localhost:${PORT}/`);
    await page.getByRole('heading', { name: 'Clients' }).waitFor({ timeout: 15000 });
    await page.locator('section[aria-label="Client list"]').getByText(name, { exact: true }).first().dblclick();
    await page.getByRole('heading', { name: 'Workout Builder' }).waitFor({ timeout: 5000 });
  };
  const selectDays = async (page, weekdays) => {
    for (const weekday of weekdays) {
      await page.getByRole('button', { name: new RegExp('^Select ' + weekday + ' ') }).click();
    }
  };
  const selectionLogStart = mock.log.length;
  const selectionWritesBefore = workoutWrites();

  const SC = await newRecoveryPage();
  await openNamedBuilder(SC, 'Ryan Lee');
  await showWeek(SC, selectionSourceMon);
  ok((await SC.locator(`[data-day-date="${selectionSourceMon}"]`).getByText('Selection Copy Mon').count()) === 1,
    'selection copy: the source week is visible before copying');
  await selectDays(SC, ['Mon', 'Tue', 'Wed']);
  const selectionToolbar = SC.getByRole('toolbar', { name: 'Workout selection actions' });
  await selectionToolbar.getByText('3 selected', { exact: true }).waitFor();
  ok(await selectionToolbar.getByText('3 selected', { exact: true }).isVisible(),
    'selection copy: selecting three days shows the batch toolbar with its count');

  await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
  const selectionCopyDialog = SC.getByRole('dialog', { name: 'Copy selected workouts' });
  await selectionCopyDialog.waitFor();
  await selectionCopyDialog.getByLabel('Target client').selectOption({ label: 'Casey Pri' });
  await selectionCopyDialog.getByLabel('Target week').fill(selectionTargetWed);
  ok((await selectionCopyDialog.getByLabel('Target week').inputValue()) === selectionTargetWed,
    'selection copy: an arbitrary date picks that week for the copy');
  const selectionPreview = selectionCopyDialog.getByRole('list', { name: 'Copy preview' });
  await selectionPreview.getByText('Skip: destination has recorded results', { exact: true }).waitFor();
  ok(await selectionPreview.getByText('Will copy', { exact: true }).count() === 2 &&
    await selectionPreview.getByText('Skip: destination has recorded results', { exact: true }).count() === 1 &&
    await selectionCopyDialog.getByText('Will copy 2 workouts · skip 1.', { exact: true }).isVisible(),
    'selection copy: cross-client preview loads the destination and shows its real occupied day before copying');
  await selectionCopyDialog.getByRole('button', { name: 'Confirm copy' }).click();
  await SC.getByText('Copied 2; skipped 1.', { exact: true }).waitFor();
  await SC.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });

  const copiedSelectionMon = mock.db.workouts.find((row) => row.client_id === caseyRow.id && row.date === selectionTargetMon);
  const copiedSelectionTue = mock.db.workouts.find((row) => row.client_id === caseyRow.id && row.date === selectionTargetTue);
  ok(Boolean(copiedSelectionMon) && Boolean(copiedSelectionTue) &&
    copiedSelectionMon.id !== 'sel-src-mon' && copiedSelectionTue.id !== 'sel-src-tue' &&
    copiedSelectionMon.data.status === 'planned' && copiedSelectionTue.data.status === 'planned' &&
    copiedSelectionMon.data.title === 'Selection Copy Mon' && copiedSelectionMon.data.focus === 'Strength' &&
    copiedSelectionMon.data.coachNotes === 'Keep the tempo' && copiedSelectionMon.data.durationMin === 40 &&
    copiedSelectionTue.data.title === 'Selection Copy Tue' && copiedSelectionTue.data.focus === 'Conditioning' &&
    copiedSelectionTue.data.coachNotes === 'Own it' && copiedSelectionTue.data.durationMin === 30 &&
    copiedSelectionTue.data.completedAt === undefined && copiedSelectionTue.data.sessionRpe === undefined &&
    copiedSelectionTue.data.clientFeedback === undefined,
    'selection copy: empty destination days receive independent planned workouts with their exact metadata and no source results');
  ok(JSON.stringify((copiedSelectionMon?.data.blocks ?? []).map((b) => [
      b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes, b.supersetWithPrevious === true])) ===
      JSON.stringify([
        ['ex-goblet-squat', 'Goblet Squat', 3, '8-10', 30, 90, 'Brace before each rep', false],
        ['ex-push-up', 'Push-up', 2, '12', 0, 60, 'Slow lowering', true]
      ]) &&
    (copiedSelectionMon?.data.blocks ?? []).every((b) => b.id !== 'sel-src-a1' && b.id !== 'sel-src-a2' &&
      b.loggedSets.length === b.sets && b.rpe === undefined && b.pain === undefined && b.clientNote === undefined &&
      b.loggedSets.every((s) => s.completed === false && s.reps === null && s.durationSec === undefined &&
        s.durationLeftSec === undefined && s.durationRightSec === undefined && s.kg === (b.loadKg || null))) &&
    JSON.stringify((copiedSelectionTue?.data.blocks ?? []).map((b) => [
      b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes])) ===
      JSON.stringify([['ex-row', 'Row', 2, '10', 20, 60, 'Squeeze']]) &&
    copiedSelectionTue?.data.blocks?.[0]?.id !== 'sel-src-t1' &&
    (copiedSelectionTue?.data.blocks?.[0]?.loggedSets ?? []).every((s) => s.completed === false && s.reps === null && s.kg === 20) &&
    copiedSelectionTue?.data.blocks?.[0]?.rpe === undefined,
    'selection copy: every exercise, set, load, note and superset link is cloned with cleared client results');
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id === ryanRow.id)) === selectionRyanBefore,
    'selection copy: the source client calendar including recorded results stays byte-for-byte');
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id === caseyRow.id)) !== selectionCaseyBefore &&
    JSON.stringify(mock.db.workouts.find((row) => row.id === 'sel-dest-wed')) === selectionOccupiedBefore,
    'selection copy: the occupied destination day with results stays byte-for-byte');
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id !== ryanRow.id && row.client_id !== caseyRow.id)) === selectionOthersBefore,
    'selection copy: other clients stay untouched');
  ok(mock.db.workouts.filter((row) => row.client_id === caseyRow.id && row.date === selectionTargetMon).length === 1 &&
    mock.db.workouts.filter((row) => row.client_id === caseyRow.id && row.date === selectionTargetTue).length === 1 &&
    mock.db.workouts.filter((row) => row.client_id === caseyRow.id && row.date === selectionTargetWed).length === 1,
    'selection copy: each destination day holds exactly one workout (no duplicates)');
  const selectionWrites = mock.log.slice(selectionLogStart).filter((entry) =>
    /^(POST|PATCH|DELETE) \/rest\/v1\/(workouts|rpc\/save_coach_workout_batch)/.test(entry));
  ok(workoutWrites() > selectionWritesBefore && selectionWrites.length > 0 &&
    selectionWrites.every((entry) => entry.startsWith('POST ')),
    'selection copy: copied rows are written as new rows only (no update and no source delete)');
  ok(!mock.log.slice(selectionLogStart).some((entry) => entry.startsWith('DELETE ')),
    'selection copy: no delete request is sent while copying');
  const selectionCaseyAfterCopy = JSON.stringify(mock.db.workouts.filter((row) => row.client_id === caseyRow.id));
  const selectionWritesAfterCopy = workoutWrites();

  // Repeating the same cross-client copy: both copied days are occupied now, so
  // the preview marks them skipped and confirmation stays disabled.
  await selectDays(SC, ['Mon', 'Tue', 'Wed']);
  await selectionToolbar.getByText('3 selected', { exact: true }).waitFor();
  await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
  await selectionCopyDialog.waitFor();
  await selectionCopyDialog.getByLabel('Target client').selectOption({ label: 'Casey Pri' });
  await selectionCopyDialog.getByLabel('Target week').fill(selectionTargetWed);
  const repeatSelectionPreview = selectionCopyDialog.getByRole('list', { name: 'Copy preview' });
  await repeatSelectionPreview.getByText('Skip: already occupied', { exact: true }).first().waitFor();
  ok((await repeatSelectionPreview.getByText('Skip: already occupied', { exact: true }).count()) === 2 &&
    (await repeatSelectionPreview.getByText('Skip: destination has recorded results', { exact: true }).count()) === 1,
    'selection copy: a repeat previews the two occupied days and the protected day as skipped');
  ok(await selectionCopyDialog.getByRole('button', { name: 'Confirm copy' }).isDisabled(),
    'selection copy: a repeat with no empty destination cannot be confirmed');
  await selectionCopyDialog.getByRole('button', { name: 'Cancel' }).click();
  await selectionToolbar.getByRole('button', { name: 'Clear' }).click();
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id === caseyRow.id)) === selectionCaseyAfterCopy &&
    workoutWrites() === selectionWritesAfterCopy,
    'selection copy: a blocked repeat creates no duplicate and sends no extra writes');

  // Copying to a client whose roster summary has no workouts loads that client before the final preview.
  await selectDays(SC, ['Mon', 'Tue', 'Wed']);
  await selectionToolbar.getByText('3 selected', { exact: true }).waitFor();
  await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
  await selectionCopyDialog.waitFor();
  await selectionCopyDialog.getByLabel('Target client').selectOption({ label: 'Empty Target' });
  await selectionCopyDialog.getByLabel('Target week').fill(selectionTargetMon);
  const emptyPreview = selectionCopyDialog.getByRole('list', { name: 'Copy preview' });
  await emptyPreview.getByText('Will copy', { exact: true }).first().waitFor();
  ok(await emptyPreview.getByText('Will copy', { exact: true }).count() === 3 &&
    await selectionCopyDialog.getByText('Will copy 3 workouts.', { exact: true }).isVisible(),
    'selection copy: an empty destination client is loaded before the final preview');
  await selectionCopyDialog.getByRole('button', { name: 'Confirm copy' }).click();
  await SC.getByText('Copied 3; skipped 0.', { exact: true }).waitFor();
  await SC.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
  ok([selectionTargetMon, selectionTargetTue, selectionTargetWed].every((date) =>
      mock.db.workouts.filter((row) => row.client_id === selectionEmptyTargetId && row.date === date).length === 1) &&
    JSON.stringify(mock.db.workouts.filter((row) => row.client_id === ryanRow.id)) === selectionRyanBefore &&
    JSON.stringify(mock.db.workouts.find((row) => row.id === 'sel-dest-wed')) === selectionOccupiedBefore,
    'selection copy: empty target receives every selected day without touching source or occupied destinations');

  // A destination load failure keeps confirmation disabled and shows a retryable error.
  mock.db.failClientReadFor = selectionFailTargetId;
  await selectDays(SC, ['Mon']);
  await selectionToolbar.getByText('1 selected', { exact: true }).waitFor();
  await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
  await selectionCopyDialog.waitFor();
  await selectionCopyDialog.getByLabel('Target client').selectOption({ label: 'Load Fail Target' });
  await selectionCopyDialog.getByRole('alert').filter({ hasText: 'Unable to load the selected client' }).waitFor();
  ok(await selectionCopyDialog.getByRole('button', { name: 'Confirm copy' }).isDisabled(),
    'selection copy: a failed destination load shows an error and keeps confirm disabled');
  mock.db.failClientReadFor = null;
  await selectionCopyDialog.getByRole('button', { name: 'Retry loading client' }).click();
  await selectionCopyDialog.getByRole('list', { name: 'Copy preview' }).getByText('Will copy', { exact: true }).waitFor();
  ok(await selectionCopyDialog.getByRole('button', { name: 'Confirm copy' }).isEnabled(),
    'selection copy: retrying the destination load enables the preview and confirm');
  await selectionCopyDialog.getByRole('button', { name: 'Cancel' }).click();
  await selectionToolbar.getByRole('button', { name: 'Clear' }).click();

  // Move selected supports both an in-client schedule change and a cross-client transfer.
  await selectDays(SC, ['Mon', 'Wed']);
  await selectionToolbar.getByText('2 selected', { exact: true }).waitFor();
  await selectionToolbar.getByRole('button', { name: 'Move selected' }).click();
  const selectionMoveDialog = SC.getByRole('dialog', { name: 'Move selected workouts' });
  await selectionMoveDialog.waitFor();
  ok(await selectionMoveDialog.getByText('Move removes the selected workout(s) from their current day only when every destination is empty. A cross-client move handles one workout at a time, keeps the workout ID and never overwrites an occupied day.', { exact: true }).isVisible(),
    'selection move: the dialog states the all-or-nothing and cross-client rules');
  ok(await selectionMoveDialog.getByLabel('Target client').count() === 1,
    'selection move: a target client selector is offered for cross-client moves');
  await selectionMoveDialog.getByRole('button', { name: 'Cancel' }).click();
  await selectionToolbar.getByRole('button', { name: 'Clear' }).click();
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id === ryanRow.id)) === selectionRyanBefore &&
    !mock.log.slice(selectionLogStart).some((entry) => entry.startsWith('DELETE ')),
    'selection move: opening the move dialog deletes nothing and leaves the source byte-for-byte');

  // Cross-client move: an independent planned workout moves to another client's empty day,
  // keeping its stable ID and prescriptions; the row is updated in place (no delete/insert).
  const moveSourceId = 'sel-move-source';
  const moveTargetId = 'sel-move-target';
  for (const [id, name, email] of [
    [moveSourceId, 'Move Source', 'move.source@example.invalid'],
    [moveTargetId, 'Move Target', 'move.target@example.invalid']
  ]) {
    mock.db.clients.push({
      ...caseyRow,
      id,
      email,
      updated_at: new Date().toISOString(),
      data: { ...caseyRow.data, id, name, email }
    });
  }
  const crossMoveBlock = {
    id: 'sel-move-b1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 3, reps: '8-10',
    loadKg: 24, restSec: 90, notes: 'Move note', loggedSets: [
      { setNumber: 1, kg: 24, reps: null, completed: false },
      { setNumber: 2, kg: 24, reps: null, completed: false },
      { setNumber: 3, kg: 24, reps: null, completed: false }
    ]
  };
  mock.db.workouts.push({
    id: 'sel-move-src-mon', client_id: moveSourceId, date: selectionSourceMon, updated_at: new Date().toISOString(),
    data: {
      id: 'sel-move-src-mon', date: selectionSourceMon, title: 'Cross-client Move Plan', focus: 'Strength',
      coachNotes: 'Keep the tempo', durationMin: 40, status: 'planned',
      blocks: [crossMoveBlock]
    }
  });
  const SM = await newRecoveryPage();
  await openNamedBuilder(SM, 'Move Source');
  await showWeek(SM, selectionSourceMon);
  await SM.getByRole('button', { name: /^Select Mon / }).click();
  const moveToolbar = SM.getByRole('toolbar', { name: 'Workout selection actions' });
  await moveToolbar.getByText('1 selected', { exact: true }).waitFor();
  await moveToolbar.getByRole('button', { name: 'Move selected' }).click();
  const crossMoveDialog = SM.getByRole('dialog', { name: 'Move selected workouts' });
  await crossMoveDialog.waitFor();
  await crossMoveDialog.getByLabel('Target client').selectOption({ label: 'Move Target' });
  await crossMoveDialog.getByLabel('Exact target date').fill(selectionSourceMon);
  await crossMoveDialog.getByRole('list', { name: 'Move preview' }).getByText('Will move', { exact: true }).waitFor();
  ok(await crossMoveDialog.getByText('Will move 1 workout to Move Target.', { exact: true }).isVisible(),
    'selection move: cross-client preview names the destination and allows same-day transfer');
  const crossMoveLogStart = mock.log.length;
  await crossMoveDialog.getByRole('button', { name: 'Confirm move' }).click();
  await SM.getByText('Moved 1 to Move Target.', { exact: true }).waitFor();
  await SM.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
  const movedRow = mock.db.workouts.find((row) => row.id === 'sel-move-src-mon');
  ok(movedRow?.client_id === moveTargetId && movedRow?.date === selectionSourceMon &&
    movedRow?.data?.title === 'Cross-client Move Plan' &&
    JSON.stringify(movedRow?.data?.blocks) === JSON.stringify([crossMoveBlock]) &&
    !mock.db.workouts.some((row) => row.client_id === moveSourceId),
    'selection move: the workout moves to the target client with its stable ID and prescription intact');
  ok(mock.log.slice(crossMoveLogStart).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')) &&
    !mock.log.slice(crossMoveLogStart).some((entry) => entry.startsWith('DELETE ')),
    'selection move: cross-client move updates the row in place without deleting it');
  const MT = await newRecoveryPage();
  await openNamedBuilder(MT, 'Move Target');
  await showWeek(MT, selectionSourceMon);
  const movedTargetCard = MT.locator(`[data-day-date="${selectionSourceMon}"]`).getByText('Cross-client Move Plan', { exact: true });
  await movedTargetCard.waitFor();
  ok(await movedTargetCard.isVisible(),
    'selection move: a fresh session reads the moved workout from the target client');
  SM.errors.forEach((error) => C.errors.push(error));
  MT.errors.forEach((error) => C.errors.push(error));
  await settle(SM.context());
  await SM.close();
  await settle(MT.context());
  await MT.close();

  // Atomic cross-client move: limited to one workout, server-confirmed, with a
  // tested failure for concurrent fill, revoked permission and a lost response.
  const atomicSecureNotes = JSON.stringify(mock.db.coach_notes_secure);
  const atomicMessages = JSON.stringify(mock.db.coach_messages);
  const atomicSourceId = 'atom-source';
  const atomicTargetId = 'atom-target';
  for (const [id, name, email] of [
    [atomicSourceId, 'Atomic Source', 'atomic.source@example.invalid'],
    [atomicTargetId, 'Atomic Target', 'atomic.target@example.invalid']
  ]) {
    mock.db.clients.push({
      ...caseyRow, id, email, updated_at: new Date().toISOString(),
      data: { ...caseyRow.data, id, name, email }
    });
  }
  const atomicBlock = {
    id: 'atom-b1', exerciseId: 'ex-goblet-squat', name: 'Goblet Squat', sets: 2, reps: '10',
    loadKg: 20, restSec: 60, notes: 'Atomic note', loggedSets: []
  };
  for (const [id, date, title] of [
    ['atom-mon', selectionSourceMon, 'Atomic Mon Plan'],
    ['atom-tue', selectionSourceTue, 'Atomic Tue Plan'],
    ['atom-wed', selectionSourceWed, 'Atomic Wed Plan']
  ]) {
    mock.db.workouts.push({
      id, client_id: atomicSourceId, date, updated_at: new Date().toISOString(),
      data: { id, date, title, focus: 'Strength', coachNotes: 'Atomic move', durationMin: 30, status: 'planned', blocks: [atomicBlock] }
    });
  }
  const AS = await newRecoveryPage();
  await openNamedBuilder(AS, 'Atomic Source');
  await showWeek(AS, selectionSourceMon);
  await selectDays(AS, ['Mon', 'Tue']);
  const atomicToolbar = AS.getByRole('toolbar', { name: 'Workout selection actions' });
  await atomicToolbar.getByText('2 selected', { exact: true }).waitFor();
  await atomicToolbar.getByRole('button', { name: 'Move selected' }).click();
  let atomicDialog = AS.getByRole('dialog', { name: 'Move selected workouts' });
  await atomicDialog.waitFor();
  await atomicDialog.getByLabel('Target client').selectOption({ label: 'Atomic Target' });
  await atomicDialog.getByRole('list', { name: 'Move preview' })
    .getByText('Blocked: move one workout at a time between clients', { exact: true }).first().waitFor();
  ok(await atomicDialog.getByText('Move between clients handles one workout at a time. Select one workout, or use Copy for several.', { exact: true }).isVisible() &&
    await atomicDialog.getByRole('list', { name: 'Move preview' }).getByText('Blocked: move one workout at a time between clients', { exact: true }).count() === 2 &&
    await atomicDialog.getByRole('button', { name: 'Confirm move' }).isDisabled(),
    'atomic move: cross-client selection is restricted to one workout before any write');
  ok(mock.db.workouts.filter((row) => row.client_id === atomicSourceId).length === 3 &&
    !mock.db.workouts.some((row) => row.client_id === atomicTargetId),
    'atomic move: a blocked multi cross-client move writes nothing');
  await atomicDialog.getByRole('button', { name: 'Cancel' }).click();
  await atomicToolbar.getByRole('button', { name: 'Clear' }).click();

  // Concurrent destination fill between preview and confirm: the unique
  // constraint rejects the single update and nothing is reported as moved.
  await AS.getByRole('button', { name: /^Select Mon / }).click();
  await atomicToolbar.getByText('1 selected', { exact: true }).waitFor();
  await atomicToolbar.getByRole('button', { name: 'Move selected' }).click();
  atomicDialog = AS.getByRole('dialog', { name: 'Move selected workouts' });
  await atomicDialog.waitFor();
  await atomicDialog.getByLabel('Target client').selectOption({ label: 'Atomic Target' });
  await atomicDialog.getByLabel('Exact target date').fill(selectionSourceMon);
  await atomicDialog.getByRole('list', { name: 'Move preview' }).getByText('Will move', { exact: true }).waitFor();
  ok(await atomicDialog.getByText('Will move 1 workout to Atomic Target.', { exact: true }).isVisible(),
    'atomic move: single cross-client preview is enabled');
  mock.db.workoutMoveHook = 'fill-destination';
  await atomicDialog.getByRole('button', { name: 'Confirm move' }).click();
  await atomicDialog.getByText('The destination day already has a workout. Nothing moved.', { exact: true })
    .waitFor({ timeout: 5000 });
  mock.db.workoutMoveHook = null;
  await atomicDialog.getByRole('button', { name: 'Cancel' }).click();
  await atomicToolbar.getByRole('button', { name: 'Clear' }).click();
  const filledCompetitor = mock.db.workouts.find((row) =>
    row.client_id === atomicTargetId && row.date === selectionSourceMon);
  ok(mock.db.workouts.find((row) => row.id === 'atom-mon')?.client_id === atomicSourceId &&
    Boolean(filledCompetitor) && String(filledCompetitor.id).startsWith('concurrent-') &&
    mock.db.workouts.filter((row) => row.client_id === atomicTargetId && row.date === selectionSourceMon).length === 1,
    'atomic move: unique conflict leaves the source row untouched and the concurrent destination row single');
  ok(await AS.locator(`[data-day-date="${selectionSourceMon}"]`).getByText('Atomic Mon Plan', { exact: true }).isVisible(),
    'atomic move: a failed move shows no false success in the source calendar');

  // Permission revoked between preview and confirm: refusal, no local change.
  await AS.getByRole('button', { name: /^Select Tue / }).click();
  await atomicToolbar.getByText('1 selected', { exact: true }).waitFor();
  await atomicToolbar.getByRole('button', { name: 'Move selected' }).click();
  atomicDialog = AS.getByRole('dialog', { name: 'Move selected workouts' });
  await atomicDialog.waitFor();
  await atomicDialog.getByLabel('Target client').selectOption({ label: 'Atomic Target' });
  await atomicDialog.getByLabel('Exact target date').fill(selectionSourceTue);
  await atomicDialog.getByRole('list', { name: 'Move preview' }).getByText('Will move', { exact: true }).waitFor();
  mock.db.workoutMoveHook = 'deny';
  await atomicDialog.getByRole('button', { name: 'Confirm move' }).click();
  await atomicDialog.getByText('You do not have permission to move this workout or add it to that client. Nothing moved.', { exact: true })
    .waitFor({ timeout: 5000 });
  mock.db.workoutMoveHook = null;
  await atomicDialog.getByRole('button', { name: 'Cancel' }).click();
  await atomicToolbar.getByRole('button', { name: 'Clear' }).click();
  ok(mock.db.workouts.find((row) => row.id === 'atom-tue')?.client_id === atomicSourceId &&
    !mock.db.workouts.some((row) => row.client_id === atomicTargetId && row.date === selectionSourceTue),
    'atomic move: revoked destination permission moves nothing and creates no duplicate');

  // Response lost after commit: exact readback confirms the move once, with
  // the same ID, prescription and a new server version; no delete or insert.
  await AS.getByRole('button', { name: /^Select Wed / }).click();
  await atomicToolbar.getByText('1 selected', { exact: true }).waitFor();
  await atomicToolbar.getByRole('button', { name: 'Move selected' }).click();
  atomicDialog = AS.getByRole('dialog', { name: 'Move selected workouts' });
  await atomicDialog.waitFor();
  await atomicDialog.getByLabel('Target client').selectOption({ label: 'Atomic Target' });
  await atomicDialog.getByLabel('Exact target date').fill(selectionSourceWed);
  await atomicDialog.getByRole('list', { name: 'Move preview' }).getByText('Will move', { exact: true }).waitFor();
  const wedBefore = JSON.parse(JSON.stringify(mock.db.workouts.find((row) => row.id === 'atom-wed')));
  const droppedLogStart = mock.log.length;
  mock.db.workoutMoveHook = 'drop-after-commit';
  await atomicDialog.getByRole('button', { name: 'Confirm move' }).click();
  await AS.getByText('Moved 1 to Atomic Target.', { exact: true }).waitFor({ timeout: 10000 });
  mock.db.workoutMoveHook = null;
  await AS.getByText('All changes saved', { exact: true }).waitFor({ timeout: 10000 });
  const wedAfter = mock.db.workouts.find((row) => row.id === 'atom-wed');
  ok(wedAfter?.client_id === atomicTargetId && wedAfter?.date === selectionSourceWed &&
    wedAfter?.id === wedBefore.id &&
    JSON.stringify(wedAfter?.data?.blocks) === JSON.stringify(wedBefore.data.blocks) &&
    wedAfter?.updated_at !== wedBefore.updated_at &&
    !mock.db.workouts.some((row) => row.client_id === atomicSourceId && row.date === selectionSourceWed),
    'atomic move: a lost response after commit is confirmed by readback with ID and prescription preserved');
  ok(mock.log.slice(droppedLogStart).some((entry) => entry.startsWith('PATCH /rest/v1/workouts')) &&
    mock.log.slice(droppedLogStart).some((entry) => entry.startsWith('GET /rest/v1/workouts')) &&
    !mock.log.slice(droppedLogStart).some((entry) => entry.startsWith('DELETE ') || entry.startsWith('POST /rest/v1/workouts')),
    'atomic move: one PATCH plus exact readback, no delete or insert');
  ok(JSON.stringify(mock.db.coach_notes_secure) === atomicSecureNotes &&
    JSON.stringify(mock.db.coach_messages) === atomicMessages,
    'atomic move: private notes and messages stay untouched');

  const AT = await newRecoveryPage();
  await openNamedBuilder(AT, 'Atomic Target');
  await showWeek(AT, selectionSourceMon);
  ok(await AT.locator(`[data-day-date="${selectionSourceWed}"]`).getByText('Atomic Wed Plan', { exact: true }).isVisible() &&
    await AT.locator(`[data-day-date="${selectionSourceMon}"]`).getByText('Concurrent session', { exact: true }).isVisible(),
    'atomic move: a fresh session reads the confirmed move and the concurrent row from the target');
  const AF = await newRecoveryPage();
  await openNamedBuilder(AF, 'Atomic Source');
  await showWeek(AF, selectionSourceMon);
  ok(await AF.locator(`[data-day-date="${selectionSourceMon}"]`).getByText('Atomic Mon Plan', { exact: true }).isVisible() &&
    await AF.locator(`[data-day-date="${selectionSourceTue}"]`).getByText('Atomic Tue Plan', { exact: true }).isVisible() &&
    await AF.locator(`[data-day-date="${selectionSourceWed}"]`).getByText('No workout planned', { exact: true }).isVisible(),
    'atomic move: a fresh source session keeps failed moves and no moved-away workout');
  AS.errors.forEach((error) => C.errors.push(error));
  AT.errors.forEach((error) => C.errors.push(error));
  AF.errors.forEach((error) => C.errors.push(error));
  await settle(AS.context());
  await AS.close();
  await AT.close();
  await AF.close();

  SC.errors.forEach((error) => C.errors.push(error));
  await settle(SC.context());
  await SC.close();

  // A fresh session reads the copied workouts back from the server.
  const SD = await newRecoveryPage();
  await openNamedBuilder(SD, 'Casey Pri');
  await showWeek(SD, selectionTargetMon);
  ok((await SD.locator(`[data-day-date="${selectionTargetMon}"]`).getByText('Selection Copy Mon').count()) === 1 &&
    (await SD.locator(`[data-day-date="${selectionTargetTue}"]`).getByText('Selection Copy Tue').count()) === 1 &&
    (await SD.locator(`[data-day-date="${selectionTargetWed}"]`).getByText('Coach Kept Wed').count()) === 1,
    'selection copy: a fresh session reads the copied workouts back from the server');
  ok(JSON.stringify(mock.db.workouts.filter((row) => row.client_id === ryanRow.id)) === selectionRyanBefore &&
    JSON.stringify(mock.db.workouts.find((row) => row.id === 'sel-dest-wed')) === selectionOccupiedBefore,
    'selection copy: after reload the source client and the occupied day still match their original bytes');
  SD.errors.forEach((error) => C.errors.push(error));
  await settle(SD.context());
  await SD.close();

  // layout
  for (const [n, p] of [['client', R], ['stranger', S], ['reset', F]]) {
    ok((await p.evaluate(() => document.documentElement.scrollWidth - innerWidth)) === 0, `${n}: no horizontal overflow on phone`);
  }
  const all = [...S.errors, ...C.errors, ...R.errors, ...F.errors];
  ok(all.length === 0, 'no page errors ' + all.join(' | '));
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  await b.close();
  srv.close();
  process.exit(failures ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
