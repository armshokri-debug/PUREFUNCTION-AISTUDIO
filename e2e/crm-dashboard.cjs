// CRM Phase 1 acceptance: synthetic leads on a mock Supabase, never Production.
// Usage: node e2e/crm-dashboard.cjs <dist dir built with VITE_ENABLE_CRM=true> [default dist dir]
// The optional second directory is a build without the gate: it proves the CRM is
// off by default, so no coach navigation entry and no dashboard appear there.
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const createMock = require('./mock-supabase.cjs');

const crmRoot = process.argv[2];
const baselineRoot = process.argv[3];
if (!crmRoot) throw new Error('Usage: node e2e/crm-dashboard.cjs <dist dir> [default dist dir]');

function serve(root, port) {
  return http
    .createServer((request, response) => {
      const uri = decodeURIComponent(request.url.split('?')[0]);
      let file = path.join(root, uri);
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
      const mime =
        { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' }[
          path.extname(file)
        ] || 'application/octet-stream';
      response.writeHead(200, { 'content-type': mime });
      response.end(fs.readFileSync(file));
    })
    .listen(port);
}

const crmPort = 4198;
const baselinePort = 4197;
let failures = 0;
const ok = (condition, label) => {
  console.log((condition ? 'PASS ' : 'FAIL ') + label);
  if (!condition) failures++;
};

(async () => {
  const servers = [serve(crmRoot, crmPort)];
  if (baselineRoot) servers.push(serve(baselineRoot, baselinePort));
  const browser = await chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}
  );

  // One in-memory Supabase per run, so every viewport signs up its own coach.
  const open = async (viewport, coachEmail = 'crm-coach@example.com') => {
    const mock = createMock({ coachEmail });
    const context = await browser.newContext({ viewport, hasTouch: viewport.width < 800, serviceWorkers: 'block' });
    await context.route('https://mock.supabase.co/**', mock.handler);
    await context.routeWebSocket(/wss:\/\/mock\.supabase\.co\/.*/, mock.wsHandler);
    const page = await context.newPage();
    page.errors = [];
    page.on('pageerror', (error) => page.errors.push(error.message));
    return { context, page, mock };
  };

  const signUpCoach = async (page, mock, coachEmail) => {
    await page.getByRole('tab', { name: 'I’m the coach' }).click();
    await page.getByRole('button', { name: 'Create coach account' }).click();
    await page.getByLabel('Your name').fill('CRM Coach');
    await page.getByLabel('Email').fill(coachEmail);
    await page.getByLabel('Password').fill('crmpassword1');
    await page.locator('form button[type=submit]').click();
    await page.waitForTimeout(300);
    const mail = [...mock.db.emails].reverse().find((entry) => entry.kind === 'verify' && entry.to === coachEmail);
    if (mail) await page.goto(`http://localhost:${crmPort}/?verify=${mail.token}`);
    await page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
  };

  // The sidebar and the phone bar each hold one entry; only one is ever visible.
  const openCrm = async (page) => {
    const entries = page.locator('nav button', { hasText: 'CRM' });
    const count = await entries.count();
    for (let index = 0; index < count; index++) {
      if (await entries.nth(index).isVisible()) {
        await entries.nth(index).click();
        return;
      }
    }
    throw new Error('FAIL: no CRM navigation entry is visible');
  };

  /* ---------------- the gate: no CRM in a default build ---------------- */
  if (baselineRoot) {
    const gate = await open({ width: 1440, height: 900 });
    await gate.page.goto(`http://localhost:${baselinePort}/`);
    await gate.page.getByRole('heading', { name: 'Clients', exact: true }).waitFor();
    ok((await gate.page.locator('nav button', { hasText: 'CRM' }).count()) === 0, 'a build without the gate shows no CRM entry');
    ok((await gate.page.locator('[data-crm-dashboard]').count()) === 0, 'a build without the gate renders no CRM dashboard');
    await gate.context.close();
  }

  const run = async (viewport) => {
    const coachEmail = `crm-coach-${viewport.width}@example.com`;
    const { context, page, mock } = await open(viewport, coachEmail);
    try {
      await page.goto(`http://localhost:${crmPort}/`);
      await signUpCoach(page, mock, coachEmail);

      await openCrm(page);
      const dashboard = page.getByRole('region', { name: 'CRM dashboard' });
      await dashboard.waitFor();
      ok(await dashboard.getByRole('heading', { name: 'Leads', exact: true }).isVisible(), 'the CRM dashboard opens');
      ok((await dashboard.locator('[data-crm-stage]').count()) === 6, 'six pipeline stages are configured');
      ok((await dashboard.locator('[data-crm-lead]').count()) === 7, 'seven synthetic leads are in the pipeline');
      ok(await dashboard.getByText('Synthetic demo data', { exact: true }).isVisible(), 'synthetic data is labelled');
      ok(await dashboard.getByText('Mindbody not connected', { exact: true }).isVisible(), 'no Mindbody link is claimed');
      ok(await dashboard.getByText('Follow-ups due', { exact: true }).isVisible(), 'follow-ups due are counted');

      await page.reload();
      const restored = page.getByRole('region', { name: 'CRM dashboard' });
      await restored.waitFor();
      ok((await restored.locator('[data-crm-lead]').count()) === 7, 'the CRM tab is remembered across a reload');

      await dashboard.getByRole('button', { name: /Synthetic Lead 04/ }).click();
      await dashboard.locator('[data-crm-detail="demo-lead-04"]').waitFor();
      await dashboard.getByRole('button', { name: 'Convert to client' }).click();
      ok((await dashboard.locator('[data-crm-converted="true"]').count()) === 1, 'a held consultation converts the lead once');
      ok(await dashboard.getByRole('button', { name: 'Convert to client' }).isDisabled(), 'a converted lead cannot convert again');

      await dashboard.getByRole('button', { name: /Synthetic Lead 01/ }).click();
      await dashboard.locator('[data-crm-detail="demo-lead-01"]').waitFor();
      await dashboard.getByRole('button', { name: 'Convert to client' }).click();
      const status = dashboard.getByRole('status');
      await status.waitFor();
      ok(/only after a consultation has been held/.test(await status.innerText()), 'converting without a held consultation is refused');

      await dashboard.getByRole('button', { name: 'Complete' }).first().click();
      ok(await dashboard.getByRole('button', { name: 'Reopen' }).first().isVisible(), 'a follow-up task completes');

      await dashboard.getByRole('button', { name: 'Reports' }).click();
      const report = page.locator('[data-crm-report]');
      await report.waitFor();
      const reportText = await report.innerText();
      ok(!reportText.includes('@'), 'reports carry no contact detail');
      ok(/Leads by stage/.test(reportText) && /Referral sources/.test(reportText), 'reports aggregate by stage and source');
      ok(/Held/.test(reportText) && /No-show/.test(reportText), 'reports count held and missed consultations');

      await dashboard.getByRole('button', { name: 'Activity' }).click();
      ok(await page.locator('text=Recent activity').first().isVisible(), 'the activity timeline opens');

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      ok(overflow <= 1, 'the CRM has no horizontal overflow');
      const short = await dashboard.locator('button').evaluateAll((nodes) =>
        nodes.filter((node) => node.getBoundingClientRect().height > 0 && node.getBoundingClientRect().height < 43).length
      );
      ok(short === 0, 'every visible CRM button keeps a 44px touch target');
      ok(page.errors.length === 0, 'no browser JavaScript errors');
    } finally {
      await context.close();
    }
  };

  await run({ width: 1440, height: 900 });
  await run({ width: 768, height: 1024 });
  await run({ width: 375, height: 812 });

  await browser.close();
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  if (failures > 0) throw new Error(`${failures} CRM acceptance check(s) failed`);
  console.log('PASS: CRM acceptance on desktop, tablet and phone-sized viewports');
})().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
});
