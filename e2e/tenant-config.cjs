// Tenant configuration acceptance: ONE built artifact, many origins.
//
// Serves the same dist directory from several loopback origins, each with its
// own tenant.json, and proves that the configuration is read at runtime, that a
// wrong or privileged configuration fails closed, and that switching the
// configuration on an origin discards the previous tenant's cached state.
//
// Usage: node e2e/tenant-config.cjs <dist dir built for cloud use> [shots dir]
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = process.argv[2];
const shots = process.argv[3];
if (!root) throw new Error('Provide the built directory to serve.');

const TENANT_A = '10000000-0000-4000-8000-000000000001';
const TENANT_B = '10000000-0000-4000-8000-000000000002';
const ALPHA = { id: TENANT_A, name: 'Alpha Strength Club', accent: '#229966' };
const BETA = { id: TENANT_B, name: 'Beta Barbell Club', accent: '#5522dd' };

const cloudConfig = (tenantId, over = {}) => ({
  mode: 'cloud',
  supabaseUrl: 'https://mock.supabase.co',
  supabaseKey: 'sb_publishable_test_anon',
  tenantId,
  ...over
});

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon'
};

/** Serve the built app; `holder.config` is what /tenant.json returns. */
function serve(holder) {
  return new Promise((resolve) => {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname === '/tenant.json') {
        if (holder.config === null) {
          response.writeHead(404, { 'content-type': 'text/plain' });
          return response.end('not found');
        }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return response.end(typeof holder.config === 'string' ? holder.config : JSON.stringify(holder.config));
      }
      let file = path.join(root, decodeURIComponent(url.pathname));
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
      response.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      response.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

let failures = 0;
const ok = (condition, message) => {
  console.log((condition ? 'PASS ' : 'FAIL ') + message);
  if (!condition) failures++;
};

const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

(async () => {
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {});
  const holderA = { config: cloudConfig(TENANT_A) };
  const holderB = { config: cloudConfig(TENANT_B) };
  const holderC = { config: cloudConfig(TENANT_A) };
  const a = await serve(holderA);
  const b = await serve(holderB);
  const c = await serve(holderC);

  /** Boot one origin and return its page, with the brand RPC answered by `brand`. */
  const open = async (origin, brand, viewport = { width: 375, height: 812 }) => {
    const context = await browser.newContext({ viewport });
    await context.route('https://mock.supabase.co/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/rest/v1/rpc/pf_tenant_brand') {
        return route.fulfill({ json: typeof brand === 'function' ? brand() : brand });
      }
      return route.abort('internetdisconnected');
    });
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    return { context, page };
  };

  try {
    // 1. One artifact, two origins, two isolated configurations.
    const first = await open(a.origin, ALPHA);
    await first.page.getByText(ALPHA.name, { exact: true }).first().waitFor({ timeout: 15000 });
    ok(await first.page.title() === ALPHA.name, 'the first origin renders its own organisation name');
    ok(await first.page.getByText('This workspace is unavailable.').count() === 0, 'the first origin boots without an error screen');

    const second = await open(b.origin, BETA);
    await second.page.getByText(BETA.name, { exact: true }).first().waitFor({ timeout: 15000 });
    ok(await second.page.title() === BETA.name, 'the second origin renders a different organisation from the same build');
    ok(await second.page.getByText(ALPHA.name, { exact: true }).count() === 0, 'the second origin never shows the first organisation');

    // The same bytes are served by both origins: one identical artifact.
    const firstHtml = await (await fetch(`${a.origin}/`)).arrayBuffer();
    const secondHtml = await (await fetch(`${b.origin}/`)).arrayBuffer();
    ok(digest(Buffer.from(firstHtml)) === digest(Buffer.from(secondHtml)), 'both origins serve the identical build artifact');

    // 2. Mobile layout is unchanged by the runtime configuration.
    const width = await first.page.evaluate(() => document.documentElement.scrollWidth);
    ok(width === 375, `no horizontal overflow at 375 px (scrollWidth ${width})`);

    // 3. A brand that does not match the configured tenant fails closed.
    const mismatch = await open(c.origin, BETA);
    await mismatch.page.getByText('This workspace is unavailable.').waitFor({ timeout: 15000 });
    ok(await mismatch.page.getByText(ALPHA.name, { exact: true }).count() === 0, 'a brand from another organisation is refused');
    await mismatch.context.close();

    // 4. Invalid or privileged configuration fails closed, never falling back to demo mode.
    const cases = [
      ['a service-role key', cloudConfig(TENANT_A, { supabaseKey: 'sb_secret_forbidden' })],
      ['an insecure URL', cloudConfig(TENANT_A, { supabaseUrl: 'http://mock.supabase.co' })],
      ['an unknown field', cloudConfig(TENANT_A, { supabaseURL: 'https://other.example' })],
      ['a broken document', '{"mode":"cloud"'],
      ['a missing document', null]
    ];
    for (const [label, config] of cases) {
      holderC.config = config;
      const page = await open(c.origin, ALPHA);
      await page.page.getByText('This workspace is unavailable.').waitFor({ timeout: 15000 });
      ok(true, `${label} shows the unavailable screen`);
      await page.context.close();
    }
    holderC.config = cloudConfig(TENANT_A);

    // 5. Changing the configuration on an origin discards the previous tenant's state.
    holderC.config = cloudConfig(TENANT_A);
    let currentBrand = ALPHA;
    const before = await open(c.origin, () => currentBrand);
    await before.page.getByText(ALPHA.name, { exact: true }).first().waitFor({ timeout: 15000 });
    const seeded = await before.page.evaluate(({ id, brand }) => {
      localStorage.setItem(`pf.brand.${id}`, JSON.stringify(brand));
      localStorage.setItem(`pf.auth.${id}`, 'stale-session');
      return Boolean(localStorage.getItem(`pf.brand.${id}`) && localStorage.getItem(`pf.auth.${id}`));
    }, { id: TENANT_A, brand: ALPHA });
    ok(seeded, 'old tenant state is present before switching');

    // Keep the SAME browser context and origin so the cache really survives.
    holderC.config = cloudConfig(TENANT_B);
    currentBrand = BETA;
    await before.page.reload();
    const after = before;
    await after.page.getByText(BETA.name, { exact: true }).first().waitFor({ timeout: 15000 });
    const leftovers = await after.page.evaluate((id) => ({
      brand: localStorage.getItem(`pf.brand.${id}`),
      auth: localStorage.getItem(`pf.auth.${id}`)
    }), TENANT_A);
    ok(leftovers.brand === null && leftovers.auth === null,
      'switching organisation on one origin removes the previous tenant brand and session');
    ok(await after.page.title() === BETA.name, 'the new organisation takes effect on the same origin');

    if (shots) {
      fs.mkdirSync(shots, { recursive: true });
      await after.page.screenshot({ path: path.join(shots, 'tenant-beta-375.png'), fullPage: false });
    }
    await after.context.close();
    await second.context.close();
    await first.context.close();
  } finally {
    await browser.close();
    for (const { server } of [a, b, c]) server.close();
  }
  console.log(failures === 0 ? 'PASS tenant configuration acceptance' : `${failures} tenant configuration failure(s)`);
  process.exitCode = failures === 0 ? 0 : 1;
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
