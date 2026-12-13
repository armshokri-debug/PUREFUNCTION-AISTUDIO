// A local demo build, without Supabase configuration or real users.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const http = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

const root = path.resolve(process.argv[2]);
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(root + path.sep)) throw Error('Invalid asset path');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': contentTypes[path.extname(file)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  try {
    for (const width of [375, 768, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(origin);
      const navigation = page.getByRole('navigation', { name: width >= 768 ? 'Coach navigation' : 'Coach mobile navigation', exact: true });
      const pagePanel = page.locator('[data-pf-page-panel]');
      await navigation.getByRole('button', { name: 'Clients' }).waitFor();
      await pagePanel.evaluate(node => { window.testOriginalPanel = node; });

      const result = await navigation.evaluate(async nav => {
        const buttons = [...nav.querySelectorAll('button')];
        const panel = window.testOriginalPanel;
        const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
        const track = () => panel.getAnimations().filter(a => a.id === 'pf-navigation-entrance');
        buttons[1].click();
        await nextFrame();
        const first = track()[0];
        buttons[2].click();
        await nextFrame();
        const second = track()[0];
        const active = nav.querySelector('[aria-current="page"]');
        return {
          interrupted: Boolean(first && second && first !== second && first.playState === 'idle'),
          oneAnimation: track().length === 1,
          stablePanel: panel === document.querySelector('[data-pf-page-panel]'),
          correctDestination: panel.dataset.pfPagePanel === 'programs' && active === buttons[2],
          layoutStable: getComputedStyle(panel).transform === 'none' &&
            document.documentElement.scrollWidth <= window.innerWidth,
        };
      });
      assert.deepEqual(result, { interrupted: true, oneAnimation: true, stablePanel: true, correctDestination: true, layoutStable: true }, width + 'px');

      const messages = navigation.getByRole('button', { name: 'Messages' });
      await messages.focus();
      await page.keyboard.press('Enter');
      assert.equal(await messages.getAttribute('aria-current'), 'page');
      assert.equal(await messages.evaluate(button => button === document.activeElement), true);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.waitForFunction(() => !window.testOriginalPanel.getAnimations().length);
      await navigation.getByRole('button', { name: 'Library' }).click();
      assert.equal(await pagePanel.evaluate(element => element.getAnimations().length), 0);
      assert.equal(await navigation.locator('[aria-current="page"] svg').evaluate(svg => svg.getAnimations().length), 0);

      await navigation.getByRole('button', { name: 'Clients' }).click();
      if (width < 768) {
        await page.getByRole('region', { name: 'Client list' }).getByText('Alex Carter', { exact: true }).click();
      }
      const menuTrigger = page.locator('button[aria-haspopup="menu"]:visible').first();
      await menuTrigger.click();
      await page.getByRole('menu').waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('menu').waitFor({ state: 'hidden' });
      assert.equal(await menuTrigger.evaluate(button => button === document.activeElement), true);

      await page.getByRole('button', { name: 'Client', exact: true }).click();
      const clientPanel = page.locator('[data-client-workspace]');
      const clientNavigation = page.getByRole('navigation', { name: 'Client navigation', exact: true });
      await clientPanel.evaluate(node => { window.testClientPanel = node; });
      await clientNavigation.getByRole('button', { name: 'Progress' }).click();
      assert.equal(await clientPanel.getAttribute('data-pf-page-panel'), 'progress');
      assert.equal(await clientPanel.evaluate(node => node === window.testClientPanel && !node.getAnimations().length), true);
      assert.deepEqual(errors, []);
      await context.close();
      console.log('PASS', width, 'rapid navigation, stable panel, keyboard, reduced motion and menu focus');
    }
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => server.close());
