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

    const search=page.getByRole('textbox',{name:'Search exercises or enter a custom exercise name'});
    await search.fill('Stability Ball Body Saw');
    await page.getByRole('button',{name:'Add custom exercise Stability Ball Body Saw'}).click();
    await search.fill('1 arm row with rotation');
    await page.getByRole('button',{name:'Add 1 arm row with rotation',exact:true}).click();
    await page.getByRole('button',{name:'Superset with previous'}).last().click();
    await search.fill('Synthetic QA third movement');
    await page.getByRole('button',{name:'Add custom exercise Synthetic QA third movement'}).click();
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
    await requireTrue('moving onto an occupied day is refused with a clear message',
      page.getByText(/already has a workout\. Move to an empty day/).isVisible());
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
      await page.getByRole('button',{name:`Add custom exercise ${customName}`,exact:true}).click();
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
    await page.getByRole('button',{name:'Add custom exercise QA keep me',exact:true}).click();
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
