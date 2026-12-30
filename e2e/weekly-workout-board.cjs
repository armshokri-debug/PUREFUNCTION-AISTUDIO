// Seven-day coach calendar acceptance: synthetic local demo only, never Production.
// Usage: node e2e/weekly-workout-board.cjs <demo dist dir>
const { chromium, webkit } = require('playwright');
const engine = process.env.PF_BROWSER === 'webkit' ? webkit : chromium;
const http = require('http'), fs = require('fs'), path = require('path');
const root = process.argv[2];
if (!root) throw new Error('Usage: node e2e/weekly-workout-board.cjs <demo dist dir>');
const PORT = 4199;
const server = http.createServer((request, response) => {
  const uri = decodeURIComponent(request.url.split('?')[0]);
  let file = path.join(root, uri);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
  const mime = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'}[path.extname(file)] || 'application/octet-stream';
  response.writeHead(200, {'content-type':mime}); response.end(fs.readFileSync(file));
}).listen(PORT);
let browser;
const requireTrue = async (label, promise) => {
  if (!await promise) throw new Error('FAIL: ' + label);
  console.log('PASS:', label);
};
async function openBuilder(p) {
  const heading = p.getByRole('heading', {name:'Workout Builder'});
  const rosterEntry = p.locator('section[aria-label="Client list"]').getByText('Alex Carter', {exact:true}).first();
  await heading.or(rosterEntry).first().waitFor({state:'visible'});
  if (await heading.isVisible()) return;
  await rosterEntry.click();
  if (!(await heading.isVisible())) {
    await p.locator('section[aria-label="Selected client details"]')
      .getByRole('button', {name:'Exercises',exact:true}).click();
  }
  await heading.waitFor();
}
async function run(viewport) {
  const context = await browser.newContext({viewport,hasTouch:viewport.width<800,serviceWorkers:'block'});
  const page = await context.newPage();
  const exceptions=[];
  page.on('pageerror',e=>exceptions.push(e.message));
  try {
    await page.goto(`http://localhost:${PORT}/`);
    await openBuilder(page);
    const currentBoard = page.getByRole('region',{name:'Weekly workout overview'});
    const currentDay = currentBoard.locator('[data-day-today="true"]');
    const otherDay = currentBoard.locator('[data-day-today="false"]').first();
    const activate = async locator => viewport.width < 800 ? locator.tap() : locator.click();
    await requireTrue('exactly one actual local today card', currentDay.count().then(n=>n===1));
    await requireTrue('today badge and semantic date marker exist',
      currentDay.getByText('Today',{exact:true}).isVisible());
    await requireTrue('today is visually distinguished from other days',
      Promise.all([currentDay,otherDay].map(card=>card.evaluate(el=>getComputedStyle(el).backgroundColor)))
        .then(([a,b])=>a!==b));
    await activate(otherDay.getByRole('button').first());
    await requireTrue('selecting another date does not remove today marker',
      currentDay.locator('button[aria-current="date"]').count().then(n=>n===1));
    await requireTrue('today remains distinct when not selected',
      currentDay.getAttribute('data-day-selected').then(v=>v==='false'));
    await activate(currentDay.getByText('Today',{exact:true}));
    await requireTrue('tapping the body of today selects it',
      currentDay.getAttribute('data-day-selected').then(v=>v==='true'));

    // Synthetic demo ships with weekday workouts; test two weeks ahead to
    // avoid replacing seeded plans while verifying empty-day move/copy.
    await page.getByRole('button',{name:'Next week'}).click();
    await page.getByRole('button',{name:'Next week'}).click();
    const board = page.getByRole('region',{name:'Weekly workout overview'});
    await requireTrue('complete seven-day board appears',board.getByRole('article').count().then(n=>n===7));
    await requireTrue('redundant edit links are removed',board.getByText('Edit day',{exact:true}).count().then(n=>n===0));
    await requireTrue('every date retains a keyboard-accessible selector',board.locator('article button[aria-pressed]').count().then(n=>n===7));
    const tuesday=board.getByRole('article',{name:/^Tue, .* workout$/});
    const thursday=board.getByRole('article',{name:/^Thu, .* workout$/});
    const friday=board.getByRole('article',{name:/^Fri, .* workout$/});
    await requireTrue('today is not falsely highlighted in a future week',
      board.locator('[data-day-today="true"]').count().then(n=>n===0));
    await activate(tuesday.getByText('No workout planned',{exact:true}));
    await requireTrue('tapping a rest-day card body selects it',
      tuesday.getAttribute('data-day-selected').then(v=>v==='true'));
    const create=page.getByRole('button',{name:'Create workout'});
    if (await create.isVisible()) await create.click();

    const warmUpText = 'Bike 5 min\nHip mobility — 2 × 8 each side\nActivation — 2 × 30s';
    const warmUpField = page.getByLabel('Warm-up instructions', {exact:true});
    const weeklyWarmUp = day => day.locator('[data-weekly-warm-up] p');
    await requireTrue('warm-up is editable before adding any exercises', warmUpField.isVisible());
    await warmUpField.fill(warmUpText);
    await requireTrue('multiline warm-up appears directly in the weekly card',
      weeklyWarmUp(tuesday).textContent().then(text => text === warmUpText));
    const details = page.locator('summary').filter({hasText:'Workout details'});
    await details.click();
    await page.getByLabel('Client notes', {exact:true}).fill('Separate general coaching note');
    await details.click();
    await requireTrue('general workout notes do not replace warm-up', warmUpField.inputValue().then(text => text === warmUpText));
    const search=page.getByRole('textbox',{name:'Search exercises or enter a custom exercise name'});
    await search.fill('Stability Ball Body Saw');
    await page.getByLabel('Quick pattern').selectOption('Core');
    await page.getByRole('button',{name:'Add custom exercise Stability Ball Body Saw'}).click();
    await page.locator('[data-editor-exercise]').filter({hasText:'Stability Ball Body Saw'}).first().waitFor();
    await search.fill('1 arm row with rotation');
    await page.getByRole('button',{name:'Add 1 arm row with rotation',exact:true}).click();
    await page.getByRole('button',{name:'Superset with previous'}).last().click();
    await search.fill('Synthetic QA third movement');
    await page.getByLabel('Quick pattern').selectOption('Core');
    await page.getByRole('button',{name:'Add custom exercise Synthetic QA third movement'}).click();
    await page.locator('[data-editor-exercise]').filter({hasText:'Synthetic QA third movement'}).first().waitFor();
    await page.getByRole('button',{name:'Superset with previous'}).last().click();
    const assertGroup = async (day, labels, count) => {
      const weeklyLabels = await day.locator('[data-weekly-exercise][data-superset-member]').evaluateAll(nodes =>
        nodes.map(n => n.getAttribute('data-weekly-exercise')));
      if (JSON.stringify(weeklyLabels) !== JSON.stringify(labels))
        throw new Error('Weekly superset mismatch: '+JSON.stringify(weeklyLabels));
      await requireTrue('weekly group member count matches', day.getByText(new RegExp('Superset A · '+count+' exercises')).isVisible());
    };
    const editorLabels = () => page.locator('[data-editor-exercise][data-superset-member]').evaluateAll(nodes =>
      nodes.map(n=>n.getAttribute('data-editor-exercise')));
    await assertGroup(tuesday, ['A1','A2','A3'],3);
    await requireTrue('warm-up stays above the first exercise in the editor', page.locator('[data-editor-warm-up]').evaluate(el =>
      Boolean(el.compareDocumentPosition(document.querySelector('[data-editor-exercise]')) & Node.DOCUMENT_POSITION_FOLLOWING)));
    await requireTrue('warm-up stays above the first exercise in the weekly calendar', tuesday.locator('[data-weekly-warm-up]').evaluate(el =>
      Boolean(el.compareDocumentPosition(el.closest('article').querySelector('[data-weekly-exercise]')) & Node.DOCUMENT_POSITION_FOLLOWING)));
    await requireTrue('editor and weekly board show the same three highlighted members',
      editorLabels().then(labels=>JSON.stringify(labels)===JSON.stringify(['A1','A2','A3'])));
    await page.getByRole('button',{name:'Superset with previous'}).last().click();
    await assertGroup(tuesday, ['A1','A2'],2);
    await requireTrue('unpair updates both views immediately',
      editorLabels().then(labels=>JSON.stringify(labels)===JSON.stringify(['A1','A2'])));
    await page.getByRole('button',{name:'Superset with previous'}).last().click();
    await assertGroup(tuesday, ['A1','A2','A3'],3);

    await requireTrue('Tuesday lists both exercises side-by-side with sets and reps',
      tuesday.getByText('Stability Ball Body Saw').count().then(n=>n>0));
    await requireTrue('grouped exercise prescriptions displayed',
      tuesday.getByText(/3 sets × (8-10|10) reps/).count().then(n=>n>=2));
    await requireTrue('superset A1/A2 visible without opening each day',
      tuesday.getByText(/A2/).count().then(n=>n>0));

    await tuesday.getByRole('button',{name:/Copy Tue /}).click();
    await friday.getByRole('button',{name:/Paste copy to Fri /}).click();
    await requireTrue('copy keeps Tuesday original', tuesday.getByText('Stability Ball Body Saw').isVisible());
    await requireTrue('copy preserves all Friday exercise prescriptions',
      friday.getByText('Stability Ball Body Saw').isVisible());
    await assertGroup(friday, ['A1','A2','A3'],3);
    await requireTrue('copy preserves the warm-up instructions', weeklyWarmUp(friday).textContent().then(text => text === warmUpText));
    await activate(tuesday.locator('[data-weekly-exercise="A1"]'));
    await requireTrue('tapping an exercise inside a card selects its day',
      tuesday.getAttribute('data-day-selected').then(v=>v==='true'));
    await requireTrue('editor follows full-card selection',
      editorLabels().then(labels=>JSON.stringify(labels)===JSON.stringify(['A1','A2','A3'])));
    await activate(friday.getByRole('button',{name:/Copy Fri /}));
    await requireTrue('copy on a different card does not select it',
      tuesday.getAttribute('data-day-selected').then(v=>v==='true'));
    await board.getByRole('button',{name:'Cancel workout transfer'}).click();

    if (viewport.width >= 800) {
      await friday.dragTo(thursday);
    } else {
      await friday.getByRole('button',{name:/Move Fri /}).click();
      await thursday.getByRole('button',{name:/Paste move to Thu /}).click();
    }
    await requireTrue('move places all exercises on Thursday',
      thursday.getByText('Stability Ball Body Saw').isVisible());
    await assertGroup(thursday, ['A1','A2','A3'],3);
    await requireTrue('move preserves the warm-up instructions', weeklyWarmUp(thursday).textContent().then(text => text === warmUpText));
    await requireTrue('move clears Friday only', friday.getByText('No workout planned').isVisible());

    // Copying onto an occupied planned day asks for confirmation.
    await tuesday.getByRole('button',{name:/Copy Tue /}).click();
    await thursday.getByRole('button',{name:/Paste copy to Thu /}).click();
    const confirm=page.getByRole('dialog',{name:'Replace existing planned workout'});
    await confirm.waitFor();
    await requireTrue('occupied copy target requires confirmation', confirm.getByRole('button',{name:'Replace plan'}).isVisible());
    await confirm.getByRole('button',{name:'Cancel'}).click();
    await requireTrue('cancel preserves original Thursday plan',
      thursday.getByText('Stability Ball Body Saw').isVisible());
    await board.getByRole('button',{name:'Cancel workout transfer'}).click();

    // Moving onto an occupied day is refused before any change: no dialog, and
    // both days keep their own plan.
    await tuesday.getByRole('button',{name:/Move Tue /}).click();
    await thursday.getByRole('button',{name:/Paste move to Thu /}).click();
    const refusedMove = page.getByText(/already has a workout\. Move to an empty day/);
    await requireTrue('moving onto an occupied day is refused with a clear message',
      refusedMove.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false));
    await requireTrue('a refused move opens no replace dialog',
      confirm.isVisible().then(visible=>!visible));
    await requireTrue('a refused move keeps both days intact',
      thursday.getByText('Stability Ball Body Saw').isVisible() && tuesday.getByText('Stability Ball Body Saw').isVisible());
    await board.getByRole('button',{name:'Cancel workout transfer'}).click();

    // Day copy: the default never overwrites an occupied day; an explicit
    // Replace plan is offered separately for the unlogged destination.
    const selectDayButton = day => activate(day.locator('button[aria-pressed]').first());
    await selectDayButton(thursday);
    await page.getByLabel('Workout title').fill('THURSDAY PLAN');
    await selectDayButton(tuesday);
    const thursdayDate = await thursday.getAttribute('data-day-date');
    await page.getByRole('button',{name:'Workout actions'}).click();
    await page.getByRole('menuitem',{name:'Copy workout to date'}).click();
    await page.getByLabel('Copy to date').fill(thursdayDate);
    await page.getByRole('button',{name:'Copy',exact:true}).click();
    await requireTrue('default day copy leaves an occupied day untouched',
      page.getByText(/already has a workout — nothing was overwritten/).isVisible());
    await requireTrue('the occupied day keeps its own plan',
      thursday.getByText('THURSDAY PLAN').isVisible());
    await requireTrue('an explicit Replace plan is offered for the unlogged destination',
      page.getByRole('button',{name:'Replace plan'}).isVisible());
    await page.getByRole('button',{name:'Cancel copy'}).click();

    await page.reload();
    await openBuilder(page);
    const after=page.getByRole('region',{name:'Weekly workout overview'});
    await requireTrue('copied and moved workouts persist after Refresh',
      after.getByRole('article',{name:/^Thu, .* workout$/}).getByText('Stability Ball Body Saw').isVisible());
    await requireTrue('Tuesday original remains after Refresh',
      after.getByRole('article',{name:/^Tue, .* workout$/}).getByText('Stability Ball Body Saw').isVisible());
    await assertGroup(after.getByRole('article',{name:/^Tue, .* workout$/}), ['A1','A2','A3'],3);
    await assertGroup(after.getByRole('article',{name:/^Thu, .* workout$/}), ['A1','A2','A3'],3);
    await requireTrue('warm-up persists in both day cards after Refresh',
      Promise.all([weeklyWarmUp(after.getByRole('article',{name:/^Tue, .* workout$/})).textContent(), weeklyWarmUp(after.getByRole('article',{name:/^Thu, .* workout$/})).textContent()]).then(values => values.every(text => text === warmUpText)));
    await requireTrue('saved warm-up remains editable after Refresh', warmUpField.inputValue().then(text => text === warmUpText));
    await requireTrue('rest day remains unplanned after Refresh',
      after.getByRole('article',{name:/^Fri, .* workout$/}).getByText('No workout planned').isVisible());

    // W01 deletion/removal/replacement coverage on a clean future week.
    await page.getByRole('button',{name:'Next week'}).click();
    await page.getByRole('button',{name:'Next week'}).click();
    const dayCard = (weekday) => board.getByRole('article',{name:new RegExp('^'+weekday+', .* workout$')});
    const createEmptyDay = async (weekday, customName) => {
      const day = dayCard(weekday);
      await activate(day.getByText('No workout planned',{exact:true}));
      await page.getByRole('button',{name:'Create workout'}).click();
      await search.fill(customName);
      await page.getByLabel('Quick pattern').selectOption('Core');
      await page.getByRole('button',{name:`Add custom exercise ${customName}`,exact:true}).click();
      await page.locator('[data-editor-exercise]').filter({hasText:customName}).first().waitFor();
      return day;
    };

    const deleteDay = await createEmptyDay('Mon', 'QA delete session');
    await requireTrue('QA delete session created', deleteDay.getByText('QA delete session').isVisible());
    await page.getByRole('button',{name:'Workout actions'}).click();
    await page.getByRole('menuitem',{name:'Delete workout',exact:true}).click();
    const confirmDelete = page.getByRole('button',{name:'Confirm delete workout',exact:true});
    await requireTrue('Delete workout asks for confirmation', confirmDelete.isVisible());
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    await requireTrue('Cancel keeps the session', deleteDay.getByText('QA delete session').isVisible());
    await page.getByRole('button',{name:'Workout actions'}).click();
    await page.getByRole('menuitem',{name:'Delete workout',exact:true}).click();
    await confirmDelete.click();
    await requireTrue('confirmed session deletion removes it', deleteDay.getByText('No workout planned',{exact:true}).isVisible());

    const removeDay = await createEmptyDay('Tue', 'QA remove me');
    await search.fill('QA keep me');
    await page.getByLabel('Quick pattern').selectOption('Core');
    await page.getByRole('button',{name:'Add custom exercise QA keep me',exact:true}).click();
    await page.locator('[data-editor-exercise]').filter({hasText:'QA keep me'}).first().waitFor();
    const removeBlock = page.locator('[data-editor-exercise]').filter({hasText:'QA remove me'});
    await removeBlock.getByRole('button',{name:'Remove exercise',exact:true}).click();
    await requireTrue('removing an unlogged exercise leaves the other movement',
      removeDay.getByText('QA remove me').count().then(n=>n===0) && removeDay.getByText('QA keep me').isVisible());

    const staleDay = await createEmptyDay('Fri', 'QA stale keep');
    await page.getByRole('button',{name:'Workout actions'}).click();
    await page.getByRole('menuitem',{name:'Delete workout',exact:true}).click();
    await requireTrue('stale setup has a delete confirmation', confirmDelete.isVisible());
    await selectDayButton(dayCard('Wed'));
    await requireTrue('changing the date removes the delete confirmation', confirmDelete.count().then(n=>n===0));
    await selectDayButton(staleDay);
    await requireTrue('returning to the day does not resurrect a stale confirmation', confirmDelete.count().then(n=>n===0));
    await requireTrue('the stale day session remains after a date change', staleDay.getByText('QA stale keep').isVisible());

    const sourceDay = await createEmptyDay('Wed', 'QA source move');
    await page.getByLabel('Workout title').fill('QA SOURCE PLAN');
    const targetDay = await createEmptyDay('Thu', 'QA target old');
    await page.getByLabel('Workout title').fill('QA TARGET PLAN');
    const targetDate = await targetDay.getAttribute('data-day-date');
    const readClientWorkouts = async () => page.evaluate(() => {
      const clients = JSON.parse(localStorage.getItem('pf.clients.v2') || '[]');
      return clients.find((c) => c.name === 'Alex Carter')?.workouts ?? [];
    });
    const targetIdBefore = (await readClientWorkouts()).find((w) => w.date === targetDate)?.id ?? null;
    await selectDayButton(sourceDay);
    await page.getByRole('button',{name:'Workout actions'}).click();
    await page.getByRole('menuitem',{name:'Copy workout to date',exact:true}).click();
    await page.getByLabel('Copy to date').fill(targetDate);
    await page.getByRole('button',{name:'Copy',exact:true}).click();
    await requireTrue('default day copy leaves an occupied day untouched',
      page.getByText(/already has a workout — nothing was overwritten/).isVisible());
    await requireTrue('the occupied target keeps its own plan', targetDay.getByText('QA TARGET PLAN').isVisible());
    await page.getByRole('button',{name:'Replace plan',exact:true}).click();
    await requireTrue('explicit Replace plan replaces the target with the source copy',
      targetDay.getByText('QA source move').isVisible() && targetDay.getByText('QA SOURCE PLAN').isVisible());
    await requireTrue('Replace plan keeps the source day untouched', sourceDay.getByText('QA source move').isVisible());
    const targetIdAfter = (await readClientWorkouts()).find((w) => w.date === targetDate)?.id ?? null;
    await requireTrue('Replace plan keeps the destination row ID', Boolean(targetIdBefore) && targetIdAfter === targetIdBefore);

    await page.reload();
    await openBuilder(page);
    const afterW01 = page.getByRole('region',{name:'Weekly workout overview'});
    await requireTrue('deleted session stays deleted after Refresh',
      afterW01.getByRole('article',{name:/^Mon, .* workout$/}).getByText('No workout planned',{exact:true}).isVisible());
    await requireTrue('removed exercise stays removed after Refresh',
      afterW01.getByRole('article',{name:/^Tue, .* workout$/}).getByText('QA remove me').count().then(n=>n===0) &&
      afterW01.getByRole('article',{name:/^Tue, .* workout$/}).getByText('QA keep me').isVisible());
    await requireTrue('replaced destination stays replaced after Refresh',
      afterW01.getByRole('article',{name:/^Thu, .* workout$/}).getByText('QA source move').isVisible());
    await requireTrue('stale session remains after Refresh',
      afterW01.getByRole('article',{name:/^Fri, .* workout$/}).getByText('QA stale keep').isVisible());

    // W01 multi-select clipboard: copy the selected days into another week
    // (an occupied destination day is skipped, never overwritten), repeat with
    // no duplicate or write, then move a batch only when every destination is empty.
    const shiftISO = (iso, days) => {
      const [y, m, d] = iso.split('-').map(Number);
      const date = new Date(y, m - 1, d);
      date.setDate(date.getDate() + days);
      const p = (n) => String(n).padStart(2, '0');
      return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
    };
    const dayLabel = (iso) => {
      const [y, m, d] = iso.split('-').map(Number);
      const date = new Date(y, m - 1, d);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      return `${days[date.getDay()]}, ${months[date.getMonth()]} ${date.getDate()}`;
    };
    const selBoard = page.getByRole('region', { name: 'Weekly workout overview' });
    const selectionToolbar = selBoard.getByRole('toolbar', { name: 'Workout selection actions' });
    const selectWorkout = async (weekday) => {
      await activate(dayCard(weekday).getByRole('button', { name: new RegExp('^Select ' + weekday + ' ') }));
    };
    const showBoardWeek = async (target) => {
      for (let step = 0; step < 5; step++) {
        const first = await selBoard.locator('article').first().getAttribute('data-day-date');
        if (first === target) return;
        await page.getByRole('button', { name: first < target ? 'Next week' : 'Previous week', exact: true }).click();
      }
      throw new Error(`Week ${target} never appeared on the weekly board`);
    };
    const rowOn = (rows, date) => rows.find((w) => w.date === date);
    const blockSignature = (w) => JSON.stringify((w && w.blocks ? w.blocks : []).map((b) => [
      b.exerciseId, b.name, b.sets, b.reps, b.loadKg, b.restSec, b.notes, b.supersetWithPrevious === true
    ]));

    const sourceWeekMonday = await selBoard.locator('article').first().getAttribute('data-day-date');
    const sourceTueDate = shiftISO(sourceWeekMonday, 1);
    const sourceWedDate = shiftISO(sourceWeekMonday, 2);
    const targetTueDate = shiftISO(sourceWeekMonday, 8);
    const targetWedDate = shiftISO(sourceWeekMonday, 9);
    const moveWeekMonday = shiftISO(sourceWeekMonday, 14);
    const moveTueDate = shiftISO(sourceWeekMonday, 15);
    const moveWedDate = shiftISO(sourceWeekMonday, 16);

    // Reserve an occupied destination day in next week, then come back to the source week.
    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    await createEmptyDay('Wed', 'QA occupied copy target');
    await page.getByRole('button', { name: 'Previous week', exact: true }).click();
    await selBoard.locator(`[data-day-date="${sourceWeekMonday}"]`).waitFor();
    await requireTrue('selection setup returns to the source week',
      selBoard.locator('article').first().getAttribute('data-day-date').then((v) => v === sourceWeekMonday));

    const beforeCopyRows = JSON.parse(JSON.stringify(await readClientWorkouts()));
    await selectWorkout('Tue');
    await selectWorkout('Wed');
    await requireTrue('selecting workouts shows the selection toolbar and count',
      await selectionToolbar.isVisible() &&
      await selectionToolbar.getByText('2 selected', { exact: true }).isVisible());

    await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
    const copyDialog = page.getByRole('dialog', { name: 'Copy selected workouts' });
    await copyDialog.waitFor();
    const copyPreview = copyDialog.getByRole('list', { name: 'Copy preview' });
    await requireTrue('copy preview marks the empty target as copyable',
      await copyPreview.getByText('Will copy', { exact: true }).isVisible());
    await requireTrue('copy preview marks the occupied target as skipped',
      await copyPreview.getByText('Skip: already occupied', { exact: true }).isVisible());
    await requireTrue('copy preview counts one copy and one skip',
      await copyDialog.getByText(/Will copy 1 workout .+ skip 1\./).isVisible());
    await copyDialog.getByRole('button', { name: 'Confirm copy' }).click();
    await selBoard.getByText('Copied 1; skipped 1.', { exact: true }).waitFor();
    await page.waitForTimeout(250);
    await requireTrue('a finished batch copy clears the selection',
      await selectionToolbar.count() === 0);

    const afterCopyRows = JSON.parse(JSON.stringify(await readClientWorkouts()));
    const sourceTueBefore = rowOn(beforeCopyRows, sourceTueDate);
    const copiedTarget = rowOn(afterCopyRows, targetTueDate);
    await requireTrue('batch copy keeps every source day byte-for-byte',
      JSON.stringify(rowOn(afterCopyRows, sourceTueDate)) === JSON.stringify(sourceTueBefore) &&
      JSON.stringify(rowOn(afterCopyRows, sourceWedDate)) === JSON.stringify(rowOn(beforeCopyRows, sourceWedDate)));
    await requireTrue('batch copy leaves the occupied destination byte-for-byte',
      JSON.stringify(rowOn(afterCopyRows, targetWedDate)) === JSON.stringify(rowOn(beforeCopyRows, targetWedDate)));
    await requireTrue('batch copy creates an independent planned workout on the empty destination day',
      Boolean(copiedTarget) && Boolean(sourceTueBefore) &&
      copiedTarget.id !== sourceTueBefore.id && copiedTarget.status === 'planned' &&
      copiedTarget.date === targetTueDate &&
      blockSignature(copiedTarget) === blockSignature(sourceTueBefore) &&
      copiedTarget.blocks.every((b) => b.loggedSets.every((s) => !s.completed && s.reps === null)));
    await requireTrue('batch copy changes no other workout and creates no duplicates',
      afterCopyRows.length === beforeCopyRows.length + 1 &&
      afterCopyRows.filter((w) => w.date === targetTueDate).length === 1 &&
      afterCopyRows.filter((w) => w.date === targetWedDate).length === 1 &&
      beforeCopyRows.every((w) => w.date === targetTueDate ||
        JSON.stringify(rowOn(afterCopyRows, w.date)) === JSON.stringify(w)));

    // Repeating the same copy: both destinations are occupied, so nothing is duplicated or written.
    await selectWorkout('Tue');
    await selectWorkout('Wed');
    await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
    await copyDialog.waitFor();
    await copyDialog.getByRole('list', { name: 'Copy preview' })
      .getByText('Skip: already occupied', { exact: true }).first().waitFor();
    await requireTrue('repeating the same copy finds both destinations occupied',
      await copyDialog.getByRole('list', { name: 'Copy preview' })
        .getByText('Skip: already occupied', { exact: true }).count() === 2);
    await requireTrue('a repeat copy with no empty destination cannot be confirmed',
      await copyDialog.getByRole('button', { name: 'Confirm copy' }).isDisabled());
    await requireTrue('a blocked repeat writes nothing',
      JSON.stringify(await readClientWorkouts()) === JSON.stringify(afterCopyRows));
    await copyDialog.getByRole('button', { name: 'Cancel' }).click();
    await selectionToolbar.getByRole('button', { name: 'Clear' }).click();
    await requireTrue('clearing the selection hides the toolbar',
      await selectionToolbar.count() === 0);

    // Move batch: an occupied destination blocks the whole batch; an empty week moves every day.
    // Distinct titles make the moved cards unambiguous after the move.
    await selectDayButton(dayCard('Tue'));
    await page.getByLabel('Workout title').fill('QA TUE MOVE PLAN');
    await selectDayButton(dayCard('Wed'));
    await page.getByLabel('Workout title').fill('QA WED MOVE PLAN');
    await dayCard('Wed').getByText('QA WED MOVE PLAN', { exact: true }).waitFor();
    await page.waitForTimeout(150);
    const beforeMoveRows = JSON.parse(JSON.stringify(await readClientWorkouts()));
    const movingTue = rowOn(beforeMoveRows, sourceTueDate);
    const movingWed = rowOn(beforeMoveRows, sourceWedDate);
    await selectWorkout('Tue');
    await selectWorkout('Wed');
    await selectionToolbar.getByRole('button', { name: 'Move selected' }).click();
    const moveDialog = page.getByRole('dialog', { name: 'Move selected workouts' });
    await moveDialog.waitFor();
    await requireTrue('move dialog explains the batch rule and stays inside the client',
      await moveDialog.getByText('Move removes the selected workout(s) from their current day only when every destination is empty.', { exact: true }).isVisible() &&
      await moveDialog.getByText(/Move stays in this client.s program\. A cross-client Move is not offered\./).isVisible());
    await requireTrue('move dialog offers no other client',
      await moveDialog.getByLabel('Target client').count() === 0);
    await requireTrue('a move onto occupied destinations is blocked as one batch',
      await moveDialog.getByText('Move needs every destination day empty (2 blocked). Nothing moves until all days are clear.', { exact: true }).isVisible() &&
      await moveDialog.getByRole('button', { name: 'Confirm move' }).isDisabled());
    await requireTrue('a blocked move keeps every source day',
      JSON.stringify(await readClientWorkouts()) === JSON.stringify(beforeMoveRows));

    await moveDialog.getByLabel('Target week').fill(moveWeekMonday);
    await moveDialog.getByText('Will move 2 workouts.', { exact: true }).waitFor();
    await requireTrue('an empty target week enables the whole batch move',
      await moveDialog.getByRole('list', { name: 'Move preview' })
        .getByText('Will move', { exact: true }).count() === 2 &&
      await moveDialog.getByRole('button', { name: 'Confirm move' }).isEnabled());
    await moveDialog.getByRole('button', { name: 'Confirm move' }).click();
    await selBoard.getByText('Moved 2.', { exact: true }).waitFor();
    await page.waitForTimeout(250);

    const afterMoveRows = JSON.parse(JSON.stringify(await readClientWorkouts()));
    const movedTue = rowOn(afterMoveRows, moveTueDate);
    const movedWed = rowOn(afterMoveRows, moveWedDate);
    await requireTrue('batch move clears only the selected source days',
      !rowOn(afterMoveRows, sourceTueDate) && !rowOn(afterMoveRows, sourceWedDate) &&
      await dayCard('Tue').getByText('No workout planned', { exact: true }).isVisible() &&
      await dayCard('Wed').getByText('No workout planned', { exact: true }).isVisible());
    await requireTrue('batch move keeps each workout ID, title and prescriptions',
      Boolean(movedTue) && Boolean(movedWed) && Boolean(movingTue) && Boolean(movingWed) &&
      movedTue.id === movingTue.id && movedWed.id === movingWed.id &&
      movedTue.title === movingTue.title && movedWed.title === movingWed.title &&
      JSON.stringify(movedTue.blocks) === JSON.stringify(movingTue.blocks) &&
      JSON.stringify(movedWed.blocks) === JSON.stringify(movingWed.blocks));
    await requireTrue('batch move touches no other workout',
      afterMoveRows.length === beforeMoveRows.length &&
      beforeMoveRows.every((w) => w.date === sourceTueDate || w.date === sourceWedDate ||
        JSON.stringify(rowOn(afterMoveRows, w.date)) === JSON.stringify(w)));

    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    await requireTrue('moved workouts appear on their new week',
      await dayCard('Tue').getByText('QA TUE MOVE PLAN', { exact: true }).isVisible() &&
      await dayCard('Wed').getByText('QA WED MOVE PLAN', { exact: true }).isVisible());

    await page.reload();
    await openBuilder(page);
    const afterMoveBoard = page.getByRole('region', { name: 'Weekly workout overview' });
    const showAfterMoveWeek = async (target) => {
      for (let step = 0; step < 5; step++) {
        const first = await afterMoveBoard.locator('article').first().getAttribute('data-day-date');
        if (first === target) return;
        await page.getByRole('button', { name: first < target ? 'Next week' : 'Previous week', exact: true }).click();
      }
      throw new Error(`Week ${target} never appeared after Refresh`);
    };
    await showAfterMoveWeek(moveWeekMonday);
    await requireTrue('the moved week stays after Refresh',
      await afterMoveBoard.locator(`[data-day-date="${moveTueDate}"]`).getByText('QA TUE MOVE PLAN', { exact: true }).isVisible() &&
      await afterMoveBoard.locator(`[data-day-date="${moveWedDate}"]`).getByText('QA WED MOVE PLAN', { exact: true }).isVisible());
    await showAfterMoveWeek(sourceWeekMonday);
    await requireTrue('moved source days stay empty after Refresh',
      await afterMoveBoard.locator(`[data-day-date="${sourceTueDate}"]`).getByText('No workout planned', { exact: true }).isVisible() &&
      await afterMoveBoard.locator(`[data-day-date="${sourceWedDate}"]`).getByText('No workout planned', { exact: true }).isVisible());

    await selectWorkout('Fri');
    await requireTrue('selecting a day after Refresh shows the toolbar',
      await selectionToolbar.getByText('1 selected', { exact: true }).isVisible());

    // A single selection copies to an exact target date instead of its weekday.
    const exactTargetDate = shiftISO(sourceWeekMonday, 17);
    const exactTargetLabel = dayLabel(exactTargetDate);
    await selectionToolbar.getByRole('button', { name: 'Copy selected' }).click();
    await copyDialog.waitFor();
    await copyDialog.getByLabel('Exact target date').fill(exactTargetDate);
    const exactPreview = copyDialog.getByRole('list', { name: 'Copy preview' });
    await exactPreview.getByText('→ ' + exactTargetLabel).waitFor();
    await requireTrue('a single selection copies to the exact target date it was given',
      await exactPreview.getByText('→ ' + exactTargetLabel).isVisible() &&
      await exactPreview.getByText('Will copy', { exact: true }).isVisible() &&
      await copyDialog.getByText('Will copy 1 workout.', { exact: true }).isVisible() &&
      await copyDialog.getByRole('button', { name: 'Confirm copy' }).isEnabled());
    await copyDialog.getByRole('button', { name: 'Cancel' }).click();

    await page.getByRole('button', { name: 'Next week', exact: true }).click();
    await requireTrue('changing the visible week clears the selection',
      await selectionToolbar.count() === 0);
    await page.getByRole('button', { name: 'Previous week', exact: true }).click();
    await showBoardWeek(sourceWeekMonday);

    // Deleting a selected workout removes it from the selection; a workout
    // created later on that same day is not selected on the coach's behalf.
    await selectWorkout('Fri');
    await selectionToolbar.getByText('1 selected', { exact: true }).waitFor();
    await selectDayButton(dayCard('Fri'));
    await page.getByRole('button', { name: 'Workout actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete workout', exact: true }).click();
    await confirmDelete.click();
    const clearedAfterDelete = await selectionToolbar.waitFor({ state: 'detached', timeout: 5000 })
      .then(() => true).catch(() => false);
    await requireTrue('deleting a selected workout clears its selection', clearedAfterDelete);
    await page.waitForTimeout(150);
    await page.getByRole('button', { name: 'Create workout' }).click();
    await page.waitForTimeout(150);
    await requireTrue('a new workout on the same day is not automatically selected',
      await selectionToolbar.count() === 0);

    await requireTrue('all days accessible',afterW01.getByRole('article').count().then(n=>n===7));
    const overflowAfterW01=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
    await requireTrue('W01 operations keep the calendar without global horizontal overflow',Promise.resolve(overflowAfterW01<=1));
    await requireTrue('no browser JavaScript errors',Promise.resolve(exceptions.length===0));
  } finally {await context.close();}
}
(async()=>{
  browser=await engine.launch(engine === chromium && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH} : {});
  await run({width:1440,height:900});
  await run({width:375,height:812});
  console.log('PASS: coach weekly board tests on desktop and touch-sized viewport');
})().catch(error=>{console.error(error);process.exitCode=1}).finally(async()=>{await browser?.close(); await new Promise(resolve=>server.close(resolve));});
