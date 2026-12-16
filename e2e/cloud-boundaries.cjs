// Updating the mock row precedes delivery of the response and any
// Realtime-triggered read. Reloading in that window aborts WebKit fetches.
// Track the whole context, including sibling tabs sharing connectivity.
const drains = new WeakMap();
const trackRequests = context => {
  const active = new Map();
  let changed = Date.now();
  // A closed tab can disappear before Playwright emits requestfailed.
  // Drop only its own requests. Never clear another tab's outstanding I/O.
  context.on('page', page => {
    page.on('request', request => {
      if (request.url().startsWith('https://mock.supabase.co/')) {
        active.set(request, page);
        changed = Date.now();
      }
    });
    const done = request => { if (active.delete(request)) changed = Date.now(); };
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    page.once('close', () => {
      for (const [request, owner] of active) if (owner === page) done(request);
    });
  });
  drains.set(context, async () => {
    const start = Date.now();
    while (active.size || Date.now() - Math.max(start, changed) < 350) {
      if (Date.now() - start > 15000) throw Error('Cloud requests did not settle before navigation');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  });
};
const reloadSettled = async page => {
  await drains.get(page.context())();
  await page.reload();
};
const goOffline = async page => {
  const context = page.context();
  await drains.get(context)();
  await context.setOffline(true);
  await Promise.all(context.pages().map(p => p.waitForFunction(() => !navigator.onLine, null, {polling: 50})));
};

module.exports = { trackRequests, reloadSettled, goOffline, settle: context => drains.get(context)() };
