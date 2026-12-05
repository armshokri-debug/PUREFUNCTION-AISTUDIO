import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createMonitorReceiver, MONITOR_VERSION } from '../server/monitor/receiver.mjs';

const frontend = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>monitor CORS test</title>');
});
let receiver;
let browser;
try {
  await new Promise((resolve) => frontend.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + frontend.address().port;
  receiver = createMonitorReceiver({ adminToken: 'synthetic-admin-token-0123456789', allowedOrigins: [origin] });
  const { url } = await receiver.listen(0, '127.0.0.1');
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(origin);
  const event = { release: 'abcdef1', build: 'cloud', role: 'coach', category: 'sync', code: '42501', kind: 'Error', count: 1, total: 1, firstSeen: 1, lastSeen: 2, online: true };
  const status = await page.evaluate(async ({ url, version, event }) => {
    const r = await fetch(url + '/events', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'omit', body: JSON.stringify({ version, events: [event] }) });
    return r.status;
  }, { url, version: MONITOR_VERSION, event });
  assert.equal(status, 204);
  assert.equal(receiver.snapshot().events.length, 1);
  const adminBlocked = await page.evaluate(async (url) => {
    try { await fetch(url + '/admin/events'); return false; }
    catch { return true; }
  }, url);
  assert.equal(adminBlocked, true);
  console.log('PASS browser cross-origin delivery and admin CORS isolation');
} finally {
  if (browser) await browser.close();
  if (receiver) await receiver.close();
  await new Promise((resolve) => frontend.close(resolve));
}
