#!/usr/bin/env node
/**
 * End-to-end telemetry gate: a real production build of Pure Function, the real
 * prepared receiver, and the app's own monitoring transport. Nothing on the
 * monitoring path is mocked except the DNS name it points at.
 *
 * Usage:
 *   node e2e/monitor-e2e.cjs <dist dir built with
 *     VITE_ERROR_ENDPOINT=https://monitor.qa.invalid/events>
 *
 * Why a fake https hostname: the app deliberately refuses a plain-http endpoint
 * (only an explicit loopback test option allows it), and no test may weaken that
 * guard. So the build targets https://monitor.qa.invalid/events, which cannot
 * resolve; the browser intercepts that request and forwards its real body to the
 * real receiver on 127.0.0.1. The application code is unchanged and still
 * enforces https.
 *
 * What it proves:
 *  1. the built bundle really calls the configured endpoint (sink wired, not skipped);
 *  2. a genuine page failure produces a delivery the receiver accepts;
 *  3. the delivered event carries only the closed, allowlisted machine fields —
 *     no email, name, note, token or browser timestamp;
 *  4. the receiver retains exactly that event with a release stamp and a closed
 *     category, role and code;
 *  5. a forged payload with an unknown field is refused and never retained;
 *  6. the administrator route is not readable from the browser.
 *
 * Synthetic data only; binds 127.0.0.1; closes everything it opens.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium, webkit } = require('playwright');
const engine = process.env.PF_BROWSER === 'webkit' ? webkit : chromium;

const root = process.argv[2];
if (!root) {
  console.error('Usage: node e2e/monitor-e2e.cjs <dist dir>');
  process.exit(1);
}

const ENDPOINT = 'https://monitor.qa.invalid/events';
const RECEIVER = path.join(__dirname, '..', 'server', 'monitor', 'receiver.mjs');

let failures = 0;
const ok = (cond, msg) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + msg);
  if (!cond) failures++;
};

/** Values that must never appear in an event. */
const FORBIDDEN = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /\b(?:Bearer|sb_secret)[\w.-]*/i,
  /\beyJ[A-Za-z0-9_-]{10,}/
];

const ALLOWED_KEYS = new Set([
  'release',
  'build',
  'role',
  'category',
  'code',
  'kind',
  'count',
  'total',
  'firstSeen',
  'lastSeen',
  'online'
]);

(async () => {
  const { createMonitorReceiver, MONITOR_VERSION } = await import(
    `file://${RECEIVER.replace(/\\/g, '/')}`
  );
  const server = http.createServer((request, response) => {
    const uri = decodeURIComponent(request.url.split('?')[0]);
    let file = path.join(root, uri);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
    const mime =
      { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[
        path.extname(file)
      ] || 'application/octet-stream';
    response.writeHead(200, { 'content-type': mime });
    response.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const receiver = createMonitorReceiver({
    adminToken: 'synthetic-admin-token-0123456789',
    allowedOrigins: [origin]
  });
  const { url, port } = await receiver.listen(0, '127.0.0.1');

  let browser;
  try {
    /* ---------- 1. the built bundle must carry the endpoint, and no secret ---------- */
    const assets = path.join(root, 'assets');
    const scripts = fs.existsSync(assets)
      ? fs.readdirSync(assets).filter((name) => name.endsWith('.js'))
      : [];
    const code = scripts.map((name) => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
    ok(code.includes('monitor.qa.invalid'), 'the built bundle carries the configured monitoring endpoint');
    // Supabase's browser SDK contains the credential type prefixes. Check
    // for an actual secret value or a JWT with a privileged role.
    const jwtRole = token => {
      try {
        return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).role;
      } catch {
        return undefined;
      }
    };
    const bundledJwt = code.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? [];
    ok(!/sb_secret_[A-Za-z0-9_-]{20,}/.test(code) &&
      !bundledJwt.some(token => jwtRole(token) === 'service_role'), 'no privileged key is present in the bundle');

    browser = await engine.launch(engine === chromium && process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
      : {});
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();

    // The app's real request is forwarded, byte for byte, to the real receiver.
    const delivered = [];
    await context.route(ENDPOINT, async (route) => {
      const request = route.request();
      const method = request.method();
      const body = request.postData() ?? '';
      const headers = { origin };
      if (method === 'OPTIONS') headers['access-control-request-method'] = 'POST';
      if (method === 'POST') {
        headers['content-type'] = 'application/json';
        delivered.push(body);
      }
      const forwarded = await fetch(`http://127.0.0.1:${port}/events`, {
        method,
        headers,
        ...(method === 'POST' ? { body } : {})
      });
      const cors = Object.fromEntries([...forwarded.headers].filter(([name]) => name.startsWith('access-control-')));
      await route.fulfill({
        status: forwarded.status,
        headers: cors,
        body: forwarded.status === 204 ? '' : await forwarded.text()
      });
    });

    await page.goto(origin);
    // Wait for receiver acknowledgement, since a browser request can be
    // visible before its route callback has forwarded the POST.
    const acknowledged = page.waitForResponse(response =>
      response.url() === ENDPOINT && response.request().method() === 'POST', { timeout: 20000 }).catch(() => null);
    // A genuine application failure, raised through the app's installed handler.
    await page.evaluate(() => {
      setTimeout(() => {
        throw new TypeError('synthetic monitoring acceptance failure');
      }, 0);
    });

    const sent = await acknowledged;
    ok(sent?.status() === 204, 'a real page failure produced an acknowledged delivery to the receiver');

    /* ---------- 3. payload shape ---------- */
    const raw = delivered.at(-1) ?? '';
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    ok(Boolean(parsed) && parsed.version === MONITOR_VERSION, 'delivery used the current event version');
    const unknownKeys = [];
    for (const event of parsed?.events ?? []) {
      for (const key of Object.keys(event)) if (!ALLOWED_KEYS.has(key)) unknownKeys.push(key);
    }
    ok(unknownKeys.length === 0, `no field outside the closed allowlist (${unknownKeys.join(',') || 'none'})`);
    ok(!FORBIDDEN.some((rx) => rx.test(raw)), 'the payload carries no email, token or address');
    ok(!/synthetic monitoring acceptance failure/.test(raw), 'the failure message itself is never transmitted');

    /* ---------- 4. the receiver retained what it accepted ---------- */
    const snapshot = receiver.snapshot();
    ok(snapshot.counters.accepted >= 1, `receiver accepted the batch (${snapshot.counters.accepted})`);
    const stored = snapshot.events.at(-1);
    ok(Boolean(stored), 'receiver retained the event');
    ok(
      ['render', 'unknown', 'network'].includes(stored?.category),
      `retained category is a closed value (${stored?.category})`
    );
    ok(typeof stored?.release === 'string' && stored.release.length > 0, 'retained event carries a release stamp');
    ok(['coach', 'client', 'unknown'].includes(stored?.role), `retained role is a closed value (${stored?.role})`);
    ok(typeof stored?.code === 'string', `retained code is a closed value (${stored?.code})`);

    /* ---------- 5. a forged event is refused and not retained ---------- */
    const before = receiver.snapshot().events.length;
    const forged = await page.evaluate(
      async ({ endpoint, version }) => {
        const response = await fetch(endpoint, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            version,
            events: [
              {
                release: 'abcdef1',
                build: 'cloud',
                role: 'coach',
                category: 'sync',
                code: '42501',
                kind: 'Error',
                count: 1,
                total: 1,
                firstSeen: 1,
                lastSeen: 2,
                online: true,
                email: 'leak@qa.invalid'
              }
            ]
          })
        });
        return response.status;
      },
      { endpoint: ENDPOINT, version: MONITOR_VERSION }
    );
    ok(forged === 400, `a payload with an unknown field is refused (HTTP ${forged})`);
    ok(receiver.snapshot().events.length === before, 'the refused payload was not retained');

    /* ---------- 6. the administrator read stays closed to the browser ---------- */
    const admin = await page.evaluate(
      async (base) => {
        try {
          const response = await fetch(base + '/admin/events');
          return response.status;
        } catch {
          return 'blocked';
        }
      },
      url
    );
    ok(admin === 'blocked' || admin === 401 || admin === 403, `admin read is not open to the browser (${admin})`);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await receiver.close();
  }

  if (failures) {
    console.error(`\n${failures} telemetry acceptance check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS telemetry end-to-end acceptance (real build, real receiver, allowlisted payload only)');
})().catch((error) => {
  console.error('FAIL telemetry end-to-end acceptance:', error?.message ?? error);
  process.exit(1);
});
